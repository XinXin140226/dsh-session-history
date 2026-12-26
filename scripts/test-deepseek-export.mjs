// 0.4.4：官方 deepseek_data 兼容导出的单元自测（纯函数层 + 目录识别）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { openZip } from '../lib/zip/reader.mjs';
import { buildZip } from '../lib/zip/writer.mjs';
import { buildDeepSeekSession, buildManifest, buildUser, isoOf, buildChatSessionIndex } from '../lib/report/deepseek-export.mjs';
import { readCatalog } from '../lib/plan/importer.mjs';
import { parseSession } from '../lib/deepseek/parse.mjs';

const T0 = Date.parse('2026-03-01T10:00:00.000Z');
const fails = [];
const check = (name, cond, extra) => { if (!cond) fails.push(name + (extra === undefined ? '' : ' ' + extra)); };

const events = [
  { type: 'session/title', time: T0, data: { title: '导出兼容性' } },
  { type: 'turn/start', time: T0, data: { turn: 1 } },
  { type: 'user/message', time: T0 + 1000, data: { content: [
    { type: 'text', text: '你好' },
    { type: 'image', attachment: { attachmentId: 'sha256:img-a', name: '截图.png' } },
  ] } },
  { type: 'assistant/message', time: T0 + 2000, data: { message: { content: [
    { type: 'reasoning', text: '想想' },
    { type: 'text', text: '你好呀' },
  ] } } },
];

const bytesOf = async (block) => (block?.attachment?.attachmentId === 'sha256:img-a'
  ? { bytes: Buffer.from('PNGDATA'), width: 10, height: 20 } : undefined);

const built = await buildDeepSeekSession({ id: 's1', title: '导出兼容性', createdAt: T0, events, imageBytesOf: bytesOf });
const s = built.session;
check('有会话', s !== undefined);
check('官方键顺序', JSON.stringify(Object.keys(s)) === JSON.stringify(['id', 'title', 'pinned', 'current_message_id', 'inserted_at', 'updated_at', 'messages']), JSON.stringify(Object.keys(s)));
check('id 保留', s.id === 's1');
check('置顶为 false', s.pinned === false);
const [u, a] = s.messages;
check('两条消息', s.messages.length === 2);
check('消息 id 从 1 连续', u.id === 1 && a.id === 2);
check('parent 链', u.parent_id === null && a.parent_id === 1);
check('current_message_id 指最后一条', s.current_message_id === 2);
check('角色', u.role === 'USER' && a.role === 'ASSISTANT');
check('状态与开关字段', u.status === 'FINISHED' && u.thinking_enabled === true && u.search_enabled === false && u.accumulated_token_usage === 0);
check('时间 ISO 毫秒', u.inserted_at === new Date(T0).toISOString() && a.inserted_at === new Date(T0 + 2000).toISOString(), u.inserted_at + ' / ' + a.inserted_at);
check('会话插入时间', s.inserted_at === new Date(T0).toISOString());
check('updated_at 取最后一条', s.updated_at === a.inserted_at);
check('USER 片段顺序', u.fragments[0].type === 'REQUEST' && u.fragments[0].content === '你好' && u.fragments[1].type === 'FILE');
const file = u.fragments[1].files[0];
check('FILE 片段字段', file.is_image === true && file.file_size === 7 && file.width === 10 && file.height === 20 && file.token_usage === 0);
check('FILE 文件名带原始名', /^chat_sessions\/s1_files\/[0-9a-f-]{36}_截图\.png$/.test(file.export_path), file.export_path);
check('export_path 与包内条目一致', built.files.length === 1 && built.files[0].name === file.export_path && built.files[0].data.length === 7);
check('图片计数', built.images === 1 && built.imagesSkipped === 0);
check('ASSISTANT 片段', a.fragments[0].type === 'THINK' && a.fragments[0].content === '想想' && a.fragments[1].type === 'RESPONSE' && a.fragments[1].content === '你好呀');

// 拿不到原图字节：不写 FILE 片段，只计数
const noBytes = await buildDeepSeekSession({ id: 's2', title: '无原图', createdAt: T0, events, imageBytesOf: async () => undefined });
check('无原图时不写 FILE', noBytes.session.messages[0].fragments.length === 1 && noBytes.session.messages[0].fragments[0].type === 'REQUEST');
check('无原图时计数', noBytes.imagesSkipped === 1 && noBytes.images === 0 && noBytes.files.length === 0);

// 没有图片提供者时也不能崩
const noProvider = await buildDeepSeekSession({ id: 's3', title: '无提供者', createdAt: T0, events });
check('无提供者也能导', noProvider.session.messages.length === 2 && noProvider.imagesSkipped === 1);

// 空会话
const empty = await buildDeepSeekSession({ id: 's4', title: '空', createdAt: T0, events: [] });
check('空会话不产文件', empty.session === undefined && empty.files.length === 0);

// 时间兜底
check('isoOf 兜底', isoOf('x', 'FALLBACK') === 'FALLBACK' && isoOf(T0, 'F') === new Date(T0).toISOString());

