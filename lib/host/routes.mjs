// Host 路由：清单扫描、导入、进度、取消、会话列表、导出与下载。
// 客户端同源 fetch 调用，路径与官方导出路由一个风格。
import { readdir, stat, unlink } from 'node:fs/promises';
import { join, basename, resolve, relative, isAbsolute } from 'node:path';
import { mkdir, readFile, open, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { exportFileName } from '../report/names.mjs';
import { homedir } from 'node:os';

import { json, disposition, fail, readJsonBody } from './http.mjs';
import { isAbsoluteAny, assertZipPath, uniquePath, resolveWorkspacePath, locateExport, SCAN_DIRS } from './paths.mjs';
import { exportViaBridge, bridgeHeadersPath, hasBridge, bridgeHeaders, bridgeReason, parseAppsListing, rankFileManagerCandidates, dirOf, desktopRevealCommands, discoverFileManagers, revealByBridge, revealByDesktop, revealCapability, revealFile, FILE_MANAGER_PKGS, LABEL_EXCLUDE, DESKTOP_FILE_MANAGERS, APP_QUERY_KEYWORDS } from './bridge.mjs';

export const ROUTES = {
  scan: '/api/session-history.scan',
  catalog: '/api/session-history.catalog',
  import: '/api/session-history.import',
  status: '/api/session-history.status',
  cancel: '/api/session-history.cancel',
  sessions: '/api/session-history.sessions',
  workspaces: '/api/session-history.workspaces',
  export: '/api/session-history.export',
  download: '/api/session-history.download',
  cache: '/api/session-history.cache',
  cacheClear: '/api/session-history.cache.clear',
  inspectZip: '/api/session-history.inspect',
  original: '/api/session-history.original',
  originalsInfo: '/api/session-history.originals',
  originalsClear: '/api/session-history.originals.clear',
  upload: '/api/session-history.upload',
  reveal: '/api/session-history.reveal',
  update: '/api/session-history.update',
  updateApply: '/api/session-history.update.apply',
  settings: '/api/session-history.settings',
  settingsSave: '/api/session-history.settings.save',
};

// 常见位置扫 deepseek_data 导出包
export function registerRoutes(ctx, { config, service, exportsDir, uploadDir, connection }) {
  // 用动态查找，未声明注入也不会抛；没有 Web 层时静默跳过路由
  const conn = connection ?? ctx.get?.('connection');
  if (!conn?.fetch?.register) {
    ctx.logger?.warn?.('session history: 没有 connection.fetch，界面路由不注册');
    return;
  }

  const reg = (path, methods, handler) => conn.fetch.register({
    path,
    methods,
    requestBody: 'buffered',
    fetch: async (request) => {
      try {
        return await handler(request);
      } catch (e) {
        return fail(String(e?.message ?? e));
      }
    },
  });

  // 扫常用位置
  reg(ROUTES.scan, ['GET'], async () => {
    const found = [];
    const seen = new Set();
    for (const dir of SCAN_DIRS) {
      let names = [];
      try { names = await readdir(dir); } catch { continue; }
      for (const name of names) {
        if (!/\.zip$/i.test(name)) continue;
        if (!/deepseek|chat|export|data/i.test(name)) continue;
        const p = join(dir, name);
        if (seen.has(p)) continue;
        seen.add(p);
        try {
          const st = await stat(p);
          if (!st.isFile()) continue;
          found.push({ path: p, name, size: st.size, mtime: st.mtimeMs });
        } catch { /* 跳过读不到的 */ }
      }
    }
    found.sort((a, b) => b.mtime - a.mtime);
    return json({ ok: true, zips: found.slice(0, 20) });
  });

  // 读清单
  reg(ROUTES.catalog, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    const zipPath = assertZipPath(body.zipPath, uploadDir);
    await stat(zipPath); // 不存在会抛
    const rows = await service.catalog(zipPath);
    const modes = await service.defaultModes();
    return json({
      ok: true,
      zipPath,
      rows,
      imported: service.importedCount(),
      modes: modes.rows,
      defaults: { deepseek: modes.deepseek, exchange: modes.exchange },
      // 前端据此决定「打开所在位置」怎么走：Android 用宿主桥拉文件管理器，桌面用系统命令
      capabilities: { reveal: await revealCapability() },
    });
  });

  // 开始导入
  reg(ROUTES.import, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    const zipPath = assertZipPath(body.zipPath, uploadDir);
    const ids = Array.isArray(body.ids) ? body.ids.filter(x => typeof x === 'string') : [];
    if (ids.length === 0) return fail('没有选中任何会话');
    const presetId = typeof body.presetId === 'string' && body.presetId !== '' ? body.presetId : undefined;
    if (presetId !== undefined && !(await service.hasMode(presetId))) return fail('这个模式当前不可用：' + presetId);
    const workspacePath = await resolveWorkspacePath(body.workspacePath);
    const task = service.startImport(zipPath, ids, { withImages: body.withImages === true, presetId, workspacePath });
    // 后台跑，结果挂在任务状态里。跑完把上传的临时包删掉，不然会一直堆着。
    if (uploadDir !== undefined && zipPath.startsWith(uploadDir)) {
      task.promise.finally(() => { unlink(zipPath).catch(() => {}); });
    }
    task.promise.catch(() => {});
    return json({ ok: true, total: ids.length });
  });

  // 进度
  reg(ROUTES.status, ['GET'], async () => json({ ok: true, status: service.status(), imported: service.importedCount() }));

  // 取消
  reg(ROUTES.cancel, ['POST'], async () => {
    service.cancel();
    return json({ ok: true });
  });

  // 设置：读当前生效配置
  reg(ROUTES.settings, ['GET'], async () => json({ ok: true, config: service.config, version: service.version }));

  // 设置：保存（只接受白名单键与合法值）
  reg(ROUTES.settingsSave, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    const patch = body.patch;
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return fail('patch 必须是对象');
    const ALLOWED = {
      provenance: (v) => typeof v === 'boolean',
      images: (v) => typeof v === 'boolean',
      timeStrategy: (v) => v === 'original' || v === 'import-time',
      toolSummary: (v) => ['line', 'queries', 'off'].includes(v),
      tier: (v) => ['auto', 'low', 'mid', 'high'].includes(v),
    };
    const clean = {};
    for (const [k, v] of Object.entries(patch)) {
      const check = ALLOWED[k];
      if (!check) return fail(`不认识的配置项：${k}`);
      if (!check(v)) return fail(`配置项 ${k} 的取值不合法`);
      clean[k] = v;
    }
    if (Object.keys(clean).length === 0) return fail('没有要保存的改动');
    await service.saveConfig(clean);
    return json({ ok: true, saved: clean });
  });

  // 会话列表（导出选择用）
  reg(ROUTES.sessions, ['GET'], async (request) => {
    const url = new URL(request.url);
    const onlyImported = url.searchParams.get('onlyImported') === '1';
    const rows = await service.sessionRows();
    const out = (onlyImported ? rows.filter(r => r.imported) : rows).sort((a, b) => b.updatedAt - a.updatedAt);
    return json({ ok: true, rows: out, capabilities: { reveal: await revealCapability() } });
  });

  // 工作区列表：导入时选目标用
  reg(ROUTES.workspaces, ['GET'], async () => json({ ok: true, workspaces: await service.workspaces() }));

  // 导出
  reg(ROUTES.export, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.filter(x => typeof x === 'string') : [];
    if (ids.length === 0) return fail('没有选中任何会话');
    // 一次导出太多会把整份内容攒在内存里，手机上容易吃紧，先给个上限
    if (ids.length > 300) return fail('一次最多导出 300 个会话，请分批导出');
    await mkdir(exportsDir, { recursive: true });
    // 文件名：单个跟标题走；多个用固定名加数量
    let titles = [];
    try {
      const rows = await service.sessionRows();
      const byId = new Map(rows.map(r => [r.id, r.title]));
      titles = ids.map(id => byId.get(id) || '').filter(t => t !== '');
    } catch { /* 取不到标题就用兜底名 */ }
    const name = exportFileName({ titles, count: ids.length, idFallback: ids[0] });
    const outPath = uniquePath(join(exportsDir, name));
    const task = service.startExport(ids, outPath, { importedIds: [...(service.importedIds?.() ?? [])] });
    const result = await task.promise;
    if (result?.error) return fail(result.error, 500);
    // 一个都没导出来（比如选中的是空会话）就别报成功，前端好显示原因
    if (!result || result.exported === 0) {
      return fail(result?.failed ? '选中的会话里没有可导出的内容' : '没有可导出的内容', 400);
    }
    // 手机上直接交给 App 落进「下载」目录：WebView 的下载会把 URL 末段当文件名，不可靠
    const saved = await exportViaBridge(outPath);
    return json({
      ok: true,
      name: basename(outPath),
      path: outPath,
      bytes: result.bytes,
      exported: result.exported,
      format: 'deepseek_data',
      formatVersion: 3,
      failed: result.failed,
      images: result.images ?? 0,
      imagesSkipped: result.imagesSkipped ?? 0,
      savedTo: saved.ok ? saved.target : undefined,
      saved: saved.ok,
      saveReason: saved.ok ? undefined : saved.reason,
    });
  });

  // 检查更新
  reg(ROUTES.update, ['GET'], async () => json(await service.updateCheck()));

  // 下载并安装更新。装完只提示重启，不自动重启
  reg(ROUTES.updateApply, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    const result = await service.updateApply({ force: body.force === true });
    return json(result);
  });

  // 打开导出文件所在位置：系统的「分享」在部分宿主里拿不到容器文件，改成拉开文件管理器
  reg(ROUTES.reveal, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    const file = await locateExport(exportsDir, body);
    if (file === undefined) {
      return json({ ok: false, reason: '找不到这个导出文件（可能被移动或删除了）' });
    }
    const opened = await revealFile(file);
    return json({
      ok: opened.ok,
      via: opened.via,
      app: opened.label ?? undefined,
      reason: opened.reason,
      path: file,
      name: basename(file),
    });
  });

  // 上传：把浏览器选中的 zip 流式写到临时目录，返回可用的本地路径
  {
    const conn2 = conn;
    conn2.fetch.register({
      path: ROUTES.upload,
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: async (request) => {
        try {
          const name = new URL(request.url).searchParams.get('name') ?? '';
          if (!/^[^/\\]+\.zip$/i.test(name)) return fail('文件名不合法');
          await mkdir(uploadDir, { recursive: true });
          const target = join(uploadDir, `${Date.now()}-${name}`);
          if (request.body === null) return fail('没有收到文件内容');
          const sink = createWriteStream(target);
          try {
            await pipeline(Readable.fromWeb(request.body), sink);
          } catch (e) {
            unlink(target).catch(() => {});
            throw e;
          }
          const st = await stat(target);
          if (st.size === 0) return fail('文件是空的');
          return json({ ok: true, path: target, name, size: st.size });
        } catch (e) {
          return fail(String(e?.message ?? e));
        }
      },
    });
  }

  // 原图：占用统计
  reg(ROUTES.originalsInfo, ['GET'], async () => json({ ok: true, ...(await service.originalInfo()) }));

  // 原图：清空
  reg(ROUTES.originalsClear, ['POST'], async () => json({ ok: true, ...(await service.clearOriginals()) }));

  // 原图：按附件 id 取
  reg(ROUTES.original, ['GET'], async (request) => {
    const id = new URL(request.url).searchParams.get('attachmentId') ?? '';
    if (id === '') return fail('缺少附件 id');
    const got = await service.originalOf(id);
    if (got === undefined) return json({ ok: false, error: '这张图没有留存原图' }, 404);
    return new Response(new Uint8Array(got.bytes), {
      headers: {
        'content-type': got.mediaType ?? 'application/octet-stream',
        'content-disposition': `inline; filename="${encodeURIComponent(got.name ?? 'image')}"`,
        'cache-control': 'no-store',
      },
    });
  });

  // 看包里有什么，用来排查结构不同的导出包
  reg(ROUTES.inspectZip, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    const zipPath = assertZipPath(body.zipPath, uploadDir);
    const { openZip } = await import('../zip/reader.mjs');
    const zip = await openZip(zipPath);
    try {
      const names = [...zip.entries.keys()];
      const groups = new Map();
      for (const n of names) {
        const dir = n.includes('/') ? n.slice(0, n.lastIndexOf('/')) : '(根目录)';
        groups.set(dir, (groups.get(dir) ?? 0) + 1);
      }
      return json({
        ok: true,
        total: names.length,
        top: [...groups.entries()].slice(0, 15).map(([dir, count]) => ({ dir, count })),
        files: names.filter(n => !n.includes('/')).slice(0, 15),
      });
    } finally { await zip.close(); }
  });

  // 缓存占用
  reg(ROUTES.cache, ['GET'], async () => json({ ok: true, ...(await service.cacheInfo()) }));

  // 手动清理缓存
  reg(ROUTES.cacheClear, ['POST'], async () => {
    const removed = await service.clearCache();
    return json({ ok: true, ...removed });
  });

  // 下载
  reg(ROUTES.download, ['GET'], async (request) => {
    const url = new URL(request.url);
    const name = url.searchParams.get('name') ?? '';
    if (name === '' || name.includes('/') || name.includes('\\') || name.includes('..')) return fail('文件名不合法');
    const file = join(exportsDir, name);
    const buf = await readFile(file);
    return new Response(new Uint8Array(buf), {
      headers: {
        'content-type': 'application/zip',
        'content-disposition': disposition(name),
        'content-length': String(buf.length),
        'cache-control': 'no-store',
      },
    });
  });
}


// 测试用：桥与路径工具转出，保持既有 import 路径可用
export { bridgeReason, parseAppsListing, rankFileManagerCandidates, desktopRevealCommands, DESKTOP_FILE_MANAGERS, hasBridge } from './bridge.mjs';
export { isAbsoluteAny } from './paths.mjs';
