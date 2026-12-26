// 0.5.1.1：导入再导出往返自测。工具检索、内容提示、图片、附件元数据、置顶、续聊都不丢。
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { Context } from '@deepseek-ai/cordis';
import { apply as jsonlPlugin } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { buildZip } from '../lib/zip/writer.mjs';
import { openZip } from '../lib/zip/reader.mjs';
import { readCatalog, runImport } from '../lib/plan/importer.mjs';
import { runExport } from '../lib/plan/exporter.mjs';
import { buildDeepSeekSession } from '../lib/report/deepseek-export.mjs';
import { parseSession } from '../lib/deepseek/parse.mjs';
import { IdMap } from '../lib/store/idmap.mjs';
import { TaskLock } from '../lib/store/lock.mjs';
import { TaskProgress } from '../lib/store/progress.mjs';
import { OriginalStore } from '../lib/store/originals.mjs';

const TMP = '/tmp/test-roundtrip';
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const T0 = Date.parse('2026-03-01T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const IMG1 = Buffer.from('PNGDATA-RT-1');
const IMG2 = Buffer.from('PNGDATA-RT-2');
const IMG1_PATH = 'chat_sessions/origin-rt-1_files/img-u1_截图.png';
const IMG2_PATH = 'chat_sessions/origin-rt-1_files/img-a2_图二.png';

const origin = {
  id: 'origin-rt-1', title: '往返测试', pinned: true, current_message_id: 4,
  inserted_at: iso(T0), updated_at: iso(T0 + 4000),
  messages: [
    {
      id: 1, parent_id: null, role: 'USER', status: 'FINISHED', thinking_enabled: true,
      search_enabled: false, accumulated_token_usage: 0, inserted_at: iso(T0),
      fragments: [
        { type: 'REQUEST', content: '问题A' },
        { type: 'FILE', files: [
          { id: 'img-u1', file_name: '截图.png', file_size: IMG1.length, token_usage: 0, inserted_at: iso(T0), export_path: IMG1_PATH, is_image: true, width: 12, height: 34 },
          { id: 'file-u1', file_name: '笔记.txt', file_size: 10, token_usage: 0, inserted_at: iso(T0), export_path: null, is_image: false, width: null, height: null },
        ] },
      ],
    },
    {
      id: 2, parent_id: 1, role: 'ASSISTANT', status: 'FINISHED', thinking_enabled: true,
      search_enabled: true, accumulated_token_usage: 123, inserted_at: iso(T0 + 1000),
      fragments: [
        { type: 'THINK', content: '想一下', elapsed_secs: 1.5 },
        { type: 'TOOL_SEARCH', stage_id: 's1', queries: ['测试检索'], results: [{ title: '示例', url: 'https://example.com/a' }] },
        { type: 'TOOL_OPEN', stage_id: 's1', status: 'FINISHED', url: 'https://example.com/a', title: '示例', site_name: 'example' },
        { type: 'RESPONSE', content: '回答A' },
        { type: 'CONTENT_RISK', content: 'This response is AI-generated, for reference only.', style: 'default' },
      ],
    },
    {
      id: 3, parent_id: 2, role: 'USER', status: 'FINISHED', thinking_enabled: true,
      search_enabled: false, accumulated_token_usage: 0, inserted_at: iso(T0 + 2000),
      fragments: [{ type: 'REQUEST', content: '问题B' }],
    },
    {
      id: 4, parent_id: 3, role: 'ASSISTANT', status: 'FINISHED', thinking_enabled: false,
      search_enabled: false, accumulated_token_usage: 0, inserted_at: iso(T0 + 3000),
      fragments: [
        { type: 'THINK', content: '再想一下', elapsed_secs: 0.25 },
        { type: 'RESPONSE', content: '回答B' },
        { type: 'FILE', files: [
          { id: 'img-a2', file_name: '图二.png', file_size: IMG2.length, token_usage: 0, inserted_at: iso(T0 + 3000), export_path: IMG2_PATH, is_image: true, width: 56, height: 78 },
        ] },
      ],
    },
  ],
};
const zipPath = TMP + '/official.zip';
writeFileSync(zipPath, buildZip([
  { name: 'manifest.json', data: JSON.stringify({ export_format_version: 3 }) },
  { name: 'user.json', data: JSON.stringify({ user_id: '', email: null, mobile: { mobile_number: '', area_code: '' }, oauth_profiles: [] }) },
  { name: 'chat_session_index.json', data: JSON.stringify([{ id: origin.id, title: origin.title, pinned: true, message_count: origin.messages.length, inserted_at: origin.inserted_at, updated_at: origin.updated_at }]) },
  { name: 'chat_sessions/origin-rt-1.json', data: JSON.stringify(origin) },
  { name: IMG1_PATH, data: IMG1 },
  { name: IMG2_PATH, data: IMG2 },
]));

const fails = [];
const check = (name, cond, extra) => { if (!cond) fails.push(name + (extra === undefined ? '' : ' ' + extra)); };
const typeCounts = (messages) => {
  const c = {};
  for (const m of messages) for (const f of m.fragments ?? []) c[f.type] = (c[f.type] ?? 0) + 1;
  return c;
};
const textOf = (messages) => messages.map(m => (m.fragments ?? [])
  .filter(f => ['REQUEST', 'THINK', 'RESPONSE'].includes(f.type))
  .map(f => f.content).join(';')).join(';');

async function importZip(tag, withImages) {
  const root = TMP + '/' + tag;
  mkdirSync(root, { recursive: true });
  const ctx = new Context();
  await ctx.plugin(jsonlPlugin, { root: root + '/sessions', compression: 'zstd' });
  const originals = new OriginalStore(root + '/originals');
  let seq = 0;
  const attachments = withImages ? {
    saveImage: async ({ data, mediaType, name }) => {
      seq += 1;
      return { attachmentId: 'sha256:rt-saved-' + tag + '-' + seq, mediaType, bytes: data.length, width: 1, height: 1, name };
    },
  } : undefined;
  const services = {
    persistence: ctx.sessionPersistence, idmap: new IdMap(root + '/idmap.ndjson'),
    lock: new TaskLock(root + '/task.lock'), progress: new TaskProgress(() => {}),
    params: { batchSize: 120 }, resolveCwd: () => root, presetIdFor: () => 'minimal',
    timeStrategy: 'original', includeToolLine: true, toolSummary: 'queries', provenance: false,
    attachments, withImages, originals,
  };
  const imp = await runImport({ zipPath, selectedIds: ['origin-rt-1'], services });
  const newId = services.idmap.get('origin-rt-1');
  const outPath = root + '/export.zip';
  const exp = await runExport({
    sessionIds: [newId], outPath,
    services: {
      persistence: ctx.sessionPersistence, lock: new TaskLock(root + '/exp.lock'),
      progress: new TaskProgress(() => {}), isImported: () => true,
      originalOf: (id) => originals.get(id),
    },
  });
  const z = await openZip(outPath);
  const name = [...z.entries.keys()].find(n => /^chat_sessions\/[^/]+\.json$/.test(n));
  const exported = JSON.parse(await z.read(name));
  const rawJson = JSON.stringify(exported);
  const entries = [...z.entries.keys()];
  const imgBytes = [];
  for (const e of entries) if (e.includes('_files/')) imgBytes.push(Buffer.from(await z.read(e)).toString());
  await z.close();
  await ctx.fiber.dispose();
  return { imp, exp, exported, rawJson, entries, imgBytes, originals };
}

// 场景 1：图片开启，完整往返
const rt = await importZip('withimg', true);
check('导入成功', rt.imp.imported === 1 && rt.imp.failed === 0, JSON.stringify(rt.imp));
check('导入图片数', rt.imp.images === 2, String(rt.imp.images));
check('原图全部保存', (await rt.originals.usage()).files === 2, JSON.stringify(await rt.originals.usage()));
check('导出图片不跳过', rt.exp.images === 2 && rt.exp.imagesSkipped === 0, JSON.stringify({ images: rt.exp.images, skipped: rt.exp.imagesSkipped }));
check('片段计数一致', JSON.stringify(typeCounts(rt.exported.messages)) === JSON.stringify(typeCounts(origin.messages)), JSON.stringify(typeCounts(rt.exported.messages)));
check('消息数一致', rt.exported.messages.length === origin.messages.length, String(rt.exported.messages.length));
check('文本一致', textOf(rt.exported.messages) === textOf(origin.messages));
check('置顶保留', rt.exported.pinned === true);
check('会话时间保留', rt.exported.inserted_at === origin.inserted_at && rt.exported.updated_at === origin.updated_at);
check('消息开关保留', rt.exported.messages[1].search_enabled === true && rt.exported.messages[3].thinking_enabled === false);
check('搜索片段字段保留', JSON.stringify(rt.exported.messages[1].fragments[1]) === JSON.stringify(origin.messages[1].fragments[1]));
check('打开片段字段保留', JSON.stringify(rt.exported.messages[1].fragments[2]) === JSON.stringify(origin.messages[1].fragments[2]));
check('内容提示保留', rt.exported.messages[1].fragments[4].type === 'CONTENT_RISK');
check('思考耗时保留', rt.exported.messages[1].fragments[0].elapsed_secs === 1.5);
check('无内部字段外泄', !rt.rawJson.includes('dsh_attachment_id') && !rt.rawJson.includes('dshImport'));
const exportedFiles = rt.exported.messages.flatMap(m => m.fragments).filter(f => f.type === 'FILE').flatMap(f => f.files);
const imgEntries = exportedFiles.filter(f => f.is_image);
check('图片条目与包内文件', imgEntries.length === 2 && rt.imgBytes.length === 2, String(imgEntries.length) + '/' + rt.imgBytes.length);
check('图片字节一致', rt.imgBytes.includes(IMG1.toString()) && rt.imgBytes.includes(IMG2.toString()));
check('图片路径可找', imgEntries.every(f => rt.entries.includes(f.export_path)), JSON.stringify(imgEntries.map(f => f.export_path)));
check('非图片附件保元数据', exportedFiles.some(f => f.is_image === false && f.file_name === '笔记.txt' && f.export_path === null));
check('图片尺寸保留', imgEntries[0].width === 12 && imgEntries[0].height === 34);
const zz = await openZip(TMP + '/withimg/export.zip');
const idx = JSON.parse(await zz.read('chat_session_index.json'));
await zz.close();
check('索引置顶与消息数', idx[0].pinned === true && idx[0].message_count === 4, JSON.stringify(idx[0]));
const back = await readCatalog(TMP + '/withimg/export.zip');
check('导出包可回读', back.length === 1 && back[0].kind === 'deepseek' && back[0].messageCount === 4, JSON.stringify(back));
check('导出文件可被解析', parseSession(rt.exported, { toolSummary: 'line' }).turns.length > 0);

// 场景 2：图片关闭时，工具和内容提示仍然保留，图片变占位文字
const noimg = await importZip('noimg', false);
check('关图导入成功', noimg.imp.imported === 1 && noimg.imp.images === 0, JSON.stringify(noimg.imp));
check('关图工具片段保留', noimg.exported.messages[1].fragments.some(f => f.type === 'TOOL_SEARCH') && noimg.exported.messages[1].fragments.some(f => f.type === 'TOOL_OPEN'));
check('关图内容提示保留', noimg.exported.messages[1].fragments.some(f => f.type === 'CONTENT_RISK'));
check('关图图片占位', noimg.exported.messages.some(m => m.fragments.some(f => typeof f.content === 'string' && f.content.includes('[附件：截图.png]'))) && noimg.exported.messages.some(m => m.fragments.some(f => typeof f.content === 'string' && f.content.includes('[附件：图二.png]'))));
check('关图跳过计数', noimg.exp.images === 0 && noimg.exp.imagesSkipped === 2, JSON.stringify({ images: noimg.exp.images, skipped: noimg.exp.imagesSkipped }));
check('关图非图片附件保留', noimg.exported.messages[0].fragments.some(f => f.type === 'FILE' && f.files.some(x => x.file_name === '笔记.txt')));

// 场景 3：导入后在 DSH 里继续聊，导出同时包含原始消息和新消息
const rawUser = {
  id: 1, parent_id: null, role: 'USER', status: 'FINISHED', thinking_enabled: true,
  search_enabled: false, accumulated_token_usage: 0, inserted_at: iso(T0),
  fragments: [{ type: 'REQUEST', content: '历史问' }],
};
const rawAssistant = {
  id: 2, parent_id: 1, role: 'ASSISTANT', status: 'FINISHED', thinking_enabled: true,
  search_enabled: false, accumulated_token_usage: 0, inserted_at: iso(T0 + 1000),
  fragments: [
    { type: 'TOOL_SEARCH', queries: ['历史检索'], results: [] },
    { type: 'CONTENT_RISK', content: 'AI-generated', style: 'default' },
    { type: 'RESPONSE', content: '历史答' },
  ],
};
const mixedEvents = [
  { type: 'turn/start', time: T0, data: { turn: 1 } },
  { type: 'user/message', time: T0 + 500, data: {
    content: [{ type: 'text', text: '历史问' }],
    dshImport: { raw: rawUser, session: { pinned: true, inserted_at: origin.inserted_at, updated_at: origin.updated_at, originId: origin.id } },
  } },
  { type: 'assistant/message', time: T0 + 1000, data: {
    message: { content: [{ type: 'text', text: '历史答' }] },
    dshImport: { raw: rawAssistant },
  } },
  { type: 'turn/end', time: T0 + 1000, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'turn/start', time: T0 + 2000, data: { turn: 2 } },
  { type: 'user/message', time: T0 + 2500, data: { content: [{ type: 'text', text: '继续问' }] } },
  { type: 'assistant/message', time: T0 + 3000, data: { message: { content: [{ type: 'reasoning', text: '继续想' }, { type: 'text', text: '继续答' }] } } },
  { type: 'turn/end', time: T0 + 3000, data: { turn: 2, reason: { kind: 'completed' } } },
];
const merged = await buildDeepSeekSession({ id: 'mixed', title: '续聊测试', createdAt: T0, events: mixedEvents });
const msgs = merged.session.messages;
check('续聊消息数', msgs.length === 4, String(msgs.length));
check('续聊保留工具片段', msgs[1].fragments.some(f => f.type === 'TOOL_SEARCH'));
check('续聊保留内容提示', msgs[1].fragments.some(f => f.type === 'CONTENT_RISK'));
check('续聊新用户消息', msgs[2].role === 'USER' && msgs[2].fragments[0].content === '继续问' && msgs[2].id === 3);
check('续聊新助手消息', msgs[3].role === 'ASSISTANT' && msgs[3].fragments.some(f => f.content === '继续答') && msgs[3].id === 4);
check('续聊父链', msgs[1].parent_id === 1 && msgs[2].parent_id === 2 && msgs[3].parent_id === 3);
check('续聊置顶保留', merged.session.pinned === true);
check('续聊时间更新', merged.session.inserted_at === origin.inserted_at && merged.session.updated_at === iso(T0 + 3000), merged.session.updated_at);

// 场景 4：DSH 原生会话的图片，从附件存储回退取字节
const nativeRoot = TMP + '/native';
mkdirSync(nativeRoot, { recursive: true });
const nctx = new Context();
await nctx.plugin(jsonlPlugin, { root: nativeRoot + '/sessions', compression: 'zstd' });
const nativeId = 'session-00000000-2222-3333-4444-555555555555';
const nh = await nctx.sessionPersistence.create({ version: 4, id: nativeId, createdAt: T0, cwd: nativeRoot, isSeeded: false });
await nh.append([
  { type: 'turn/start', seq: 0, time: T0, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: T0 + 1, data: { turn: 1, step: 1 } },
  { type: 'user/message', seq: 2, time: T0 + 2, surfaceOp: 'append', data: {
    role: 'user', id: 'u-native', source: { kind: 'user' },
    content: [{ type: 'text', text: '看原生图' }, { type: 'image', attachment: { attachmentId: 'sha256:native1', name: '原生.png' } }],
  } },
  { type: 'assistant/message', seq: 3, time: T0 + 3, surfaceOp: 'append', data: {
    turn: 1, step: 1, stream: [],
    message: { id: 'a-native', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '看到了' }] },
  } },
  { type: 'step/end', seq: 4, time: T0 + 4, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: 5, time: T0 + 5, data: { turn: 1, reason: { kind: 'completed' } } },
]);
await nh.flush();
await nh.close();
const nOut = nativeRoot + '/export.zip';
const nexp = await runExport({
  sessionIds: [nativeId], outPath: nOut,
  services: {
    persistence: nctx.sessionPersistence, lock: new TaskLock(nativeRoot + '/exp.lock'),
    progress: new TaskProgress(() => {}), isImported: () => false,
    attachmentBytes: async ({ id } = {}) => (id === 'native1' ? { bytes: new Uint8Array(Buffer.from('NATIVE')) } : undefined),
  },
});
check('原生图片回退导出', nexp.exported === 1 && nexp.images === 1 && nexp.imagesSkipped === 0, JSON.stringify({ exported: nexp.exported, images: nexp.images, skipped: nexp.imagesSkipped }));
const nz = await openZip(nOut);
const nsName = [...nz.entries.keys()].find(n => /^chat_sessions\/[^/]+\.json$/.test(n));
const ns = JSON.parse(await nz.read(nsName));
const nsFile = ns.messages[0].fragments.find(f => f.type === 'FILE')?.files?.[0];
const nsBytes = nsFile ? Buffer.from(await nz.read(nsFile.export_path)).toString() : '';
await nz.close();
check('原生图片进包且字节一致', nsFile?.is_image === true && nsBytes === 'NATIVE', nsBytes);
await nctx.fiber.dispose();

if (fails.length > 0) {
  console.log('ROUNDTRIP_FAIL\n  ' + fails.join('\n  '));
  process.exit(1);
}
console.log('ROUNDTRIP_OK 全部通过');
process.exit(0);
