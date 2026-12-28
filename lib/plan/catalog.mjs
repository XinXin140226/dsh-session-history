import { openZip } from '../zip/reader.mjs';

// 插件包里的结构化轮次 → 官方 chat_sessions/<id>.json 的消息形状。
// 字段顺序与真实导出保持一致：id/parent_id/role/status/thinking_enabled/
// search_enabled/accumulated_token_usage/inserted_at/fragments。
export function exchangeToDeepSeek(one, official) {
  if (one?.schema !== 'dsh-session-history/exchange' || !Array.isArray(one.turns)) {
    throw new Error('这个结构化数据不是本插件导出的格式');
  }
  // 插件导出的包里同时有官方结构，图片的 export_path 只在官方结构里。
  // 按角色顺序把官方 FILE 条目对回交换格式里的图片，回导时图片才不会丢。
  const officialFiles = { USER: [], ASSISTANT: [] };
  if (Array.isArray(official?.messages)) {
    for (const m of official.messages) {
      const role = m?.role === 'ASSISTANT' ? 'ASSISTANT' : 'USER';
      for (const f of Array.isArray(m?.fragments) ? m.fragments : []) {
        if (f?.type === 'FILE' && Array.isArray(f.files)) officialFiles[role].push(...f.files);
      }
    }
  }
  let userCursor = 0;
  let assistantCursor = 0;
  const fileOf = (role, name) => {
    const list = officialFiles[role];
    const cursor = role === 'USER' ? userCursor : assistantCursor;
    const f = list[cursor];
    if (role === 'USER') userCursor += 1; else assistantCursor += 1;
    const out = { file_name: (typeof f?.file_name === 'string' && f.file_name !== '') ? f.file_name : (name ?? '图片'), is_image: true };
    if (typeof f?.export_path === 'string' && f.export_path !== '') out.export_path = f.export_path;
    if (Number.isFinite(f?.file_size)) out.file_size = f.file_size;
    if (Number.isFinite(f?.width)) out.width = f.width;
    if (Number.isFinite(f?.height)) out.height = f.height;
    return out;
  };
  const createdMs = Number.isFinite(one.createdAt) ? one.createdAt : Date.now();
  const baseIso = new Date(createdMs).toISOString();
  const isoAt = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : baseIso);

  const messages = [];
  const push = (role, atMs, fragments) => {
    if (fragments.length === 0) return;
    messages.push({
      id: messages.length + 1,
      parent_id: messages.length === 0 ? null : messages[messages.length - 1].id,
      role,
      status: 'FINISHED',
      thinking_enabled: true,
      search_enabled: false,
      accumulated_token_usage: 0,
      inserted_at: isoAt(atMs),
      fragments,
    });
  };

  for (const turn of one.turns) {
    const atMs = Number.isFinite(turn.at) ? turn.at : createdMs;
    const userBlocks = Array.isArray(turn.user) ? turn.user : [];
    const userText = userBlocks.filter(b => b.kind === 'text').map(b => b.text).join('\n\n');
    const userFiles = userBlocks.filter(b => b.kind === 'image')
      .map(b => fileOf('USER', b.name));
    push('USER', atMs, [
      ...(userText === '' ? [] : [{ type: 'REQUEST', content: userText }]),
      ...(userFiles.length === 0 ? [] : [{ type: 'FILE', files: userFiles }]),
    ]);

    const frags = [];
    for (const b of Array.isArray(turn.assistant) ? turn.assistant : []) {
      if (b.kind === 'reasoning') frags.push({ type: 'THINK', content: b.text });
      else if (b.kind === 'text') frags.push({ type: 'RESPONSE', content: b.text });
      else if (b.kind === 'image') frags.push({ type: 'FILE', files: [fileOf('ASSISTANT', b.name)] });
    }
    push('ASSISTANT', atMs, frags);
  }

  const last = messages[messages.length - 1];
  return {
    id: one.origin?.sessionId ?? 'exchanged',
    title: one.title,
    pinned: one.pinned === true,
    current_message_id: last === undefined ? null : last.id,
    inserted_at: baseIso,
    updated_at: last === undefined ? baseIso : last.inserted_at,
    messages,
  };
}

