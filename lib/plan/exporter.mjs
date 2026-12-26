// 导出执行器：从 sessionQuery 读会话，渲染 Markdown，打包 zip，后台跑，支持取消。
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { titleFromEvents } from '../report/turns.mjs';
import { writeZipToFile } from '../zip/writer.mjs';
import { buildDeepSeekSession, buildManifest, buildUser, buildChatSessionIndex } from '../report/deepseek-export.mjs';

// 先找原图仓库，再找 DSH 附件存储。两处都拿不到才跳过并计数。
function imageBytesProvider(services) {
  const originalOf = services.originalOf;
  const attachmentBytes = services.attachmentBytes;
  if (typeof originalOf !== 'function' && typeof attachmentBytes !== 'function') return undefined;
  return async (block) => {
    const ref = block?.attachment ?? {};
    const raw = String(ref.attachmentId ?? ref.id ?? ref.sha256 ?? '');
    const id = raw.replace(/^sha256:/, '');
    if (typeof originalOf === 'function' && id !== '') {
      try {
        const got = await originalOf(id);
        if (got !== undefined && got?.bytes !== undefined) {
          return { bytes: got.bytes, width: got.width, height: got.height };
        }
      } catch {
        // 原图仓库读失败继续试附件存储
      }
    }
    if (typeof attachmentBytes === 'function') {
      try {
        const got = await attachmentBytes({ ref, id });
        if (got !== undefined && got?.bytes !== undefined) {
          return { bytes: got.bytes, width: got.width, height: got.height };
        }
      } catch {
        // 附件存储也读不到就按缺失处理
      }
    }
    return undefined;
  };
}

export async function readSessionEvents(services, sessionId) {
  const { sessionQuery, persistence } = services;
  if (sessionQuery?.readSession) {
    const got = await sessionQuery.readSession(sessionId);
    // 0.2.2 返回 {session,events}；也兼容旧的裸数组形状
    const events = Array.isArray(got) ? got : (got?.events ?? got?.result?.events ?? got?.log?.events);
    if (Array.isArray(events)) return events;
  }
  if (persistence?.open) {
    const reader = await persistence.open(sessionId, 'read');
    try {
      const { events } = await reader.read();
      return events;
    } finally {
      await reader.close();
    }
  }
  throw new Error('当前环境没有可读会话的服务');
}

/** 单个会话的官方结构产物：会话 JSON 与图片条目。不再写插件私有文件。 */
export async function sessionArtifacts({ sessionId, title, createdAt, events, imageBytesOf }) {
  const built = await buildDeepSeekSession({ id: sessionId, title, createdAt, events, imageBytesOf });
  const files = [];
  if (built.session !== undefined) {
    files.push({ name: `chat_sessions/${sessionId}.json`, data: Buffer.from(JSON.stringify(built.session), 'utf8') });
    for (const f of built.files) files.push(f);
  }
  const indexEntry = built.session === undefined
    ? undefined
    : {
      id: built.session.id,
      title: built.session.title,
      pinned: built.session.pinned === true,
      message_count: built.session.messages.length,
      inserted_at: built.session.inserted_at,
      updated_at: built.session.updated_at,
    };
  return { files, indexEntry, images: built.images, imagesSkipped: built.imagesSkipped };
}

export async function runExport({ sessionIds, outPath, services }) {
  const { lock, progress, isImported } = services;
  lock.acquire();
  progress.start('export', sessionIds.length);
  const summary = { exported: 0, failed: 0, skipped: 0, bytes: 0, images: 0, imagesSkipped: 0, files: [] };
  const bytesProvider = imageBytesProvider(services);
  const governor = services.governor;
  // 并发读会话按档位决定（低档 1 个），但所有产物按输入顺序写入，结果与串行完全一致
  const concurrency = Math.max(1, Math.min(Number(services.concurrency) || 1, sessionIds.length || 1));

  try {
    const files = [];
    const indexEntries = [];
    const results = new Array(sessionIds.length);
    let next = 0;

    const worker = async () => {
      for (;;) {
        if (progress.cancelled) return;
        const idx = next;
        next += 1;
        if (idx >= sessionIds.length) return;
        const sessionId = sessionIds[idx];
        const started = Date.now();
        let title = sessionId;
        try {
          const events = await readSessionEvents(services, sessionId);
          title = titleFromEvents(events, sessionId);
          progress.setCurrent(title);

          const art = await sessionArtifacts({
            sessionId, title, createdAt: events[0]?.time, events, imageBytesOf: bytesProvider,
          });
          results[idx] = { ok: true, art };
        } catch (e) {
          results[idx] = { ok: false, title, error: String(e?.message ?? e) };
        }
        governor?.record?.(Date.now() - started);
        await new Promise(r => setImmediate(r));
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    for (let idx = 0; idx < sessionIds.length; idx += 1) {
      const res = results[idx];
      if (res === undefined) {
        // 取消或并发降档导致这条没跑：算跳过
        summary.skipped += 1;
        progress.skip();
        continue;
      }
      if (res.ok && res.art.files.length > 0) {
        files.push(...res.art.files);
        if (res.art.indexEntry !== undefined) indexEntries.push(res.art.indexEntry);
        summary.images += res.art.images;
        summary.imagesSkipped += res.art.imagesSkipped;
        summary.exported += 1;
        progress.bump('done');
      } else if (res.ok) {
        summary.skipped += 1;
        progress.skip();
      } else {
        summary.failed += 1;
        progress.fail(res.title, res.error);
      }
    }

    // 一个都没导出来就不落盘（路由据此返回 400）；导出了就落完整包，取消也一样
    if (files.length === 0) return { ...summary, cancelled: progress.cancelled };
    // 纯官方结构：索引、用户占位、版本清单，不再夹带插件私有文件
    files.push({ name: 'chat_session_index.json', data: Buffer.from(JSON.stringify(buildChatSessionIndex(indexEntries)), 'utf8') });
    files.push({ name: 'user.json', data: Buffer.from(JSON.stringify(buildUser()), 'utf8') });
    files.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(buildManifest()), 'utf8') });

    await mkdir(dirname(outPath), { recursive: true });
    summary.bytes = writeZipToFile(files, outPath);
    summary.files = files.map(f => f.name);
  } finally {
    progress.finish(progress.cancelled ? 'cancelled' : 'completed');
    lock.release();
  }

  return { ...summary, outcome: progress.cancelled ? 'cancelled' : 'completed' };
}