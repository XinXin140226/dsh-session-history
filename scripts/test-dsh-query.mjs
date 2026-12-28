// DSH 0.3：真 JSONL、持久化数据、投影、查询和插件。只替代空的活动会话表和 HTTP 注册器。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { apply as jsonl } from '@deepseek-ai/dsh-session-persistence-jsonl';
import PersistedData from '@deepseek-ai/dsh-session-data-persisted';
import Projections from '@deepseek-ai/dsh-session-projection';
import Query from '@deepseek-ai/dsh-session-query';
import * as plugin from '../index.js';
import { ensureFixtures } from './fixtures.mjs';
import { openZip } from '../lib/zip/reader.mjs';

let observations = 0;
let titleReads = 0;
class CountedQuery extends Query {
  observeSession(...args) {
    observations++;
    return super.observeSession(...args);
  }
  readTitleSnapshots(...args) {
    titleReads++;
    return super.readTitleSnapshots(...args);
  }
}

const root = await mkdtemp(join(tmpdir(), 'history-dsh-'));
process.env.DSH_HOME = root;
const ctx = new Context();
try {
  ctx.provide('sessions', { list: () => [], get: () => undefined });
  ctx.provide('connection', { fetch: { register() {} } });
  await ctx.plugin(jsonl, { root: join(root, 'sessions'), compression: 'zstd' });
  await ctx.plugin(PersistedData);
  await ctx.plugin(Projections);
  await ctx.plugin(CountedQuery);
  await ctx.plugin(plugin, { dataDir: join(root, 'plugin'), exportDir: root });
  const svc = ctx.sessionHistory;
  const zipPath = ensureFixtures().official;
  const catalog = (await svc.catalog(zipPath)).slice(0, 3);
  const importIds = catalog.map(r => r.originId);
  const task = svc.startImport(zipPath, importIds);
  assert.equal(task.status().running, true);
  const result = await task.promise;
  assert.equal(result.imported, 3, JSON.stringify(result));
  const rows = await svc.sessionRows({ onlyImported: true });
  assert.deepEqual(rows.map(r => r.title).sort(), catalog.map(r => r.title).sort());
  assert.equal(await svc.sessionTitle(rows[0].id), rows[0].title);
  const out = join(root, 'out.zip');
  const ids = rows.map(r => r.id);
  const summary = await svc.exportAndWait(ids, out);
  assert.equal(titleReads, 2);
  assert.equal(observations, ids.length);
  assert.equal(summary.exported, 3, JSON.stringify(svc.status().errors));
  const zip = await openZip(out);
  try {
    const index = JSON.parse(await zip.read('chat_session_index.json'));
    assert.deepEqual(index.map(r => r.id), ids);
    assert.deepEqual(index.map(r => r.title), rows.map(r => r.title));
  } finally { await zip.close(); }
  assert.equal((await svc.importAndWait(zipPath, importIds)).skipped, 3);
  console.log('DSH_QUERY_OK');
} finally {
  await ctx.fiber.dispose();
  await rm(root, { recursive: true, force: true });
}