// 清单预览和导入必须使用同一条旧包识别规则。
export async function exchangeDataPaths(zip) {
  const mf = zip.entries.has('manifest.json') ? 'manifest.json'
    : zip.entries.keys().find(name => /(^|\/)manifest\.json$/i.test(name));
  if (!mf) return;
  try {
    const m = JSON.parse(await zip.read(mf));
    if (m?.schema === 'dsh-session-history/export' && Array.isArray(m.data)) return m.data;
  } catch { /* 没有可用的 manifest，继续按官方包处理 */ }
}

async function exchangeCatalog(zip, paths) {
  const out = [];
  for (const dataPath of paths) {
    try {
      const one = JSON.parse(await zip.read(dataPath, { sequential: true }));
      if (one?.schema !== 'dsh-session-history/exchange') continue;
      out.push({
        originId: dataPath,
        title: typeof one.title === 'string' && one.title.trim() !== '' ? one.title : `会话 ${dataPath.split('/').pop().replace(/\.json$/, '').slice(-8)}`,
        pinned: one?.pinned === true,
        messageCount: Array.isArray(one.turns) ? one.turns.reduce((n, t) => n + (t.user?.length ?? 0) + (t.assistant?.length ?? 0), 0) : 0,
        updatedAtMs: Number(one.createdAt) || 0,
        kind: 'exchange',
      });
    } catch { /* 单个损坏的数据文件只跳过它 */ }
  }
  return out;
}

export async function readCatalog(zipPath) {
  const zip = await openZip(zipPath);
  try {
    const paths = await exchangeDataPaths(zip);
    if (paths?.length) {
      const out = await exchangeCatalog(zip, paths);
      if (out.length) return out;
    }

    // 索引文件名在不同版本里可能带目录或大小写不同，先模糊找
    const indexName = zip.entries.has('chat_session_index.json') ? 'chat_session_index.json'
      : zip.entries.keys().find(n => /(^|\/)chat_session_index\.json$/i.test(n));
    if (indexName !== undefined) {
      const list = JSON.parse(await zip.read(indexName));
      if (!Array.isArray(list)) throw new Error('索引文件不是数组，可能不是同一种导出包');
      const valid = list.filter(e => typeof e?.id === 'string' && e.id !== '');
      if (valid.length === 0) throw new Error('索引里没有可用会话');
      return valid.map(e => ({
        originId: e.id,
        title: typeof e.title === 'string' && e.title.trim() !== '' ? e.title : `会话 ${String(e.id).slice(-8)}`,
        pinned: e.pinned === true,
        messageCount: Number(e.message_count ?? 0),
        updatedAtMs: Date.parse(e.updated_at) || 0,
        kind: 'deepseek',
      }));
    }

    // 没有索引就逐个读 chat_sessions/*.json 取出标题、置顶、时间和消息数。
    const names = [...zip.entries.keys()];
    const sessionFiles = names.filter(n => /chat_sessions\/[^/]+\.json$/i.test(n) && !n.includes('_files/'));
    if (sessionFiles.length === 0) {
      const sample = names.slice(0, 20).join('\n  ');
      throw new Error(`这个包里没有 chat_session_index.json，也没有 chat_sessions 目录。\n包里前 20 个条目：\n  ${sample}`);
    }
    const out = [];
    let lastYield = performance.now();
    for (const path of sessionFiles) {
      if (performance.now() - lastYield > 5) {
        await new Promise(resolve => setImmediate(resolve));
        lastYield = performance.now();
      }
      const fallbackId = path.slice(path.lastIndexOf('/') + 1, -5);
      const entry = {
        originId: fallbackId,
        title: `会话 ${fallbackId.slice(-8)}`,
        pinned: false,
        messageCount: 0,
        updatedAtMs: 0,
        kind: 'deepseek',
      };
      try {
        const one = JSON.parse(await zip.read(path, { sequential: true }));
        if (typeof one?.id === 'string' && one.id.trim() !== '') entry.originId = one.id.trim();
        if (typeof one?.title === 'string' && one.title.trim() !== '') entry.title = one.title.trim();
        entry.pinned = one?.pinned === true;
        if (Array.isArray(one?.messages)) entry.messageCount = one.messages.length;
        entry.updatedAtMs = Date.parse(one?.updated_at) || Date.parse(one?.inserted_at) || 0;
      } catch { /* 单个会话读坏就保留占位标题，别让整包报废 */ }
      out.push(entry);
    }
    return out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  } finally {
    await zip.close();
  }
}
