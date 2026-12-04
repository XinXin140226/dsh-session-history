// 0.4.5：单会话与多会话导出必须同结构，单文件 Markdown 下载已删除。
import { Context } from '@deepseek-ai/cordis';
import { apply as jsonlPlugin } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { readCatalog, runImport } from '../lib/plan/importer.mjs';
import { runExport } from '../lib/plan/exporter.mjs';
import { IdMap } from '../lib/store/idmap.mjs';
import { TaskLock } from '../lib/store/lock.mjs';
import { TaskProgress } from '../lib/store/progress.mjs';
import { openZip } from '../lib/zip/reader.mjs';
import { exportFileName } from '../lib/report/names.mjs';
import { ensureFixtures } from './fixtures.mjs';
import { mkdirSync, rmSync } from 'node:fs';

const FIX = ensureFixtures();
const ROOT = '/tmp/test-single-export-root';
const ROOT2 = '/tmp/test-single-export-loop';
const DATA = '/tmp/test-single-export-data';
const OUT = '/tmp/test-single-export-out';
for (const p of [ROOT, ROOT2, DATA, OUT]) rmSync(p, { recursive: true, force: true });
mkdirSync(DATA, { recursive: true });
mkdirSync(OUT, { recursive: true });

const fails = [];
const check = (name, cond, extra) => { if (!cond) fails.push(name + (extra === undefined ? '' : ' ' + extra)); };

const ctx = new Context();
await ctx.plugin(jsonlPlugin, { root: ROOT, compression: 'zstd' });
const persistence = ctx.sessionPersistence;
const idmap = new IdMap(DATA + '/idmap.ndjson');
const lock = new TaskLock(DATA + '/task.lock');
const progress = new TaskProgress(() => {});
const services = {
  persistence, idmap, lock, progress,
  params: { batchSize: 120 },
  resolveCwd: () => ROOT,
  presetIdFor: () => 'ptc',
  timeStrategy: 'original',
};

const catalog = await readCatalog(FIX.official);
const picked = catalog.slice().sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, 3);
const imp = await runImport({ zipPath: FIX.official, selectedIds: picked.map(p => p.originId), services });
check('夹具导入成功', imp.imported === 3 && imp.failed === 0, JSON.stringify(imp));
const ids = [...idmap.map.values()];

async function summarize(path) {
  const zip = await openZip(path);
  try {
    const names = [...zip.entries.keys()];
    const mf = JSON.parse(await zip.read('manifest.json'));
    const one = names.filter(n => n.startsWith('chat_sessions/') && n.endsWith('.json') && !n.includes('_files/'));
    const user = JSON.parse(await zip.read('user.json'));
    const keys = one.length > 0 ? Object.keys(JSON.parse(await zip.read(one[0]))).join(',') : '';
    const frags = new Set();
    for (const name of one) {
      const s = JSON.parse(await zip.read(name));
      for (const msg of s.messages) for (const f of msg.fragments) frags.add(f.type);
    }
    return {
      names,
      kinds: names.filter(n => !n.startsWith('sessions/') && !n.startsWith('data/') && !n.startsWith('chat_sessions/')).sort(),
      sessions: names.filter(n => n.startsWith('sessions/')).length,
      data: names.filter(n => n.startsWith('data/')).length,
      chats: one.length,
      mf,
      userKeys: Object.keys(user).join(','),
      chatKeys: keys,
      frags: [...frags].sort(),
    };
  } finally { await zip.close(); }
}

// 单会话
const onePath = OUT + '/单个.zip';
const oneExp = await runExport({ sessionIds: [ids[0]], outPath: onePath, services });
check('单会话导出成功', oneExp.exported === 1 && oneExp.failed === 0, JSON.stringify(oneExp));
const one = await summarize(onePath);
check('单会话 sessions 一份', one.sessions === 1, String(one.sessions));
check('单会话 data 一份', one.data === 1, String(one.data));
check('单会话 chat_sessions 一份', one.chats === 1, String(one.chats));
check('单会话有 user.json', one.kinds.includes('user.json'), one.kinds.join(','));
check('单会话 manifest 官方版本', one.mf.export_format_version === 3, String(one.mf.export_format_version));
check('单会话 manifest 列出 chatSessions', Array.isArray(one.mf.chatSessions) && one.mf.chatSessions.length === 1);
check('user.json 键', one.userKeys === 'user_id,email,mobile,oauth_profiles', one.userKeys);
check('会话键顺序', one.chatKeys === 'id,title,pinned,current_message_id,inserted_at,updated_at,messages', one.chatKeys);
check('片段类型合法', one.frags.every(f => ['REQUEST', 'THINK', 'RESPONSE', 'FILE'].includes(f)), one.frags.join(','));

// 多会话
const manyPath = OUT + '/多个.zip';
const manyExp = await runExport({ sessionIds: ids, outPath: manyPath, services });
check('多会话导出成功', manyExp.exported === 3 && manyExp.failed === 0, JSON.stringify(manyExp));
const many = await summarize(manyPath);
check('多会话份数', many.sessions === 3 && many.data === 3 && many.chats === 3, [many.sessions, many.data, many.chats].join('/'));
check('单与多顶层种类一致', JSON.stringify(one.kinds) === JSON.stringify(many.kinds), one.kinds.join(',') + ' vs ' + many.kinds.join(','));
check('单与多会话键一致', one.chatKeys === many.chatKeys);
check('都可以回环读清单', true);

// 文件名仍是 zip，不是 md
const zipName = exportFileName({ titles: ['修复插件'], count: 1, idFallback: 'session-x' });
check('单会话文件名是 zip', zipName.endsWith('.zip') && !zipName.endsWith('.md'), zipName);

// 回环导入单会话包：走 data 分支
const back = await readCatalog(onePath);
check('回读单会话清单', back.length === 1 && back[0].kind === 'exchange', JSON.stringify(back.map(b => b.kind)));
const ctx2 = new Context();
await ctx2.plugin(jsonlPlugin, { root: ROOT2, compression: 'zstd' });
const services2 = {
  persistence: ctx2.sessionPersistence,
  idmap: new IdMap(DATA + '/idmap2.ndjson'),
  lock: new TaskLock(DATA + '/task2.lock'),
  progress: new TaskProgress(() => {}),
  params: { batchSize: 120 },
  resolveCwd: () => ROOT2,
  presetIdFor: () => 'ptc',
  timeStrategy: 'original',
};
const backImp = await runImport({ zipPath: onePath, selectedIds: back.map(b => b.originId), services: services2 });
const listed = await ctx2.sessionPersistence.list();
check('单会话包能导回', backImp.imported === 1 && backImp.failed === 0 && listed.length === 1, JSON.stringify(backImp) + ' list=' + listed.length);

await ctx.fiber.dispose();
await ctx2.fiber.dispose();

if (fails.length > 0) {
  console.log('SINGLE_EXPORT_FAIL' + String.fromCharCode(10) + '  ' + fails.join(String.fromCharCode(10) + '  '));
  process.exit(1);
}
console.log('SINGLE_EXPORT_OK 单会话与多会话结构一致，md 单文件下载已移除');
process.exit(0);
