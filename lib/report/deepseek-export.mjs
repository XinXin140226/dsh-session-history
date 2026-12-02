// 导出成 deepseek_data 兼容结构：把 DSH 事件流反推成官方会话 JSON。
// 官方包实测结构（2026-12 的 231 MB 导出）：
//   manifest.json  {export_format_version:3}
//   user.json      {user_id,email,mobile,oauth_profiles}
//   chat_sessions/<uuid>.json  {id,title,pinned,current_message_id,inserted_at,updated_at,messages}
//   chat_sessions/<uuid>_files/<file-uuid>_<原始文件名>
// 消息：{id,parent_id,role,status,thinking_enabled,search_enabled,
//        accumulated_token_usage,inserted_at,fragments[]}
// 片段：REQUEST / THINK / RESPONSE / FILE（我们只产出这四种，
//       TOOL_* 与 CONTENT_RISK 无法从 DSH 事件反推，所以不写）
import { randomUUID } from 'node:crypto';
import { turnsFromEvents } from './markdown.mjs';

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|heic)$/i;

/** 毫秒转 ISO 串；值不合法就退回 fallback。 */
export function isoOf(ms, fallback) {
  const n = Number(ms);
  if (Number.isFinite(n) && n > 0) {
    const d = new Date(n);
    if (Number.isFinite(d.getTime())) return d.toISOString();
  }
  return fallback;
}

/** 图片在包内的文件名：官方是 <文件 uuid>_<原始名>，这里保持一致。 */
export function safeImageName(fileId, name) {
  let base = String(name ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  if (base === '') base = 'image';
  if (!IMAGE_EXT.test(base)) base = base + '.png';
  return base.length > 80 ? base.slice(0, 80) : base;
}

// 把一轮里的 image 块转成 FILE 片段；没有可用字节的图只计数，不写片段
async function fileFragmentOf(blocks, atIso, ctx) {
  const files = [];
  for (const block of blocks) {
    if (block.kind !== 'image') continue;
    const name = String(block.name ?? '图片');
    let got;
    try {
      got = ctx.imageBytesOf === undefined ? undefined : await ctx.imageBytesOf(block);
    } catch {
      got = undefined;
    }
    if (got === undefined || !(got.bytes instanceof Uint8Array) || got.bytes.length === 0) {
      ctx.imagesSkipped += 1;
      continue;
    }
    const fileId = randomUUID();
    const exportPath = 'chat_sessions/' + ctx.id + '_files/' + fileId + '_' + safeImageName(fileId, name);
    ctx.files.push({ name: exportPath, data: Buffer.from(got.bytes) });
    files.push({
      id: fileId,
      file_name: name,
      file_size: got.bytes.length,
      token_usage: 0,
      inserted_at: atIso,
      export_path: exportPath,
      is_image: true,
      width: Number.isFinite(got.width) ? got.width : null,
      height: Number.isFinite(got.height) ? got.height : null,
    });
    ctx.images += 1;
  }
  return files.length === 0 ? undefined : { type: 'FILE', files };
}

/**
 * 单会话 → 官方 chat_sessions/<id>.json。
 * imageBytesOf(block) 可选，返回 {bytes, width?, height?}，拿不到就返回 undefined。
 * 返回 { session, files, images, imagesSkipped }；一条消息都没有时 session 为 undefined。
 */
export async function buildDeepSeekSession({ id, title, createdAt, events, imageBytesOf }) {
  const turns = turnsFromEvents(events);
  const nowIso = new Date().toISOString();
  const insertedIso = isoOf(createdAt, nowIso);
  const ctx = { id, files: [], images: 0, imagesSkipped: 0, imageBytesOf };
  const messages = [];

  const push = (role, atMs, fragments) => {
    messages.push({
      id: messages.length + 1,
      parent_id: messages.length === 0 ? null : messages[messages.length - 1].id,
      role,
      status: 'FINISHED',
      thinking_enabled: true,
      search_enabled: false,
      accumulated_token_usage: 0,
      inserted_at: isoOf(atMs, insertedIso),
      fragments,
    });
  };

  for (const turn of turns) {
    const atIso = isoOf(turn.at, insertedIso);
    const userBlocks = Array.isArray(turn.user) ? turn.user : [];
    const userText = userBlocks.filter(b => b.kind === 'text').map(b => b.text).join('\n\n');
    const userFragments = [];
    if (userText !== '') userFragments.push({ type: 'REQUEST', content: userText });
    const userFiles = await fileFragmentOf(userBlocks, atIso, ctx);
    if (userFiles !== undefined) userFragments.push(userFiles);
    if (userFragments.length > 0) push('USER', turn.at, userFragments);

    const assistantBlocks = Array.isArray(turn.assistant) ? turn.assistant : [];
    const assistantFragments = [];
    for (const block of assistantBlocks) {
      const text = typeof block.text === 'string' ? block.text : '';
      if (text === '') continue;
      if (block.kind === 'reasoning') assistantFragments.push({ type: 'THINK', content: text });
      else if (block.kind === 'text') assistantFragments.push({ type: 'RESPONSE', content: text });
    }
    const assistantFiles = await fileFragmentOf(assistantBlocks, isoOf(turn.assistantAt, atIso), ctx);
    if (assistantFiles !== undefined) assistantFragments.push(assistantFiles);
    if (assistantFragments.length > 0) push('ASSISTANT', turn.assistantAt ?? turn.at, assistantFragments);
  }

  if (messages.length === 0) return { session: undefined, files: ctx.files, images: ctx.images, imagesSkipped: ctx.imagesSkipped };

  const session = {
    id,
    title: typeof title === 'string' && title.trim() !== '' ? title : '未命名会话',
    pinned: false,
    current_message_id: messages[messages.length - 1].id,
    inserted_at: insertedIso,
    updated_at: messages[messages.length - 1].inserted_at,
    messages,
  };
  return { session, files: ctx.files, images: ctx.images, imagesSkipped: ctx.imagesSkipped };
}

/** user.json：官方有这个文件，但我们不编造也不泄露账号信息。 */
export function buildUser() {
  return { user_id: '', email: null, mobile: null, oauth_profiles: [] };
}

/** manifest.json：同时带官方键与本插件键，两边解析器都认得。 */
export function buildManifest({ exportedAt, sessions, data, chatSessions, failed, images, imagesSkipped }) {
  return {
    export_format_version: 3,
    schema: 'dsh-session-history/export',
    version: 3,
    exportedAt,
    sessions,
    data,
    chatSessions: chatSessions ?? [],
    failed,
    images,
    imagesSkipped,
  };
}
