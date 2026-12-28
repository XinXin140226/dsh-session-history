// 仅在装有 DeepSeek Harness 0.4 的测试目录运行。所有会话、工作区和附件均为临时样例。
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { Context } from '@deepseek-ai/cordis';
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl';
import * as sqlite from '@deepseek-ai/dsh-session-persistence-sqlite';
import PersistedData from '@deepseek-ai/dsh-session-data-persisted';
import Projections from '@deepseek-ai/dsh-session-projection';
import Query from '@deepseek-ai/dsh-session-query-sqlite';
import Search from '@deepseek-ai/dsh-session-search-sqlite';
import LocalAttachments from '@deepseek-ai/dsh-attachment-local';
import Storage from '@deepseek-ai/dsh-storage';
import * as jsonStorage from '@deepseek-ai/dsh-storage-json';
import * as domain from '@deepseek-ai/dsh-storage-domain';
import Workspaces from '@deepseek-ai/dsh-workspace';
import * as plugin from '../index.js';
import { buildZip } from '../lib/zip/writer.mjs';
import { openZip } from '../lib/zip/reader.mjs';

// 装载 0.4 原版 SlotCore，仅模拟外层模块装载、React 和插槽声明。组件渲染另有 UI 测试。
async function checkSlots() {
  const modules = new Map();
  const window = { __ModuleLoader__: { load: row => modules.set(row.id, row.factory) } };
  for (const url of [import.meta.resolve('@deepseek-ai/dsh-client-ui-slots/client'), import.meta.resolve('../client.js')]) {
    vm.runInNewContext(await readFile(new URL(url), 'utf8'), { window, queueMicrotask });
  }
  const { SlotCore } = modules.get('@deepseek-ai/dsh-client-ui-slots')();
  const slots = new SlotCore();
  const names = ['settings.section', 'settings.onboarding', 'sidebar.footer.action'];
  const children = Object.fromEntries(names.map(name => [name, { kind: 'list', scope: 'root' }]));
  const release = slots.register({ name: 'root', children }, () => {});
  slots.inject = (name, fn) => fn();
  let stop;
  modules.get('dsh-session-history')(() => ({})).apply({ slots, effect(fn) { stop = fn(); } });
  for (const name of names) assert.equal(slots.entriesOfSlot(name).length, 1, name);
  stop();
  for (const name of names) assert.equal(slots.entriesOfSlot(name).length, 0, name);
  release();
  console.log('DSH_04_SLOTS_OK');
}
await checkSlots();

const query = '蓝鲸迁移样例';
const originId = 'history-png';
const png = await sharp({ create: { width: 8, height: 6, channels: 3, background: 'blue' } }).png().toBuffer();
async function fixture(path) {
  const image = { id: 'pic', file_name: 'blue.png', is_image: true, export_path: 'chat_sessions/history-png_files/pic_blue.png' };
  const header = { id: originId, title: '带图样例', inserted_at: '2026-01-01T00:00:00Z' };
  const messages = [
    { role: 'USER', fragments: [{ type: 'REQUEST', content: query }, { type: 'FILE', files: [image] }] },
    { role: 'ASSISTANT', fragments: [{ type: 'RESPONSE', content: '收到图片' }] },
  ];
  await writeFile(path, buildZip([
    { name: 'chat_session_index.json', data: JSON.stringify([header]) },
    { name: 'chat_sessions/' + originId + '.json', data: JSON.stringify({ ...header, messages }) },
    { name: image.export_path, data: png },
  ]));
}

async function checkSearch(search, ids) {
  const signal = AbortSignal.timeout(5000);
  for (;;) {
    signal.throwIfAborted();
    const matches = new Set();
    for await (const frame of search.stream({ query }, { signal })) {
      if (frame.type === 'matches') for (const item of frame.items) matches.add(item.sessionId);
      if (frame.type === 'done' && frame.complete) {
        assert.deepEqual(matches, new Set(ids));
        return;
      }
    }
    await delay(20);
  }
}

async function continueSession(persistence, id) {
  const handle = await persistence.open(id, 'write');
  try {
    const { events } = await handle.read();
    assert.ok(!events.some(e => e.type === 'environment/change'));
    const time = events.at(-1).time + 1000;
    const next = [
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'step/start', data: { turn: 2, step: 1 } },
      { type: 'user/message', surfaceOp: 'append', data: {
        id: 'follow-up', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '接着聊' }],
      } },
      { type: 'assistant/message', surfaceOp: 'append', data: { turn: 2, step: 1, stream: [], message: {
        id: 'reply', role: 'assistant', source: { kind: 'model', provider: 'test', model: 'test' },
        content: [{ type: 'text', text: '继续回答' }],
      } } },
      { type: 'step/end', data: { turn: 2, step: 1 } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ];
    await handle.append(next.map((e, i) => ({ ...e, seq: events.length + i, time: time + i })));
    await handle.flush();
  } finally { await handle.close(); }
}

