// 导出成 deepseek_data 兼容结构：把 DSH 事件流反推成官方会话 JSON。
// 官方包实测结构（2026-12 的 231 MB 导出）：
//   manifest.json  {export_format_version:3}
//   user.json      {user_id,email,mobile,oauth_profiles}
//   chat_sessions/<uuid>.json  {id,title,pinned,current_message_id,inserted_at,updated_at,messages}
//   chat_sessions/<uuid>_files/<file-uuid>_<原始文件名>
// 消息：{id,parent_id,role,status,thinking_enabled,search_enabled,
//        accumulated_token_usage,inserted_at,fragments[]}
// 导入过的消息会在 DSH 事件里带上原始 DeepSeek 消息（dshImport.raw），
// 导出时优先按原样还原工具检索、内容提示、附件元数据和消息边界。
// 只有 DSH 里新产生的消息才从文本块重新拼成 REQUEST/THINK/RESPONSE/FILE。
import { randomUUID } from 'node:crypto';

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

/** 清掉只在 DSH 内部用的字段，导出的包保持官方字段。 */
function cleanFile(file) {
  const out = { ...file };
  delete out.dsh_attachment_id;
  return out;
}

// 图片已编码，直接存入 ZIP。同一原图在多条消息重复出现时，共用一个条目。
function addImage(ctx, id, name, bytes) {
  const prefix = 'chat_sessions/' + ctx.id + '_files/';
  const suffix = '_' + safeImageName(id, name);
  let path = prefix + id + suffix;
  const previous = ctx.paths.get(path);
  if (previous?.equals(bytes)) return path;
  if (previous) path = prefix + randomUUID() + suffix;
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  ctx.files.push({ name: path, data, store: true });
  ctx.paths.set(path, data);
  return path;
}

// 把一组 image 块写成 FILE 片段；拿不到字节的图只计数，不写片段（和旧行为一致）。
async function imagesFragmentOf(blocks, atIso, ctx) {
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
    const exportPath = addImage(ctx, fileId, name, got.bytes);
    files.push({
      id: fileId,
      file_name: name,
      file_size: got.bytes.length,
      token_usage: 0,
      inserted_at: atIso,
      export_path: exportPath,
      is_image: true,
      width: Number.isFinite(got.width) ? got.width : (Number.isFinite(block.attachment?.width) ? block.attachment.width : null),
      height: Number.isFinite(got.height) ? got.height : (Number.isFinite(block.attachment?.height) ? block.attachment.height : null),
    });
    ctx.images += 1;
  }
  return files.length === 0 ? undefined : { type: 'FILE', files };
}

// 原始消息还原：保留片段顺序和所有字段，只重建包内图片路径。
async function rawMessageToOfficial(raw, ctx) {
  if (raw === null || typeof raw !== 'object') return undefined;
  const msg = structuredClone(raw);
  const role = msg.role;
  const fragments = [];
  const placeholders = [];
  const flushPlaceholders = () => {
    if (placeholders.length === 0) return;
    fragments.push({ type: role === 'USER' ? 'REQUEST' : 'RESPONSE', content: placeholders.join('\n\n') });
    placeholders.length = 0;
  };

  for (const frag of Array.isArray(msg.fragments) ? msg.fragments : []) {
    if (frag?.type !== 'FILE' || !Array.isArray(frag.files)) {
      fragments.push(frag);
      continue;
    }
    const kept = [];
    for (const file of frag.files) {
      if (file?.is_image === true) {
        const id = String(file.dsh_attachment_id ?? '').replace(/^sha256:/, '');
        let got;
        if (id !== '' && ctx.imageBytesOf !== undefined) {
          try {
            got = await ctx.imageBytesOf({
              kind: 'image',
              name: file.file_name,
              attachment: ctx.refOf(id) ?? { attachmentId: 'sha256:' + id, name: file.file_name },
            });
          } catch {
            got = undefined;
          }
        }
        if (got !== undefined && got.bytes instanceof Uint8Array && got.bytes.length > 0) {
          const fileId = typeof file.id === 'string' && file.id !== '' ? file.id : randomUUID();
          const name = String(file.file_name ?? '图片');
          const exportPath = addImage(ctx, fileId, name, got.bytes);
          const out = cleanFile(file);
          out.id = fileId;
          out.export_path = exportPath;
          out.file_size = got.bytes.length;
          out.width = Number.isFinite(got.width) ? got.width : (Number.isFinite(file.width) ? file.width : null);
          out.height = Number.isFinite(got.height) ? got.height : (Number.isFinite(file.height) ? file.height : null);
          kept.push(out);
          ctx.images += 1;
        } else {
          ctx.imagesSkipped += 1;
          placeholders.push('[附件：' + String(file.file_name ?? '未命名') + ']');
        }
        continue;
      }
      // 非图片附件：官方导出包里通常 export_path 为 null，只保留元数据
      kept.push(cleanFile(file));
    }
    flushPlaceholders();
    if (kept.length > 0) fragments.push({ ...frag, files: kept });
  }
  flushPlaceholders();

  if (fragments.length === 0) return undefined;
  msg.fragments = fragments;
  return msg;
}

