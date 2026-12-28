// 合成数据，不接触用户的会话。每种场景单独启动 Node，避免 RSS 高水位互相干扰。
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { readCatalog } from '../lib/plan/importer.mjs';
import { runExport } from '../lib/plan/exporter.mjs';
import { TaskProgress } from '../lib/store/progress.mjs';
import { TaskLock } from '../lib/store/lock.mjs';
import { buildZip } from '../lib/zip/writer.mjs';
import { openZip } from '../lib/zip/reader.mjs';

const mode = process.argv[2] ?? 'export';
const dir = await mkdtemp(join(tmpdir(), 'history-bench-'));
const path = join(dir, 'out.zip');
const delay = monitorEventLoopDelay({ resolution: 10 });
async function time(work) {
  delay.enable();
  await new Promise(r => setTimeout(r, 30));
  const start = performance.now();
  await work();
  const ms = Math.round(performance.now() - start);
  await new Promise(r => setTimeout(r, 30));
  delay.disable();
  console.log({ mode, ms, peakRSSMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    maxLoopDelayMs: Math.round(delay.max / 1e6) });
}

try {
  if (mode === 'catalog') {
    const files = Array.from({ length: 2000 }, (_, i) => ({
      name: 'chat_sessions/' + i + '.json',
      data: JSON.stringify({ id: String(i), title: '测试' + i, messages: [{ text: '问答'.repeat(500) }] }),
    }));
    await writeFile(path, buildZip(files));
    await time(async () => assert.equal((await readCatalog(path)).length, files.length));
  } else if (mode === 'export') {
    const sessionIds = Array.from({ length: 64 }, (_, i) => 'session-' + i);
    // 模拟已经压缩的 1 MiB 图片，不测图像解码或宿主查询耗时。
    const sample = randomBytes(1024 ** 2);
    sample.set([255, 216, 255]);
    const services = {
      lock: new TaskLock(join(dir, 'task.lock')), progress: new TaskProgress(() => {}), concurrency: 2,
      sessionQuery: { readSession: async id => [{ type: 'user/message', time: 1700000000000,
        data: { content: [{ type: 'image', attachment: { attachmentId: id, name: 'photo.jpg' } }] } }] },
      attachmentBytes: async () => ({ bytes: Buffer.from(sample) }),
    };
    await time(async () => {
      const stats = await runExport({ sessionIds, outPath: path, services });
      assert.equal(stats.exported, sessionIds.length);
      assert.equal(stats.images, sessionIds.length);
    });
    const zip = await openZip(path);
    try {
      for (const name of zip.entries.keys()) if (name.endsWith('.jpg')) assert.deepEqual(await zip.read(name), sample);
    } finally { await zip.close(); }
  } else if (mode === 'dsh') {
    // 从同一套样例导入 40 个 v4 会话。计时包括读取标题和导出，不含导入。
    process.env.DSH_HOME = dir;
    process.env.FIXTURE_DIR = dir;
    const { Context } = await import('@deepseek-ai/cordis');
    const { apply: jsonl } = await import('@deepseek-ai/dsh-session-persistence-jsonl');
    const { default: PersistedData } = await import('@deepseek-ai/dsh-session-data-persisted');
    const { default: Projections } = await import('@deepseek-ai/dsh-session-projection');
    const { default: Query } = await import('@deepseek-ai/dsh-session-query');
    const plugin = await import('../index.js');
    const { ensureFixtures } = await import('./fixtures.mjs');
    const ctx = new Context();
    try {
      ctx.provide('sessions', { list: () => [], get: () => undefined });
      ctx.provide('connection', { fetch: { register() {} } });
      await ctx.plugin(jsonl, { root: join(dir, 'sessions'), compression: 'zstd' });
      await ctx.plugin(PersistedData);
      await ctx.plugin(Projections);
      await ctx.plugin(Query);
      await ctx.plugin(plugin, { dataDir: join(dir, 'plugin'), exportDir: dir, tier: 'mid' });
      const svc = ctx.sessionHistory;
      const { official, count } = ensureFixtures();
      const ids = (await svc.catalog(official)).map(r => r.originId);
      assert.equal((await svc.startImport(official, ids).promise).imported, count);
      await time(async () => {
        const rows = await svc.sessionRows();
        assert.equal(rows.length, count);
        const summary = await svc.exportAndWait(rows.map(r => r.id), path);
        assert.equal(summary.exported, count, JSON.stringify(svc.status().errors));
      });
      assert.equal((await readCatalog(path)).length, count);
    } finally { await ctx.fiber.dispose(); }
  } else throw new Error('用法：node scripts/bench-io.mjs catalog|export|dsh');
} finally { await rm(dir, { recursive: true, force: true }); }
