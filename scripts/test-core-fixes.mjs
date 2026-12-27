// dsh-session-history 0.5.0 基础功能回归（纯函数/本地，不联网）：导入来源判定、锁、进度、ZIP64、流式写盘、已导入记账。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { IdMap } from '../lib/store/idmap.mjs';
import { TaskLock } from '../lib/store/lock.mjs';
import { TaskProgress } from '../lib/store/progress.mjs';
import { buildZip, writeZipToFile } from '../lib/zip/writer.mjs';
import { openZip } from '../lib/zip/reader.mjs';
import { readCatalog, runImport, exchangeToDeepSeek } from '../lib/plan/importer.mjs';
import { ensureFixtures } from './fixtures.mjs';
import { Context } from '@deepseek-ai/cordis';
import { apply as jsonlPlugin } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { Config, resolveImportOptions } from '../index.js';

const TMP = '/tmp/test-core-fixes';
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const fails = [];
const check = (name, cond, extra) => { if (!cond) fails.push(name + (extra === undefined ? '' : ' ' + extra)); };

// 0) 导入开关：图片和工具调用默认开；旧的摘要关闭配置继续关闭工具调用
check('配置默认图片导入开', Config({}).images === true);
check('配置默认工具调用开', resolveImportOptions(Config({})).toolCalls === true);
check('旧配置 toolSummary=off 保持关闭', resolveImportOptions(Config({ toolSummary: 'off' })).toolCalls === false);
check('显式关闭图片保持关闭', resolveImportOptions(Config({ images: false })).images === false);
check('显式关闭工具调用优先', resolveImportOptions(Config({ toolSummary: 'line', toolCalls: false })).toolCalls === false);

// 1) IdMap：map.values() 必须是 sessionId；records() 要存在且保留完整记录
const mapFile = TMP + '/idmap.ndjson';
const idmap = new IdMap(mapFile);
idmap.record('origin-a', 'session-1', { title: '标题一', kind: 'deepseek' });
idmap.record('origin-b', 'session-2', { title: '标题二', kind: 'exchange' });
check('map.values 是 sessionId', [...idmap.map.values()].join(',') === 'session-1,session-2', JSON.stringify([...idmap.map.values()]));
const recs = idmap.records();
check('records 两条', recs.length === 2);
check('records 保留标题', recs[0].title === '标题一' && recs[1].kind === 'exchange');
const idmap2 = new IdMap(mapFile);
check('重读后 records 仍在', idmap2.records().length === 2 && idmap2.records()[1].sessionId === 'session-2');

// 2) progress.bump 防 NaN
const prog = new TaskProgress(() => {});
prog.start('import', 3);
prog.bump('unknownField');
prog.bump('done');
check('未知字段 bump 不是 NaN', prog.get().unknownField === 1, JSON.stringify(prog.get().unknownField));
check('done 正常 +1', prog.get().done === 1);
prog.skip();
prog.fail('t', 'r');
check('skip/fail 计数', prog.get().skipped === 1 && prog.get().failed === 1);

// 3) 任务锁：过期心跳判陈旧；活锁被拒
const lockFile = TMP + '/task.lock';
writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: 1 }));
const lock = new TaskLock(lockFile);
lock.acquire();
check('过期心跳锁被判陈旧', lock.held === true);
let blocked = false;
try { new TaskLock(lockFile).acquire(); } catch { blocked = true; }
check('活锁被拒', blocked === true);
lock.release();
const fsMod = await import('node:fs');
check('释放后锁文件消失', !fsMod.existsSync(lockFile));

// 4) ZIP64：强制 ZIP64 写出，reader 读回
const z64 = buildZip([{ name: 'a.txt', data: 'hello zip64' }, { name: 'b.txt', data: 'x'.repeat(50000) }], { forceZip64: true });
writeFileSync(TMP + '/z64.zip', z64);
const rz = await openZip(TMP + '/z64.zip');
check('随机读模式不整包加载', rz.stats.mode === 'random' && rz.stats.wholeLoaded === false, rz.stats.mode + '/' + rz.stats.wholeLoaded);
check('ZIP64 reader 条目数', rz.entryCount === 2, String(rz.entryCount));
check('ZIP64 读回内容', (await rz.read('a.txt')).toString() === 'hello zip64');
check('ZIP64 读回大文件', (await rz.read('b.txt')).length === 50000);
await rz.close();

