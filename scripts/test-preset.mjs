// 验证导入模式：官方包默认 minimal，插件包默认 ptc，可覆盖，roster 读不到就不写。
import { Context } from '@deepseek-ai/cordis';
import { apply as pJsonl } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { readCatalog, runImport } from '../lib/plan/importer.mjs';
import { IdMap } from '../lib/store/idmap.mjs';
import { TaskLock } from '../lib/store/lock.mjs';
import { TaskProgress } from '../lib/store/progress.mjs';
import { rmSync } from 'node:fs';
import { ensureFixtures } from './fixtures.mjs';

const FIX = ensureFixtures();
rmSync('/tmp/preset-root', { recursive: true, force: true });

const ctx = new Context();
await ctx.plugin(pJsonl, { root: '/tmp/preset-root', compression: 'zstd' });
const persistence = ctx.sessionPersistence;

let attached = 0;

async function once(zip, presetFor, tag) {
  rmSync('/tmp/preset-data-' + tag, { recursive: true, force: true });
  const progress = new TaskProgress(() => {});
  const services = {
    persistence,
    idmap: new IdMap('/tmp/preset-data-' + tag + '/m.ndjson'),
    lock: new TaskLock('/tmp/preset-data-' + tag + '/l.lock'),
    progress,
    params: { batchSize: 120 },
    resolveCwd: () => '/tmp',
    presetIdFor: presetFor,
    attachWorkspace: async () => { attached += 1; return { ok: true, id: 'ws' }; },
    timeStrategy: 'original',
    includeToolLine: true,
    provenance: false,
    toolSummary: 'line',
  };
  const cat = await readCatalog(zip);
  const one = cat[0];
  const r = await runImport({ zipPath: zip, selectedIds: [one.originId], services });
  const newId = services.idmap.get(one.originId);
  const reader = await persistence.open(newId, 'read');
  const header = reader.header;
  await reader.close();
  return { kind: one.kind, imported: r.imported, preset: header?.agentPreset, cwd: header?.cwd };
}

const off = await once(FIX.official, (kind) => (kind === 'exchange' ? 'ptc' : 'minimal'), 'off');
console.log('官方包:', JSON.stringify(off));
const pl = await once(FIX.plugin, (kind) => (kind === 'exchange' ? 'ptc' : 'minimal'), 'pl');
console.log('插件包:', JSON.stringify(pl));
const forced = await once(FIX.official, () => 'standard', 'o3');
console.log('官方改 standard:', JSON.stringify(forced));
const none = await once(FIX.official, () => undefined, 'n4');
console.log('roster 读不到:', JSON.stringify(none));

const ok = off.kind === 'deepseek' && off.preset === 'minimal'
  && pl.kind === 'exchange' && pl.preset === 'ptc'
  && forced.preset === 'standard'
  && none.preset === undefined
  && off.cwd === '/tmp'
  && attached === 4;
console.log(ok ? 'PRESET_TEST_OK' : 'PRESET_TEST_FAIL');
await ctx.fiber.dispose();
process.exit(ok ? 0 : 1);