for (const backend of [jsonl, sqlite]) {
  const root = await mkdtemp(join(tmpdir(), 'history-04-'));
  process.env.DSH_HOME = root;
  const ctx = new Context();
  try {
    ctx.provide('sessions', { list: () => [], get: () => undefined });
    ctx.provide('connection', { fetch: { register() {} } });
    const flushed = new Set();
    ctx.on('session-persistence/flush', ids => { for (const id of ids) flushed.add(id); });
    await ctx.plugin(backend, { root: join(root, 'sessions'), compression: 'zstd', recovery: 'report', coldAfterDays: 0 });
    await ctx.plugin(PersistedData);
    await ctx.plugin(Projections);
    await ctx.plugin(Query, { path: ':memory:', openAt: 'never' });
    await ctx.plugin(Search, { indexPath: ':memory:', warmup: false, queryWaitMs: 2000 });
    await ctx.plugin(Storage);
    await ctx.plugin(jsonStorage, { root: join(root, 'storage') });
    await ctx.plugin(domain, { backend: 'json' });
    await ctx.plugin(Workspaces);
    await ctx.plugin(LocalAttachments, { dshHome: join(root, 'separate-attachments') });
    await ctx.plugin(plugin, { dataDir: join(root, 'plugin'), exportDir: root });
    const { sessionHistory: svc, sessionPersistence: store, sessionSearch, workspaceRegistry } = ctx;
    assert.equal(sessionSearch.capabilities().enabled, true);
    await checkSearch(sessionSearch, []);
    const zipPath = join(root, 'input.zip');
    await fixture(zipPath);
    const selected = [originId];
    const result = await svc.importAndWait(zipPath, selected);
    assert.equal(result.imported, 1, JSON.stringify(svc.status()));
    assert.equal(result.images, 1, JSON.stringify(svc.status()));
    assert.equal(result.workspaceWarnings, undefined, JSON.stringify(svc.status()));
    const [id] = svc.importedIds();
    assert.ok(flushed.has(id), '批末未交付持久化通知');
    assert.ok(workspaceRegistry.list().some(ws => ws.sessionIds.includes(id)));
    await checkSearch(sessionSearch, [id]);
    assert.equal((await svc.sessionRows({ onlyImported: true }))[0].title, '带图样例');
    assert.equal((await svc.importAndWait(zipPath, selected)).skipped, 1);
    await continueSession(store, id);
    const surface = await ctx.sessionQuery.readSurface(id);
    assert.equal(surface.events.filter(e => e.type === 'user/message').length, 2);
    await svc.clearOriginals();
    const out = join(root, 'output.zip');
    const exported = await svc.exportAndWait([id], out);
    assert.equal(exported.exported, 1, JSON.stringify(svc.status()));
    assert.equal(exported.images, 1, JSON.stringify(exported));
    const zip = await openZip(out);
    try {
      const { messages } = JSON.parse(await zip.read('chat_sessions/' + id + '.json'));
      assert.equal(messages.length, 4);
      assert.equal(messages.at(-1).fragments[0].content, '继续回答');
      const file = messages[0].fragments.find(f => f.type === 'FILE').files[0];
      assert.equal(file.dsh_attachment_id, undefined);
      assert.deepEqual(await zip.read(file.export_path), png);
    } finally { await zip.close(); }
    // 完整引用校验失败时不能改读同一路径、把坏图打包。
    const ref = surface.events.find(e => e.type === 'user/message').data.content.find(b => b.type === 'image').attachment;
    const object = ctx.attachments.imageHostPath(ref);
    await writeFile(object, Buffer.from('invalid'));
    const corrupt = await svc.exportAndWait([id], join(root, 'corrupt.zip'));
    assert.equal(corrupt.imagesSkipped, 1);
    assert.equal(corrupt.images, 0);
    await writeFile(object, png);
    assert.equal(store.capabilities().delete, backend === jsonl);
    if (store.capabilities().delete) {
      await workspaceRegistry.deleteSession(id);
      assert.equal(await store.stat(id), undefined);
      assert.equal((await svc.importAndWait(zipPath, selected)).imported, 1);
      const [replacement] = svc.importedIds();
      assert.notEqual(replacement, id);
      assert.equal((await store.list()).length, 1);
      await checkSearch(sessionSearch, [replacement]);
    }
    console.log('DSH_04_OK', backend.name);
  } finally {
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
}