function userBlocksOf(event) {
  const blocks = [];
  for (const block of event.data?.content ?? []) {
    if (block.type === 'text') blocks.push({ kind: 'text', text: block.text });
    else if (block.type === 'image') blocks.push({ kind: 'image', name: block.attachment?.name, attachment: block.attachment });
  }
  return blocks;
}

function assistantBlocksOf(event) {
  const blocks = [];
  for (const block of event.data?.message?.content ?? []) {
    if (block.type === 'reasoning') blocks.push({ kind: 'reasoning', text: block.text });
    else if (block.type === 'text') blocks.push({ kind: 'text', text: block.text });
    else if (block.type === 'image') blocks.push({ kind: 'image', name: block.attachment?.name, attachment: block.attachment });
  }
  return blocks;
}

/**
 * 单会话 → 官方 chat_sessions/<id>.json。
 * imageBytesOf(block) 可选，返回 {bytes, width?, height?}，拿不到就返回 undefined。
 * 返回 { session, files, images, imagesSkipped }；一条消息都没有时 session 为 undefined。
 */
export async function buildDeepSeekSession({ id, title, createdAt, events, imageBytesOf }) {
  const nowIso = new Date().toISOString();
  const insertedIso = isoOf(createdAt, nowIso);
  // 一条带工具调用的消息可能被拆成多个事件，原文与图片不一定在同一个事件。
  // 仅在首次还原图片时按会话建立引用表，保留宿主的尺寸、媒体类型和坐标信息。
  let imageRefs;
  function refOf(id) {
    if (!imageRefs) {
      imageRefs = new Map();
      for (const event of events) {
        if (event.type !== 'user/message' && event.type !== 'assistant/message') continue;
        for (const block of event.data?.content ?? event.data?.message?.content ?? []) {
          const ref = block?.attachment;
          if (block?.type === 'image' && ref?.attachmentId) {
            imageRefs.set(String(ref.attachmentId).replace(/^sha256:/, ''), ref);
          }
        }
      }
    }
    return imageRefs.get(id);
  }
  const ctx = { id, files: [], paths: new Map(), images: 0, imagesSkipped: 0, imageBytesOf, refOf };
  const messages = [];
  const usedIds = new Set();
  let nextId = 1;
  let hasNewMessages = false;
  let meta;
  let currentTurnStart;

  const allocId = () => {
    while (usedIds.has(nextId)) nextId += 1;
    const value = nextId;
    nextId += 1;
    usedIds.add(value);
    return value;
  };
  const noteId = (value) => {
    usedIds.add(value);
    if (typeof value === 'number' && Number.isFinite(value)) nextId = Math.max(nextId, value + 1);
  };
  const baseTime = (event) => (Number.isFinite(currentTurnStart) ? currentTurnStart : event.time);

  for (const event of events) {
    if (event.type === 'turn/start') {
      currentTurnStart = event.time;
      continue;
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue;

    const imported = event.data?.dshImport;
    // 导入工具调用时一条 DeepSeek 消息会拆成多个 DSH 步骤，只有第一段带原始消息。
    if (imported?.skipExport === true) continue;
    if (imported?.session !== undefined && meta === undefined) meta = imported.session;

    if (imported?.raw !== undefined) {
      const restored = await rawMessageToOfficial(imported.raw, ctx);
      if (restored === undefined) continue;
      const msg = restored;
      if (msg.id === undefined || msg.id === null || msg.id === '') msg.id = allocId();
      else noteId(msg.id);
      if (msg.parent_id === undefined) msg.parent_id = messages.length === 0 ? null : messages[messages.length - 1].id;
      messages.push(msg);
      continue;
    }

    hasNewMessages = true;
    const atMs = event.type === 'user/message' ? baseTime(event) : event.time;
    const atIso = isoOf(atMs, insertedIso);
    const fragments = [];
    if (event.type === 'user/message') {
      const blocks = userBlocksOf(event);
      const text = blocks.filter(b => b.kind === 'text').map(b => b.text).join('\n\n');
      if (text !== '') fragments.push({ type: 'REQUEST', content: text });
      const files = await imagesFragmentOf(blocks, atIso, ctx);
      if (files !== undefined) fragments.push(files);
      if (fragments.length === 0) continue;
      messages.push({
        id: allocId(),
        parent_id: messages.length === 0 ? null : messages[messages.length - 1].id,
        role: 'USER',
        status: 'FINISHED',
        thinking_enabled: true,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: atIso,
        fragments,
      });
      continue;
    }

    const blocks = assistantBlocksOf(event);
    const start = Number.isFinite(currentTurnStart) ? currentTurnStart : event.time;
    const elapsed = Number.isFinite(start) && Number.isFinite(event.time)
      ? Math.max(0, Number(((event.time - start) / 1000).toFixed(3)))
      : 0;
    for (const block of blocks) {
      const text = typeof block.text === 'string' ? block.text : '';
      if (text === '') continue;
      if (block.kind === 'reasoning') fragments.push({ type: 'THINK', content: text, elapsed_secs: elapsed });
      else if (block.kind === 'text') fragments.push({ type: 'RESPONSE', content: text });
    }
    const files = await imagesFragmentOf(blocks, atIso, ctx);
    if (files !== undefined) fragments.push(files);
    if (fragments.length === 0) continue;
    messages.push({
      id: allocId(),
      parent_id: messages.length === 0 ? null : messages[messages.length - 1].id,
      role: 'ASSISTANT',
      status: 'FINISHED',
      thinking_enabled: true,
      search_enabled: false,
      accumulated_token_usage: 0,
      inserted_at: atIso,
      fragments,
    });
  }

  if (messages.length === 0) return { session: undefined, files: ctx.files, images: ctx.images, imagesSkipped: ctx.imagesSkipped };

  const rawInserted = typeof meta?.inserted_at === 'string' && meta.inserted_at !== '' ? meta.inserted_at : undefined;
  const rawUpdated = typeof meta?.updated_at === 'string' && meta.updated_at !== '' ? meta.updated_at : undefined;
  const lastMessage = messages[messages.length - 1];
  const session = {
    id,
    title: typeof title === 'string' && title.trim() !== '' ? title : '未命名会话',
    pinned: meta?.pinned === true,
    current_message_id: lastMessage.id,
    inserted_at: rawInserted ?? insertedIso,
    updated_at: hasNewMessages ? lastMessage.inserted_at : (rawUpdated ?? lastMessage.inserted_at),
    messages,
  };
  return { session, files: ctx.files, images: ctx.images, imagesSkipped: ctx.imagesSkipped };
}

/** user.json：官方有这个文件，但我们不编造也不泄露账号信息。 */
export function buildUser() {
  return { user_id: '', email: null, mobile: { mobile_number: '', area_code: '' }, oauth_profiles: [] };
}

/** manifest.json：和官方导出完全一致，只有格式版本号。 */
export function buildManifest() {
  return { export_format_version: 3 };
}

/** chat_session_index.json：官方索引条目。 */
export function buildChatSessionIndex(sessions) {
  return (Array.isArray(sessions) ? sessions : []).map(session => ({
    id: session.id,
    title: session.title,
    pinned: session.pinned === true,
    message_count: Number.isFinite(session.message_count)
      ? session.message_count
      : (Array.isArray(session.messages) ? session.messages.length : 0),
    inserted_at: session.inserted_at,
    updated_at: session.updated_at,
  }));
}
