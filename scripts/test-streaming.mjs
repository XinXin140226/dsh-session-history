// 流式导出和读写回归：不依赖墙钟速度，断言窗口、顺序、格式与恢复语义。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildZip, writeZipStream } from '../lib/zip/writer.mjs';
import { openZip } from '../lib/zip/reader.mjs';
import { runExport } from '../lib/plan/exporter.mjs';
import { readCatalog, runImport } from '../lib/plan/importer.mjs';
import { sessionRows } from '../lib/host/sessions.mjs';
import { OriginalStore } from '../lib/store/originals.mjs';
import { TaskProgress } from '../lib/store/progress.mjs';
import { TaskLock } from '../lib/store/lock.mjs';
import { IdMap } from '../lib/store/idmap.mjs';

const dir = await mkdtemp(join(tmpdir(), 'history-test-'));
const file = join(dir, 'test.zip');
const lock = new TaskLock(join(dir, 'task.lock'));
const progress = new TaskProgress(() => {});
const idmap = new IdMap(join(dir, 'map.ndjson'));
try {
  // 跨越缓冲区、异步压缩、直接存储、多字节名称和 ZIP64。
  const files = [
    { name: '空.txt', data: '' },
    { name: '大.json', data: '测试'.repeat(60000) },
    { name: '原图.jpg', data: randomBytes(300000), store: true },
    ...Array.from({ length: 500 }, (_, i) => ({
      name: 'chat_sessions/' + i + '.json', data: JSON.stringify({ id: String(i), title: '会话' + i, messages: [] }),
    })),
  ];
  const expected = buildZip(files, { forceZip64: true });
  assert.equal(await writeZipStream(files, file, { forceZip64: true }), expected.length);
  assert.deepEqual(await readFile(file), expected);
  const zip = await openZip(file);
  try {
    for (const { name, data } of files) {
      assert.deepEqual(await zip.read(name, { sequential: true }), Buffer.from(data));
    }
    assert.ok(zip.stats.readCalls < 20);
    assert.equal(zip.stats.wholeLoaded, false);
  } finally { await zip.close(); }
  const rows = await readCatalog(file);
  assert.equal(rows.length, 500);
  assert.equal(rows.at(-1).title, '会话499');

  async function* interrupted() {
    yield files[2];
    throw new Error('中断');
  }
  await assert.rejects(writeZipStream(interrupted(), file), /中断/);
  assert.equal(await writeZipStream([], file), 0);
  assert.deepEqual(await readFile(file), expected);
  assert.ok(!(await readdir(dir)).some(name => name.endsWith('.part')));

  // 取消发生在第一次 await 前后，未处理条目都应计为跳过；首次导入不扫库。
  let listCalls = 0;
  const persistence = { list() { listCalls++; return []; } };
  const importing = runImport({ zipPath: file, selectedIds: ['0', '1', '2'], services: { lock, progress, persistence, idmap } });
  progress.cancel();
  assert.equal((await importing).skipped, 3);
  assert.equal(progress.get().outcome, 'cancelled');
  assert.equal(listCalls, 0);

  // 首条延迟，后续读取不能无限超前；导出中取消保留已开始的条目。
  const started = [];
  const disposed = [];
  const services = {
    lock, progress, canObserve: true, concurrency: 2,
    sessionQuery: {
      async observeSession(id) {
        started.push(id);
        if (id === 'a') {
          await new Promise(resolve => setImmediate(resolve));
          progress.cancel();
        }
        return {
          events: [{ type: 'user/message', time: 1700000000000, data: { content: [{ type: 'text', text: id }] } }],
          [Symbol.dispose]() { disposed.push(id); },
        };
      },
    },
  };
  const stats = await runExport({ sessionIds: ['a', 'b', 'c', 'd'], outPath: file, services });
  assert.deepEqual(started, ['a', 'b']);
  assert.deepEqual(disposed.sort(), started);
  assert.equal(stats.outcome, 'cancelled');
  assert.equal(stats.exported, 2);
  assert.equal(stats.skipped, 2);
  assert.deepEqual((await readCatalog(file)).map(r => r.originId), started);
  assert.equal(progress.get().skipped, 2);

  // 目标为目录，最终发布失败。确保临时文件、锁和状态都正确清理。
  await assert.rejects(runExport({ sessionIds: ['b'], outPath: dir, services }));
  assert.equal(lock.held, false);
  assert.equal(progress.get().outcome, 'failed');
  assert.ok(!(await readdir(dir)).some(name => name.endsWith('.part')));

  // 快照有标题时绝不回读日志。超过 50 条仍只批量请求一次。
  let reads = 0;
  let opens = 0;
  const sessionQuery = {
    listSessions: () => rows.map(r => ({ sessionId: r.originId })),
    readTitleSnapshots(ids) {
      reads++;
      return ids.map(id => ({ status: 'fulfilled', value: { title: { title: '标题' + id } } }));
    },
  };
  const listing = { sessionQuery, idmap, params: { concurrency: 2 }, persistence: { open() { opens++; } } };
  assert.equal((await sessionRows(listing))[499].title, '标题499');
  assert.equal(reads, 1);
  assert.equal(opens, 0);
  idmap.record('origin', '2', { title: '旧标题' });
  assert.deepEqual((await sessionRows(listing, { onlyImported: true })).map(r => r.id), ['2']);

  // 旧快照 + 新增量 + 截断末行。合并前重启也必须读到新图片。
  const path = join(dir, 'originals');
  const store = new OriginalStore(path);
  await store.put('old', Buffer.from('old'), 'image/png', '旧.png');
  await store.flush();
  const snapshot = join(path, 'index.json');
  const old = await readFile(snapshot, 'utf8');
  await Promise.all(['a', 'b', 'a'].map(id => store.put(id, Buffer.from(id), 'image/png', id)));
  assert.equal(await readFile(snapshot, 'utf8'), old);
  await appendFile(join(path, 'index.pending.ndjson'), '["incomplete');
  const restored = new OriginalStore(path);
  assert.deepEqual(await restored.usage(), { files: 3, bytes: 5 });
  assert.equal((await restored.get('a')).bytes.toString(), 'a');
  await restored.flush();
  assert.equal(Object.keys(JSON.parse(await readFile(snapshot))).length, 3);
  assert.equal((await restored.clear()).files, 3);
  assert.equal((await new OriginalStore(path).usage()).files, 0);
  console.log('STREAMING_OK');
} finally {
  await rm(dir, { recursive: true, force: true });
}