// user.json / manifest.json
const user = buildUser();
check('user.json 键', JSON.stringify(Object.keys(user)) === JSON.stringify(['user_id', 'email', 'mobile', 'oauth_profiles']));
const mf = buildManifest();
check('manifest 官方版本号', mf.export_format_version === 3);
check('manifest 只有官方键', Object.keys(mf).join(',') === 'export_format_version', Object.keys(mf).join(','));
const idx = buildChatSessionIndex([s]);
check('索引条目键与官方一致', idx.length === 1 && Object.keys(idx[0]).join(',') === 'id,title,pinned,message_count,inserted_at,updated_at', JSON.stringify(idx[0]));
check('索引消息数', idx[0].message_count === s.messages.length);
const idxFromCount = buildChatSessionIndex([{ id: 's1', title: 't', pinned: false, message_count: s.messages.length, inserted_at: s.inserted_at, updated_at: s.updated_at }]);
check('索引接受仅含 message_count 的条目', idxFromCount[0].message_count === s.messages.length, String(idxFromCount[0].message_count));

// 目录识别：真官方包没有 chat_session_index.json，标题要从会话文件里取
const OFFICIAL_DIR = '/tmp/test-deepseek-export';
mkdirSync(OFFICIAL_DIR, { recursive: true });
const officialZip = OFFICIAL_DIR + '/official-only.zip';
const other = { id: 's5', title: '更早的会话', pinned: true, inserted_at: new Date(T0 - 86400000).toISOString(), updated_at: new Date(T0 - 86400000).toISOString(), messages: [] };
writeFileSync(officialZip, buildZip([
  { name: 'manifest.json', data: JSON.stringify({ export_format_version: 3 }) },
  { name: 'user.json', data: JSON.stringify(user) },
  { name: 'chat_sessions/s1.json', data: JSON.stringify(s) },
  { name: 'chat_sessions/s5.json', data: JSON.stringify(other) },
  { name: file.export_path, data: built.files[0].data },
]));
const cat = await readCatalog(officialZip);
check('官方包能列出会话', cat.length === 2, String(cat.length));
check('标题从文件里取', cat[0].title === '导出兼容性' && cat[1].title === '更早的会话', JSON.stringify(cat.map(c => c.title)));
check('按更新时间倒序', cat[0].originId === 's1');
check('置顶与消息数', cat[1].pinned === true && cat[0].messageCount === 2);
check('官方包走 deepseek 分支', cat.every(c => c.kind === 'deepseek'));

// 兼容性：产出的会话 JSON 能被本插件现有的官方解析器吃下
const parsed = parseSession(s, { toolSummary: true });
check('现有解析器能解析', parsed !== undefined && JSON.stringify(parsed).includes('你好呀'));
check('解析出两轮消息', JSON.stringify(parsed).includes('你好') && JSON.stringify(parsed).includes('想想'));

// 0.5.0：插件自己的包（schema=dsh-session-history/export + data/*.json）目录识别与官方字段补齐
const PLUGIN_DIR = '/tmp/test-deepseek-export-plugin';
mkdirSync(PLUGIN_DIR, { recursive: true });
const exchange = {
  schema: 'dsh-session-history/exchange',
  version: 1,
  origin: { sessionId: 'session-x', imported: false },
  title: '插件包会话',
  pinned: true,
  createdAt: T0,
  turns: [
    { index: 1, at: T0, user: [{ kind: 'text', text: '问一句' }], assistant: [{ kind: 'reasoning', text: '想一下' }, { kind: 'text', text: '答一句' }] },
  ],
};
const pluginZip = PLUGIN_DIR + '/plugin.zip';
writeFileSync(pluginZip, buildZip([
  { name: 'manifest.json', data: JSON.stringify({ schema: 'dsh-session-history/export', version: 2, exportedAt: new Date(T0).toISOString(), sessions: [], data: ['data/插件包会话.json'], failed: 0 }) },
  { name: 'data/插件包会话.json', data: JSON.stringify(exchange) },
]));
const pcat = await readCatalog(pluginZip);
check('插件包能列出会话', pcat.length === 1 && pcat[0].kind === 'exchange', JSON.stringify(pcat.map(c => [c.kind, c.originId])));
check('插件包保留置顶', pcat[0].pinned === true);

// 插件包导入端补齐官方消息字段
const { exchangeToDeepSeek } = await import('../lib/plan/importer.mjs');
const conv = exchangeToDeepSeek(exchange);
check('补齐会话键顺序', JSON.stringify(Object.keys(conv)) === JSON.stringify(['id', 'title', 'pinned', 'current_message_id', 'inserted_at', 'updated_at', 'messages']), JSON.stringify(Object.keys(conv)));
check('消息 id 从 1 连续且成链', conv.messages.length === 2 && conv.messages[0].id === 1 && conv.messages[1].id === 2 && conv.messages[0].parent_id === null && conv.messages[1].parent_id === 1);
check('消息含官方字段', conv.messages[1].status === 'FINISHED' && conv.messages[1].thinking_enabled === true && conv.messages[1].search_enabled === false && conv.messages[1].accumulated_token_usage === 0 && typeof conv.messages[1].inserted_at === 'string');
check('补链后可被解析器吃下', parseSession(conv, { toolSummary: 'line' }).turns.length === 1);

// 图片条目确实在包里
const zip = await openZip(officialZip);
try {
  check('图片进包', zip.entries.has(file.export_path));
  check('user.json 在包内', zip.entries.has('user.json'));
  const img = await zip.read(file.export_path);
  check('图片字节一致', Buffer.from(img).toString() === 'PNGDATA');
} finally { await zip.close(); }

if (fails.length > 0) {
  console.log('DEEPSEEK_EXPORT_FAIL\n  ' + fails.join('\n  '));
  process.exit(1);
}
console.log('DEEPSEEK_EXPORT_OK ' + (fails.length === 0 ? '全部通过' : ''));
process.exit(0);
