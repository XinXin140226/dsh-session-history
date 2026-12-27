// 导入执行器。不认识 DSH 的服务实现，只接收注入进来的能力。
import { openZip } from '../zip/reader.mjs';
import { parseSession, isEmptySession } from '../deepseek/parse.mjs';
import { mapSession, assertInvariants } from '../map/events.mjs';
import { importImages } from '../deepseek/images.mjs';
import { randomUUID } from 'node:crypto';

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

export async function readCatalog(zipPath) {
  const zip = await openZip(zipPath);
  try {
    const names = [...zip.entries.keys()];

    // 本插件自己导出的包：认 manifest，读 data 下的结构化数据
    const mf = names.find(n => /(^|\/)manifest\.json$/i.test(n));
    if (mf !== undefined) {
      try {
        const m = JSON.parse(await zip.read(mf));
        if (m?.schema === 'dsh-session-history/export' && Array.isArray(m.data) && m.data.length > 0) {
          const out = [];
          for (const dataPath of m.data) {
            try {
              const one = JSON.parse(await zip.read(dataPath));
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
          if (out.length > 0) return out;
        }
      } catch { /* manifest 坏了就继续按 DeepSeek 格式试 */ }
    }

    // 索引文件名在不同版本里可能带目录或大小写不同，先模糊找
    const indexName = names.find(n => /(^|\/)chat_session_index\.json$/i.test(n));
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

    // 没有索引就按会话文件兜底。官方导出的包本来就没有 chat_session_index.json，
    // 所以这里逐个读 chat_sessions/*.json 取出标题、置顶、时间和消息数。
    const sessionFiles = names.filter(n => /chat_sessions\/[^/]+\.json$/i.test(n) && !n.includes('_files/'));
    if (sessionFiles.length === 0) {
      const sample = names.slice(0, 20).join('\n  ');
      throw new Error(`这个包里没有 chat_session_index.json，也没有 chat_sessions 目录。\n包里前 20 个条目：\n  ${sample}`);
    }
    const out = [];
    for (const path of sessionFiles) {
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
        const one = JSON.parse(await zip.read(path));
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

export async function runImport({ zipPath, selectedIds, services }) {
  // 写入前的官方干跑校验。DSH 版本变化时这个内部模块可能换了位置或改名，
  // 找不到就跳过这一步，由 persistence.create 自己校验，避免整个插件加载失败。
  let materializeAppendBatch;
  try {
    const mod = await import('@deepseek-ai/dsh-session-persistence');
    materializeAppendBatch = mod.materializeAppendBatch;
  } catch { /* 跳过干跑 */ }
  const { persistence, idmap, lock, progress, params, resolveCwd, presetId, timeStrategy = 'original', includeToolLine = true, toolSummary = 'line', provenance = true, attachments, withImages = false, withToolCalls = true } = services;

  lock.acquire();
  progress.start('import', selectedIds.length);
  const summary = { imported: 0, skipped: 0, failed: 0, events: 0, images: 0, imageFailures: 0, savedBytes: 0, toolCalls: 0, toolFailures: 0 };

  // 映射表里的旧会话如果已经被删除，就允许重新导入；否则用户删掉坏会话后
  // 仍会被 idmap 挡住，永远导不回来。取不到列表时退回旧的跳过逻辑。
  let liveSessionIds;
  try {
    const rows = await persistence.list();
    liveSessionIds = new Set(rows.map(r => r?.header?.id).filter(id => typeof id === 'string'));
  } catch { /* 没有 list 接口就按原逻辑跳过 */ }

  let zip;
  let exchangePaths;
  try {
    zip = await openZip(zipPath);

    // 插件包用自己的 manifest 判定来源，不再猜路径。读不到 manifest 才退回旧的 data/ 路径规则。
    try {
      const mfName = [...zip.entries.keys()].find(n => /(^|\/)manifest\.json$/i.test(n));
      if (mfName !== undefined) {
        const m = JSON.parse(await zip.read(mfName));
        if (m?.schema === 'dsh-session-history/export' && Array.isArray(m.data)) exchangePaths = new Set(m.data);
      }
    } catch { /* 没有 manifest 或已损坏：按会话包继续 */ }

    for (const originId of selectedIds) {
      if (progress.cancelled) {
        summary.skipped += 1;
        progress.skip();
        break;
      }
      // 旧版映射记录没有 systemHead 标记，说明当初导入的会话缺受保护系统头；
      // 这种会话不能继续聊，重新导入同一个包时要放行，不能被幂等表挡住。
      const mapped = idmap.recordOf(originId);
      const mappedSessionId = mapped?.sessionId;
      if (mapped?.systemHead === true && mappedSessionId !== undefined
        && (liveSessionIds === undefined || liveSessionIds.has(mappedSessionId))) {
        progress.skip(); summary.skipped += 1; continue;
      }

      let titleForError = originId;
      try {
        const isExchange = exchangePaths !== undefined
          ? exchangePaths.has(originId)
          : (originId.endsWith('.json') && originId.includes('data/'));
        let raw;
        if (isExchange) {
          const one = JSON.parse(await zip.read(originId));
          let official;
          const sid = one?.origin?.sessionId;
          if (typeof sid === 'string' && sid !== '') {
            try { official = JSON.parse(await zip.read(`chat_sessions/${sid}.json`)); } catch { /* 没有官方结构就按纯文字导 */ }
          }
          raw = exchangeToDeepSeek(one, official);
        } else {
          raw = JSON.parse(await zip.read(`chat_sessions/${originId}.json`));
        }
        const parsed = parseSession(raw, { toolSummary, toolCalls: withToolCalls });
        titleForError = parsed.title ?? originId;
        progress.setCurrent(titleForError);

        if (isEmptySession(parsed)) { progress.skip(); summary.skipped += 1; continue; }
        if (isExchange && parsed.turns.length === 0) { progress.skip(); summary.skipped += 1; continue; }
        const meaningfulTurns = parsed.turns.filter(t => t.userText.trim() !== '' || t.userFiles.length > 0 || t.steps.some(s => s.blocks.length > 0 || s.files.length > 0 || s.toolStages?.some(st => st.toolCalls.length > 0)));
        if (meaningfulTurns.length === 0) { progress.skip(); summary.skipped += 1; continue; }
        parsed.turns = meaningfulTurns;

        const sessionId = `session-${randomUUID()}`;
        const createdAt = timeStrategy === 'import-time' ? Date.now() : (parsed.insertedAtMs ?? Date.now());

        let imageRefs;
        if (withImages && attachments) {
          try {
            const got = await importImages({
              zip, parsed, attachments, originId, originals: services.originals,
              onWarn: (msg) => progress.warn?.(msg),
            });
            imageRefs = got.refs;
            summary.images += got.refs.size;
            summary.imageFailures += got.failures.length;
            summary.savedBytes += got.savedBytes ?? 0;
            progress.addImages?.(got.refs.size, got.failures.length, got.savedBytes ?? 0);
          } catch (e) {
            progress.warn?.(`${originId} 的图片通道整体失败：${String(e?.message ?? e)}`);
            summary.imageFailures += 1;
          }
        }

        // 官方包固定极简，插件包用调用方选的预设
        const effectivePreset = services.presetIdFor?.(isExchange ? 'exchange' : 'deepseek') ?? presetId;
        const cwd = await resolveCwd(parsed, originId);
        const { header, events, stats } = mapSession(parsed, {
          sessionId,
          cwd,
          createdAtMs: createdAt,
          presetId: effectivePreset,
          includeToolLine,
          provenance,
          imageRefs,
          importToolCalls: withToolCalls,
        });
        assertInvariants(header, events);
        summary.toolCalls += stats.toolCalls ?? 0;
        summary.toolFailures += stats.toolFailures ?? 0;
        progress.addTools?.(stats.toolCalls ?? 0, stats.toolFailures ?? 0);
        if (typeof materializeAppendBatch === 'function') materializeAppendBatch(events);

        const handle = await persistence.create(header);
        try {
          for (let i = 0; i < events.length; i += params.batchSize) {
            await handle.append(events.slice(i, i + params.batchSize));
          }
          await handle.flush();
        } finally {
          await handle.close();
        }

        // 登记进工作区：侧栏按工作区分类显示，登记失败不影响导入结果
        const attached = await services.attachWorkspace?.(sessionId, cwd);
        if (attached !== undefined && attached.ok !== true) {
          progress.warn?.([titleForError, '：已导入，但没登记进工作区（', attached.reason, '）'].join(''));
          summary.workspaceWarnings = (summary.workspaceWarnings ?? 0) + 1;
        }

        idmap.record(originId, sessionId, { title: titleForError, kind: isExchange ? 'exchange' : 'deepseek', systemHead: true });
        liveSessionIds?.add(sessionId);
        summary.imported += 1;
        summary.events += events.length;
        progress.bump('done');
      } catch (e) {
        summary.failed += 1;
        progress.fail(titleForError, String(e?.message ?? e));
      }

      await new Promise(r => setImmediate(r));
    }
  } finally {
    try { await zip?.close(); } catch { /* 已关闭 */ }
    progress.finish(progress.cancelled ? 'cancelled' : 'completed');
    lock.release();
  }

  return { ...summary, outcome: progress.cancelled ? 'cancelled' : 'completed' };
}