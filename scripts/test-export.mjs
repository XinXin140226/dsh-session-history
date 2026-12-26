// M3 自测：导出全链路。导入 5 个会话，再全部导出成 zip，校验产物。
import { Context } from '@deepseek-ai/cordis';
import { apply as jsonlPlugin } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { readCatalog, runImport } from '../lib/plan/importer.mjs';
import { runExport } from '../lib/plan/exporter.mjs';
import { IdMap } from '../lib/store/idmap.mjs';
import { TaskLock } from '../lib/store/lock.mjs';
import { TaskProgress } from '../lib/store/progress.mjs';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { openZip } from '../lib/zip/reader.mjs';
import { ensureFixtures } from './fixtures.mjs';

const FIX = ensureFixtures();
const ZIP = FIX.official;
const ROOT = '/tmp/test-export-root';
const DATA = '/tmp/test-export-data';
const OUT = '/tmp/test-export-out/sessions.zip';

rmSync(ROOT, { recursive: true, force: true });
rmSync(DATA, { recursive: true, force: true });
rmSync('/tmp/test-export-out', { recursive: true, force: true });
mkdirSync(DATA, { recursive: true });

const ctx = new Context();
await ctx.plugin(jsonlPlugin, { root: ROOT, compression: 'zstd' });
const persistence = ctx.sessionPersistence;

const catalog = await readCatalog(ZIP);
const picked = catalog.slice().sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, 5);
const idmap = new IdMap(`${DATA}/idmap.ndjson`);
const lock = new TaskLock(`${DATA}/task.lock`);
const progress = new TaskProgress(() => {});

const services = {
  persistence, idmap, lock, progress, sessionQuery: undefined,
  params: { batchSize: 120 },
  resolveCwd: () => '/tmp/test-export-root',
  presetIdFor: () => 'ptc',
};

const imp = await runImport({ zipPath: ZIP, selectedIds: picked.map(p => p.originId), services });
console.log('导入:', JSON.stringify(imp));

const ids = [...idmap.map.values()];
const t0 = Date.now();
const exp = await runExport({ sessionIds: ids, outPath: OUT, services });
console.log(`导出 ${Date.now() - t0}ms`, JSON.stringify({ exported: exp.exported, failed: exp.failed, bytes: exp.bytes }));
console.log('产物大小:', statSync(OUT).size);
console.log('文件:', exp.files.join(', '));

// 0.4.4：产物必须同时是官方 deepseek_data 结构
const zip = await openZip(OUT);
const problems = [];
try {
  const names = [...zip.entries.keys()];
  const mf = JSON.parse(await zip.read('manifest.json'));
  if (mf.export_format_version !== 3) problems.push('manifest 缺 export_format_version 3');
  if (Object.keys(mf).join(',') !== 'export_format_version') problems.push('manifest 夹带插件字段：' + Object.keys(mf).join(','));
  if (!names.includes('user.json')) problems.push('缺 user.json');
  if (!names.includes('manifest.json')) problems.push('缺 manifest.json');
  if (!names.includes('chat_session_index.json')) problems.push('缺 chat_session_index.json');
  const extraFiles = names.filter(n => n.startsWith('sessions/') || n.startsWith('data/'));
  if (extraFiles.length > 0) problems.push('夹带插件私有文件：' + extraFiles.slice(0, 3).join(','));
  const idx = JSON.parse(await zip.read('chat_session_index.json'));
  if (!Array.isArray(idx) || idx.length !== ids.length) problems.push('索引条目数不对：' + (Array.isArray(idx) ? idx.length : '非数组'));
  for (const entry of idx) {
    if (Object.keys(entry).join(',') !== 'id,title,pinned,message_count,inserted_at,updated_at') problems.push('索引条目键不对：' + Object.keys(entry).join(','));
  }
  for (const name of names) {
    if (!name.startsWith('chat_sessions/') || !name.endsWith('.json') || name.includes('_files/')) continue;
    const one = JSON.parse(await zip.read(name));
    const keys = Object.keys(one).join(',');
    if (keys !== 'id,title,pinned,current_message_id,inserted_at,updated_at,messages') problems.push(name + ' 键不对：' + keys);
    for (const msg of one.messages) {
      if (msg.role !== 'USER' && msg.role !== 'ASSISTANT') problems.push(name + ' 角色不对');
      for (const frag of msg.fragments) {
        if (!['REQUEST', 'THINK', 'RESPONSE', 'FILE'].includes(frag.type)) problems.push(name + ' 片段类型不对：' + frag.type);
      }
    }
  }
  const sessions = names.filter(n => n.startsWith('chat_sessions/') && n.endsWith('.json') && !n.includes('_files/'));
  if (sessions.length !== ids.length) problems.push('chat_sessions 数量 ' + sessions.length + ' != ' + ids.length);
} finally { await zip.close(); }
if (problems.length > 0) {
  console.log('EXPORT_TEST_FAIL ' + problems.join('; '));
  process.exit(1);
}
console.log('官方结构检查通过');

await ctx.fiber.dispose();
const ok = exp.exported === ids.length && exp.failed === 0 && exp.bytes > 1000;
// 闭环：把刚导出的 zip 再读一次清单
// readCatalog 已在文件上方导入
const back = await readCatalog(OUT);
console.log('回读清单:', back.length, '条，类型', back[0]?.kind);
if (back.length !== ids.length || back[0]?.kind !== 'deepseek') {
  console.log('EXPORT_TEST_FAIL 闭环读取不对');
  process.exit(1);
}
console.log(ok ? 'EXPORT_TEST_OK' : 'EXPORT_TEST_FAIL');
process.exit(ok ? 0 : 1);