// 5) 重复条目名被拒
const dup = buildZip([{ name: 'same.txt', data: 'one' }, { name: 'same.txt', data: 'two' }]);
writeFileSync(TMP + '/dup.zip', dup);
let dupErr = '';
try { const d = await openZip(TMP + '/dup.zip'); await d.close(); } catch (e) { dupErr = String(e.message); }
check('重复条目被拒', dupErr.includes('重复条目'), dupErr);

// 6) 流式写盘与内存版字节一致且可读
const files = [];
for (let i = 0; i < 20; i += 1) files.push({ name: 'chat_sessions/' + i + '.json', data: JSON.stringify({ id: i, messages: [{ role: 'USER', fragments: [{ type: 'REQUEST', content: '内容'.repeat(200) }] }] }) });
const streamPath = TMP + '/stream.zip';
const n = writeZipToFile(files, streamPath);
const sz = await openZip(streamPath);
check('流式写盘字节数', n > 0 && sz.fileSize === n, n + ' vs ' + sz.fileSize);
check('流式写盘条目数', sz.entryCount === 20, String(sz.entryCount));
check('流式写盘内容', JSON.parse(await sz.read('chat_sessions/19.json')).id === 19);
await sz.close();
const mem = buildZip(files);
check('流式与内存版字节一致', mem.length === n && mem.equals(fsMod.readFileSync(streamPath)));

// 7) 插件包走 manifest 判定，官方包不受影响（用真实闭环导入）
const FIX = ensureFixtures();
const pc = await readCatalog(FIX.plugin);
check('插件包目录 kind=exchange', pc.length === 1 && pc[0].kind === 'exchange', JSON.stringify(pc));
const oc = await readCatalog(FIX.official);
check('官方包目录 kind=deepseek', oc.length === FIX.count && oc.every(r => r.kind === 'deepseek'));

const root = TMP + '/root';
mkdirSync(root, { recursive: true });
const ctx = new Context();
await ctx.plugin(jsonlPlugin, { root, compression: 'zstd' });
const persistence = ctx.sessionPersistence;
const prog2 = new TaskProgress(() => {});
const services = {
  persistence, idmap: new IdMap(TMP + '/idmap2.ndjson'), lock: new TaskLock(TMP + '/task2.lock'), progress: prog2,
  params: { batchSize: 120 }, resolveCwd: () => root, presetIdFor: (kind) => (kind === 'exchange' ? 'ptc' : 'minimal'),
  timeStrategy: 'original',
};
const impo = await runImport({ zipPath: FIX.official, selectedIds: [oc[0].originId], services });
const impp = await runImport({ zipPath: FIX.plugin, selectedIds: [pc[0].originId], services });
check('官方包导入成功', impo.imported === 1 && impo.failed === 0, JSON.stringify(impo));
check('插件包导入成功', impp.imported === 1 && impp.failed === 0, JSON.stringify(impp));
const rows = services.idmap.records();
check('幂等表记录 sessionId', rows.length === 2 && rows.every(r => typeof r.sessionId === 'string' && r.sessionId.startsWith('session-')));
check('幂等表 kind 正确', rows.some(r => r.kind === 'exchange') && rows.some(r => r.kind === 'deepseek'));
// 第二次导入同一条：应跳过（记账生效的前提）
const again = await runImport({ zipPath: FIX.plugin, selectedIds: [pc[0].originId], services });
check('重复导入被跳过', again.imported === 0 && again.skipped === 1, JSON.stringify(again));
// 后端会话数
const listed = await persistence.list();
check('后端两个会话', listed.length === 2, String(listed.length));
// 交换包补齐的官方字段能被后端接受
const conv = exchangeToDeepSeek({ schema: 'dsh-session-history/exchange', version: 1, title: 't', createdAt: 1700000000000, turns: [{ at: 1700000000000, user: [{ kind: 'text', text: '问' }], assistant: [{ kind: 'text', text: '答' }] }] });
check('交换包补齐 id/parent/status', conv.messages.length === 2 && conv.messages[0].id === 1 && conv.messages[1].parent_id === 1 && conv.messages[0].status === 'FINISHED' && conv.messages[0].thinking_enabled === true && conv.messages[0].accumulated_token_usage === 0 && conv.current_message_id === 2);
await ctx.fiber.dispose();

console.log(fails.length === 0 ? 'CORE_FIXES_OK' : 'CORE_FIXES_FAIL ' + fails.join(' | '));
process.exit(fails.length === 0 ? 0 : 1);
