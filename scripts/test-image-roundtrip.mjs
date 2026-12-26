// 插件导出包回导：交换格式里的图片要能通过包内官方结构找回字节。
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { buildZip } from '../lib/zip/writer.mjs';
import { toExchangeSession } from '../lib/report/exchange.mjs';
import { buildDeepSeekSession } from '../lib/report/deepseek-export.mjs';
import { readCatalog, runImport } from '../lib/plan/importer.mjs';
import { IdMap } from '../lib/store/idmap.mjs';
import { TaskLock } from '../lib/store/lock.mjs';
import { TaskProgress } from '../lib/store/progress.mjs';
import { Context } from '@deepseek-ai/cordis';
import { apply as jsonlPlugin } from '@deepseek-ai/dsh-session-persistence-jsonl';

const TMP = '/tmp/test-image-roundtrip';
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const T0 = Date.parse('2026-03-01T10:00:00.000Z');
const events = [
  { type: 'session/title', time: T0, data: { title: '带图的插件包' } },
  { type: 'turn/start', time: T0, data: { turn: 1 } },
  { type: 'user/message', time: T0 + 1000, data: { content: [
    { type: 'text', text: '看这张图' },
    { type: 'image', attachment: { attachmentId: 'sha256:img-a', name: '截图.png' } },
  ] } },
  { type: 'assistant/message', time: T0 + 2000, data: { message: { id: 'm2', role: 'assistant', content: [
    { type: 'text', text: '看到了' },
  ] } } },
];
const bytesOf = async () => ({ bytes: Buffer.from('PNGDATA-123'), width: 10, height: 20 });
const official = await buildDeepSeekSession({ id: 'session-origin', title: '带图的插件包', createdAt: T0, events, imageBytesOf: bytesOf });
const exchange = toExchangeSession({ id: 'session-origin', title: '带图的插件包', createdAt: T0, events, imported: false });
const files = [
  // 老版插件包格式，用于验证向后兼容的回导
  { name: 'manifest.json', data: JSON.stringify({ schema: 'dsh-session-history/export', version: 2, exportedAt: new Date(T0).toISOString(), sessions: [], data: ['data/带图的插件包.json'], failed: 0 }) },
  { name: 'data/带图的插件包.json', data: JSON.stringify(exchange) },
  { name: 'chat_sessions/session-origin.json', data: JSON.stringify(official.session) },
  ...official.files,
];
const zipPath = TMP + '/plugin-with-image.zip';
writeFileSync(zipPath, buildZip(files));

// 官方结构确实带了图片路径
const officialFile = official.session.messages[0].fragments.find(f => f.type === 'FILE').files[0];
const okFile = typeof officialFile.export_path === 'string' && files.some(f => f.name === officialFile.export_path);

const ctx = new Context();
await ctx.plugin(jsonlPlugin, { root: TMP + '/sessions', compression: 'zstd' });
const saved = [];
const attachments = {
  saveImage: async ({ data, mediaType, name }) => {
    const ref = { attachmentId: 'sha256:saved-1', mediaType, bytes: data.length, width: 10, height: 20, name };
    saved.push({ name, bytes: data.length });
    return ref;
  },
};
const progress = new TaskProgress(() => {});
const services = {
  persistence: ctx.sessionPersistence, idmap: new IdMap(TMP + '/idmap.ndjson'),
  lock: new TaskLock(TMP + '/task.lock'), progress, params: { batchSize: 120 },
  resolveCwd: () => TMP, presetIdFor: () => 'ptc', timeStrategy: 'original',
  includeToolLine: true, provenance: false, toolSummary: 'line',
  attachments, withImages: true,
};
const cat = await readCatalog(zipPath);
const one = cat.find(r => r.kind === 'exchange');
const res = await runImport({ zipPath, selectedIds: [one.originId], services });

// 读回会话，确认图片块带回附件引用
const rows = await ctx.sessionPersistence.list();
const reader = await ctx.sessionPersistence.open(rows[0].header.id, 'read');
const { events: out } = await reader.read();
await reader.close();
const imgBlock = out.flatMap(e => e.data?.content ?? e.data?.message?.content ?? []).find(b => b?.type === 'image');

const ok = okFile && res.imported === 1 && res.images === 1 && res.imageFailures === 0
  && saved.length === 1 && saved[0].bytes === 11 && imgBlock?.attachment?.bytes === 11
  && !out.some(e => JSON.stringify(e).includes('[附件：截图.png]'));
console.log('官方结构带图:', okFile, '导入:', JSON.stringify({ imported: res.imported, images: res.images, failures: res.imageFailures }), '图片块:', Boolean(imgBlock));
console.log(ok ? 'IMAGE_ROUNDTRIP_OK' : 'IMAGE_ROUNDTRIP_FAIL');
await ctx.fiber.dispose();
process.exit(ok ? 0 : 1);
