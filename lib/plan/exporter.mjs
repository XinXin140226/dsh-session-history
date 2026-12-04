// 导出执行器：从 sessionQuery 读会话，渲染 Markdown，打包 zip，后台跑，支持取消。
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { renderMarkdown } from '../report/render.mjs';
import { titleFromEvents } from '../report/turns.mjs';
import { buildZip } from '../zip/writer.mjs';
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

async function readSessionEvents(services, sessionId) {
  const { sessionQuery, persistence } = services;
  if (sessionQuery?.readSession) {
    const got = await sessionQuery.readSession(sessionId);
    const events = got?.events ?? got?.result?.events;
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

  try {
    const used = new Set();
    const files = [];

    for (const sessionId of sessionIds) {
      if (progress.cancelled) {
        summary.skipped += 1;
        progress.skip();
        break;
      }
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
        files.push(...art.files);
        summary.images += art.images;
        summary.imagesSkipped += art.imagesSkipped;
        summary.exported += 1;
        progress.bump('done');
      } catch (e) {
        summary.failed += 1;
        progress.fail(title, String(e?.message ?? e));
      }
      await new Promise(r => setImmediate(r));
    }

    // 取消也落一份清单，只包含实际完成的会话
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

    const zipBuf = buildZip(files);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, zipBuf);
    summary.bytes = zipBuf.length;
    summary.files = files.map(f => f.name);
  } finally {
    progress.finish(progress.cancelled ? 'cancelled' : 'completed');
    lock.release();
  }

  return { ...summary, outcome: progress.cancelled ? 'cancelled' : 'completed' };
}