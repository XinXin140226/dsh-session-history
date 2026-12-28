// 导入执行器。不认识 DSH 的服务实现，只接收注入进来的能力。
import { openZip } from '../zip/reader.mjs';
import { parseSession, isEmptySession } from '../deepseek/parse.mjs';
import { mapSession, assertInvariants } from '../map/events.mjs';
import { LEGACY_MODEL, LEGACY_PROVIDER, validModelSource } from '../host/model-source.mjs';
import { importImages } from '../deepseek/images.mjs';
import { randomUUID } from 'node:crypto';

import { exchangeDataPaths, exchangeToDeepSeek } from './catalog.mjs';
export { exchangeToDeepSeek, readCatalog } from './catalog.mjs';

async function readSource(zip, originId, exchangePaths) {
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
  return { raw, kind: isExchange ? 'exchange' : 'deepseek' };
}

function meaningfulTurn(turn) {
  return turn.userText.trim() !== '' || turn.userFiles.length > 0 || turn.steps.some(step =>
    step.blocks.length > 0 || step.files.length > 0 || step.toolStages?.some(stage => stage.toolCalls.length > 0));
}

async function persistSession(persistence, header, events, batchSize) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('写入批次大小不正确');
  const handle = await persistence.create(header);
  try {
    for (let i = 0; i < events.length; i += batchSize) {
      await handle.append(events.length <= batchSize ? events : events.slice(i, i + batchSize));
    }
    await handle.flush();
  } finally {
    await handle.close();
  }
}

// 只有已经存在有效映射时才需要检查 DSH 中的删除情况。旧版缺少系统头的会话允许重导。
async function existingSessions({ idmap, persistence, progress }, selectedIds) {
  const mapped = new Set();
  for (const id of selectedIds) {
    const row = idmap.recordOf(id);
    if (row?.systemHead === true && row.sessionId) mapped.add(row.sessionId);
  }
  if (!mapped.size || progress.cancelled) return;
  // 少量重试不要扫描整个会话库。只有明确返回 undefined 才表示已删除。
  if (mapped.size <= 16 && typeof persistence.stat === 'function') {
    for (const id of mapped) {
      if (progress.cancelled) break;
      try {
        if (await persistence.stat(id) === undefined) mapped.delete(id);
      } catch (error) {
        progress.warn?.(`无法确认会话 ${id} 是否存在，按已导入跳过：${error.message}`);
      }
    }
    return mapped;
  }
  if (typeof persistence.list !== 'function') return;
  try {
    const rows = await persistence.list();
    const live = new Set();
    for (const row of rows) {
      const id = row?.header?.id;
      if (mapped.has(id)) live.add(id);
    }
    return live;
  } catch (error) {
    progress.warn?.('无法读取会话清单，按已有导入记录跳过：' + error.message);
  }
}

export async function runImport({ zipPath, selectedIds, services }) {
  const {
    persistence, idmap, lock, progress, params, resolveCwd, presetId,
    timeStrategy = 'original', includeToolLine = true, toolSummary = 'line', provenance = true,
    attachments, withImages = false, withToolCalls = true, resolveModelSource,
  } = services;
  const summary = { imported: 0, skipped: 0, failed: 0, events: 0, images: 0, imageFailures: 0, savedBytes: 0, toolCalls: 0, toolFailures: 0 };
  let zip;
  let outcome = 'failed';
  lock.acquire();
  try {
    // 在第一次 await 之前标记运行中，紧接着来的取消请求不会被 start 重置。
    progress.start('import', selectedIds.length);
    zip = await openZip(zipPath);
    const liveSessionIds = await existingSessions(services, selectedIds);
    let modelSource;
    try { modelSource = validModelSource(await resolveModelSource?.()); }
    catch (error) { progress.warn?.('读取默认模型失败，本次按旧版来源标记：' + String(error?.message ?? error)); }
    const modelSourceTag = modelSource ? modelSource.provider + '/' + modelSource.model : LEGACY_PROVIDER + '/' + LEGACY_MODEL;
    // 旧版宿主可能没有干跑接口，仍由 persistence 校验。
    const { materializeAppendBatch } = await import('@deepseek-ai/dsh-session-persistence').catch(() => ({}));
    const paths = await exchangeDataPaths(zip);
    const exchangePaths = paths && new Set(paths);

    for (const [i, originId] of selectedIds.entries()) {
      if (progress.cancelled) {
        const remaining = selectedIds.length - i;
        summary.skipped += remaining;
        progress.skip(remaining);
        break;
      }
      const mapped = idmap.recordOf(originId);
      if (mapped?.systemHead === true && mapped.sessionId !== undefined
        && (!liveSessionIds || liveSessionIds.has(mapped.sessionId))) {
        progress.skip(); summary.skipped += 1; continue;
      }

      let titleForError = originId;
      try {
        const { raw, kind } = await readSource(zip, originId, exchangePaths);
        const parsed = parseSession(raw, { toolSummary, toolCalls: withToolCalls });
        titleForError = parsed.title ?? originId;
        progress.setCurrent(titleForError);
        if (isEmptySession(parsed)) { progress.skip(); summary.skipped += 1; continue; }
        parsed.turns = parsed.turns.filter(meaningfulTurn);
        if (!parsed.turns.length) { progress.skip(); summary.skipped += 1; continue; }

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

        const effectivePreset = services.presetIdFor?.(kind) ?? presetId;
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
          modelSource,
        });
        assertInvariants(header, events);
        summary.toolCalls += stats.toolCalls ?? 0;
        summary.toolFailures += stats.toolFailures ?? 0;
        progress.addTools?.(stats.toolCalls ?? 0, stats.toolFailures ?? 0);
        if (typeof materializeAppendBatch === 'function') materializeAppendBatch(events);

        await persistSession(persistence, header, events, params.batchSize);
        idmap.record(originId, sessionId, { title: titleForError, kind, systemHead: true, modelSource: modelSourceTag });
        liveSessionIds?.add(sessionId);
        summary.imported += 1;
        summary.events += events.length;
        progress.bump('done');

        // 会话已落盘。即使第三方工作区服务抛错，也不要在重试时重复创建。
        try {
          const attached = await services.attachWorkspace?.(sessionId, cwd);
          if (attached !== undefined && !attached.ok) throw new Error(attached.reason);
        } catch (error) {
          progress.warn?.(`${titleForError}：已导入，但没登记进工作区（${error.message}）`);
          summary.workspaceWarnings = (summary.workspaceWarnings ?? 0) + 1;
        }
      } catch (e) {
        summary.failed += 1;
        progress.fail(titleForError, String(e?.message ?? e));
      }

      await new Promise(r => setImmediate(r));
    }
    outcome = progress.cancelled ? 'cancelled' : 'completed';
    return { ...summary, outcome };
  } catch (error) {
    progress.fail('导入', String(error?.message ?? error));
    throw error;
  } finally {
    // 0.4 的搜索服务异步消费持久化通知。只在批末催交一次，包括中途取消时已写入的部分。
    if (summary.imported > 0) {
      try { await persistence.drainFlushed?.(); } catch (error) {
        progress.warn?.('会话已保存，搜索索引可能稍后更新：' + String(error?.message ?? error));
      }
    }
    try { await zip?.close(); } catch { /* 已关闭 */ }
    try { await services.originals?.flush?.(); } catch (error) {
      progress.warn?.('原图索引暂未合并：' + error.message);
    }
    progress.finish(outcome);
    lock.release();
  }
}
