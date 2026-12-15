// 导出执行器：从 sessionQuery 读会话，渲染 Markdown，打包 zip，后台跑，支持取消。
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { renderMarkdown } from '../report/render.mjs';
import { titleFromEvents } from '../report/turns.mjs';
import { writeZipToFile } from '../zip/writer.mjs';
import { safeFileName } from '../report/names.mjs';
import { toExchangeSession } from '../report/exchange.mjs';
import { buildDeepSeekSession, buildManifest, buildUser, isoOf } from '../report/deepseek-export.mjs';

// 原图仓库里有字节才写进包，拿不到就只计数
function imageBytesProvider(services) {
  const originalOf = services.originalOf;
  if (typeof originalOf !== 'function') return undefined;
  return async (block) => {
    const raw = String(block?.attachment?.attachmentId ?? block?.attachment?.id ?? '');
    const id = raw.replace(/^sha256:/, '');
    if (id === '') return undefined;
    try {
      const got = await originalOf(id);
      if (got === undefined || got?.bytes === undefined) return undefined;
      return { bytes: got.bytes, width: got.width, height: got.height };
    } catch {
      return undefined;
    }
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

/** 单个会话的全部产物：Markdown、交换格式、deepseek_data 官方结构（含图片条目）。 */
export async function sessionArtifacts({ sessionId, title, createdAt, events, imported, imageBytesOf, name }) {
  const files = [];
  const fileName = name ?? safeFileName(title, sessionId, new Set());
  const md = renderMarkdown({ id: sessionId, title, createdAt, events, imported });
  files.push({ name: `sessions/${fileName}`, data: Buffer.from(md, 'utf8') });

  // 交换格式：老版本导入端优先读它
  const exchange = toExchangeSession({ id: sessionId, title, createdAt, events, imported });
  files.push({ name: `data/${fileName.replace(/\.md$/, '')}.json`, data: Buffer.from(JSON.stringify(exchange), 'utf8') });

  // 官方结构：别的按 deepseek_data 写的工具也能读
  const built = await buildDeepSeekSession({ id: sessionId, title, createdAt, events, imageBytesOf });
  if (built.session !== undefined) {
    files.push({ name: `chat_sessions/${sessionId}.json`, data: Buffer.from(JSON.stringify(built.session), 'utf8') });
    for (const f of built.files) files.push(f);
  }
  return { files, images: built.images, imagesSkipped: built.imagesSkipped };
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
    const used = new Set();
    const files = [];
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

          const name = safeFileName(title, sessionId, used);
          const art = await sessionArtifacts({
            sessionId, title, createdAt: events[0]?.time, events,
            imported: Boolean(isImported?.(sessionId)), imageBytesOf: bytesProvider, name,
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
      if (res.ok) {
        files.push(...res.art.files);
        summary.images += res.art.images;
        summary.imagesSkipped += res.art.imagesSkipped;
        summary.exported += 1;
        progress.bump('done');
      } else {
        summary.failed += 1;
        progress.fail(res.title, res.error);
      }
    }

    // 一个都没导出来就不落盘（路由据此返回 400）；导出了就落完整包，取消也一样
    if (files.length === 0) return { ...summary, cancelled: progress.cancelled };
    const manifest = buildManifest({
      exportedAt: new Date().toISOString(),
      sessions: files.filter(f => f.name.startsWith('sessions/')).map(f => f.name),
      data: files.filter(f => f.name.startsWith('data/')).map(f => f.name),
      chatSessions: files.filter(f => f.name.startsWith('chat_sessions/')).map(f => f.name),
      failed: summary.failed,
      images: summary.images,
      imagesSkipped: summary.imagesSkipped,
    });
    files.push({ name: 'user.json', data: Buffer.from(JSON.stringify(buildUser()), 'utf8') });
    files.push({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf8') });

    await mkdir(dirname(outPath), { recursive: true });
    summary.bytes = writeZipToFile(files, outPath);
    summary.files = files.map(f => f.name);
  } finally {
    progress.finish(progress.cancelled ? 'cancelled' : 'completed');
    lock.release();
  }

  return { ...summary, outcome: progress.cancelled ? 'cancelled' : 'completed' };
}