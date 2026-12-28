// 有界并发读取 DSH 会话，按选择顺序写出官方格式的 ZIP。
import { freemem } from 'node:os';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { titleFromEvents } from '../report/turns.mjs';
import { writeZipStream } from '../zip/writer.mjs';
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

// DSH 0.3 可按 id 直接观察活动/冷会话；旧版继续用 readSession 或 persistence。
// 所有使用事件的操作都在租约释放之前结束。
async function prepareSession(services, sessionId, imageBytesOf) {
  const { sessionQuery, governor } = services;
  const started = Date.now();
  let title = sessionId;
  try {
    const lease = services.canObserve && sessionQuery?.observeSession
      ? await sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
      : undefined;
    try {
      const events = lease?.events ?? await readSessionEvents(services, sessionId);
      title = titleFromEvents(events, sessionId);
      const art = await sessionArtifacts({ sessionId, title, createdAt: events[0]?.time, events, imageBytesOf });
      return { title, art };
    } finally {
      lease?.[Symbol.dispose]?.();
    }
  } catch (e) {
    return { title, error: String(e?.message ?? e) };
  } finally {
    governor?.record?.(Date.now() - started);
  }
}

// 窗口包含正在读取和已完成但还没写出的会话。首条慢时也不会积压后面的图片。
async function* exportFiles(ids, services, summary) {
  const { progress, governor } = services;
  const limit = Math.max(1, Math.min(4, Math.trunc(services.concurrency) || 1));
  const imageBytesOf = imageBytesProvider(services);
  const pending = [];
  const index = [];
  let next = 0;
  try {
    while (pending.length || next < ids.length) {
      if (next % 16 === 0) governor?.memoryGuard?.(freemem());
      const width = Math.max(1, Math.min(limit, governor?.params?.concurrency ?? limit));
      while (!progress.cancelled && pending.length < width && next < ids.length) {
        pending.push(prepareSession(services, ids[next++], imageBytesOf));
      }
      if (!pending.length) break;
      const { title, art, error } = await pending.shift();
      progress.setCurrent(title);
      if (error !== undefined) {
        summary.failed++;
        progress.fail(title, error);
      } else if (art.indexEntry === undefined) {
        summary.skipped++;
        progress.skip();
      } else {
        for (const file of art.files) {
          yield file;
          summary.files.push(file.name);
        }
        index.push(art.indexEntry);
        summary.images += art.images;
        summary.imagesSkipped += art.imagesSkipped;
        summary.exported++;
        progress.bump('done');
      }
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally {
    // 磁盘写入失败也要等已发起的读取释放 DSH 租约，再解锁下一轮任务。
    await Promise.allSettled(pending);
  }
  if (next < ids.length) {
    summary.skipped += ids.length - next;
    progress.skip(ids.length - next);
  }
  if (!index.length) return;
  for (const [name, value] of [
    ['chat_session_index.json', buildChatSessionIndex(index)],
    ['user.json', buildUser()],
    ['manifest.json', buildManifest()],
  ]) {
    yield { name, data: JSON.stringify(value) };
    summary.files.push(name);
  }
}

export async function runExport({ sessionIds, outPath, services }) {
  const { lock, progress } = services;
  const ids = [...new Set(sessionIds)];
  const summary = { exported: 0, failed: 0, skipped: 0, bytes: 0, images: 0, imagesSkipped: 0, files: [] };
  lock.acquire();
  let outcome = 'failed';
  try {
    progress.start('export', ids.length);
    await mkdir(dirname(outPath), { recursive: true });
    summary.bytes = await writeZipStream(exportFiles(ids, services, summary), outPath);
    outcome = progress.cancelled ? 'cancelled' : 'completed';
    return { ...summary, outcome, cancelled: progress.cancelled };
  } finally {
    progress.finish(outcome);
    lock.release();
  }
}
