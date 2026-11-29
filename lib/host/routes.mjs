// Host 路由：清单扫描、导入、进度、取消、会话列表、导出与下载。
// 客户端同源 fetch 调用，路径与官方导出路由一个风格。
import { readdir, stat, unlink } from 'node:fs/promises';
import { join, basename, resolve, relative, isAbsolute } from 'node:path';
import { mkdir, readFile, open, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileBase, exportFileName } from '../report/markdown.mjs';
import { homedir } from 'node:os';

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
  markdown: '/api/session-history.markdown',
  cache: '/api/session-history.cache',
  cacheClear: '/api/session-history.cache.clear',
  inspectZip: '/api/session-history.inspect',
  original: '/api/session-history.original',
  originalsInfo: '/api/session-history.originals',
  originalsClear: '/api/session-history.originals.clear',
  upload: '/api/session-history.upload',
  share: '/api/session-history.share',
  update: '/api/session-history.update',
  updateApply: '/api/session-history.update.apply',
  settings: '/api/session-history.settings',
  settingsSave: '/api/session-history.settings.save',
};

// 常见位置扫 deepseek_data 导出包
const SCAN_DIRS = [
  '/storage/emulated/0/Download',
  '/storage/emulated/0/Download/Browser',
  '/storage/emulated/0/Download/DSHA',
  join(homedir(), 'Downloads'),
  join(homedir(), '下载'),
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}


// 中文文件名不能直接放进响应头，按 RFC 5987 编码，同时给一个 ASCII 回退名
function disposition(name) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function fail(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

async function readJsonBody(request) {
  const text = await request.text();
  if (text === '') return {};
  return JSON.parse(text);
}

// 绝对路径判定：POSIX 的 / 和 Windows 的 C:\\ 都要认（插件要跨平台）
export function isAbsoluteAny(p) {
  return typeof p === 'string' && (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\'));
}

// 接受绝对路径，也接受上传目录里的文件名。找不到就报能看懂的原因。
function assertZipPath(p, uploadDir) {
  if (typeof p !== 'string' || p.trim() === '') throw new Error('没有选文件');
  const raw = p.trim();
  const candidates = isAbsoluteAny(raw)
    ? [raw]
    : [resolve(raw), join(uploadDir ?? '.', raw)];
  for (const candidate of candidates) {
    if (!candidate.toLowerCase().endsWith('.zip')) continue;
    if (existsSync(candidate)) return candidate;
  }
  if (!raw.toLowerCase().endsWith('.zip')) throw new Error('选的文件不是 zip');
  throw new Error(`找不到这个文件：${raw}`);
}

// 同名文件不覆盖：加 (2)、(3) 后缀
function uniquePath(target) {
  if (!existsSync(target)) return target;
  const dot = target.lastIndexOf('.');
  const stem = dot > 0 ? target.slice(0, dot) : target;
  const ext = dot > 0 ? target.slice(dot) : '';
  for (let n = 2; n < 1000; n += 1) {
    const next = stem + ' (' + n + ')' + ext;
    if (!existsSync(next)) return next;
  }
  return stem + '-' + Date.now() + ext;
}

// 导入目标工作区：必须是已存在的绝对目录，返回 realpath 归一后的路径
async function resolveWorkspacePath(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const p = raw.trim();
  if (!isAbsoluteAny(p)) throw new Error('工作区必须是绝对路径：' + p);
  // 目录不存在就建出来：面板里手填路径时不该先让用户去命令行 mkdir
  const st0 = await stat(p).catch(() => undefined);
  if (st0 === undefined) {
    await mkdir(p, { recursive: true }).catch(() => {});
    const st1 = await stat(p).catch(() => undefined);
    if (st1 === undefined || !st1.isDirectory()) throw new Error('工作区目录建不出来：' + p);
  } else if (!st0.isDirectory()) {
    throw new Error('这个路径不是目录：' + p);
  }
  try { return await realpath(p); } catch { return p; }
}

// 分享目标只认导出目录里的文件，防目录穿越
async function locateExport(exportsDir, body) {
  const raw = typeof body.path === 'string' && body.path !== ''
    ? body.path
    : (typeof body.name === 'string' ? join(exportsDir, body.name) : '');
  if (raw === '') return undefined;
  const abs = resolve(raw);
  const root = resolve(exportsDir);
  // 用 relative 判越界，顺带兼容 Windows 的反斜杠
  const rel = relative(root, abs);
  if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) return undefined;
  const st = await stat(abs).catch(() => undefined);
  if (st === undefined || !st.isFile()) return undefined;
  return abs;
}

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
      // 前端据此决定要不要显示「分享文件」：桌面端没有宿主桥
      capabilities: { share: await hasBridge(), shareText: await hasBridge() },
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
    const bridge = await hasBridge();
    return json({ ok: true, rows: out, capabilities: { share: bridge, shareText: bridge } });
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
      failed: result.failed,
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

  // 分享：把导出文件交给系统分享面板。宿主没有桥时回退为浏览器下载
  reg(ROUTES.share, ['POST'], async (request) => {
    const body = await readJsonBody(request);
    const file = await locateExport(exportsDir, body);
    if (file === undefined) return fail('找不到这个导出文件');
    // 用户明确要发文字：这条通道在没有文件分享能力的 App 上也能用
    if (body.text === true) {
      // 不给"手机 下载目录"这种写死的说法：桌面端导出目录是用户主目录下的 Documents
      const text = '聊天记录导出：' + basename(file) + '（文件保存在本机导出目录）';
      const sent = await shareTextViaBridge(text);
      return json({ ok: true, shared: sent.ok, mode: 'text', reason: sent.reason ?? undefined, fallback: !sent.ok });
    }
    const shared = await shareViaBridge(file);
    return json({
      ok: true,
      shared: shared.ok,
      mode: shared.ok ? 'file' : undefined,
      reason: shared.reason ?? undefined,
      // 文件分享被拒时，界面可以退一步只发文字位置
      textFallback: !shared.ok,
      fallback: !shared.ok,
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

  // 单个会话直接拿 Markdown
  reg(ROUTES.markdown, ['GET'], async (request) => {
    const url = new URL(request.url);
    const sessionId = url.searchParams.get('sessionId') ?? '';
    if (sessionId === '') return fail('缺少 sessionId');
    const text = await service.markdownOf(sessionId);
    const firstLine = text.split('\n', 1)[0] ?? '';
    const name = `${fileBase(firstLine.replace(/^#\s*/, ''), sessionId.slice(-12))}.md`;
    return new Response(text, {
      headers: {
        'content-type': 'text/markdown; charset=utf-8',
        'content-disposition': disposition(name),
        'cache-control': 'no-store',
      },
    });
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

// 调宿主桥的 /app/export 把容器里的产物落进手机「下载」目录。
// 桥只认容器路径，落盘后返回 content uri；桌面没有桥就回退成网页下载。
async function exportViaBridge(filePath) {
  // 测试环境不要真的往用户手机上落文件
  if (process.env.DSH_SESSION_HISTORY_NO_BRIDGE === '1') return { ok: false, reason: '测试环境跳过' };
  const bridgeUrl = process.env.DSHA_BRIDGE_URL ?? 'http://127.0.0.1:3091';
  const headers = await bridgeHeaders();
  if (headers === undefined) return { ok: false, reason: '这台机器没有宿主桥' };
  const url = `${bridgeUrl}/app/export?${new URLSearchParams({ path: filePath }).toString()}`;
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
    const text = await res.text();
    if (!res.ok) return { ok: false, reason: `宿主拒绝导出（${res.status}）` };
    const m = text.match(/"result"\s*:\s*"OK: ([^"]+)"/);
    if (m === null) return { ok: false, reason: text.slice(0, 120) };
    return { ok: true, target: m[1], fileName: basename(filePath) };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
}

// 宿主桥凭据：路径跟着 DSH_HOME 走，桌面/Windows 上通常没有这个文件
function bridgeHeadersPath() {
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  return join(dshHome, '.bridge_headers');
}

async function hasBridge() {
  if (process.env.DSH_SESSION_HISTORY_NO_BRIDGE === '1') return false;
  return (await bridgeHeaders()) !== undefined;
}

async function bridgeHeaders() {
  try {
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(bridgeHeadersPath(), 'utf8');
    const headers = {};
    for (const line of raw.split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return headers;
  } catch {
    return undefined;
  }
}

// 调宿主桥的 /app/share 把文件交给系统分享面板。桌面或桥不可用时返回 ok:false。
// 只带文字的系统分享。App 不接受文件路径时的退路。
async function shareTextViaBridge(text) {
  // 测试/CI 里必须彻底静默：不能真的弹用户手机上的分享面板
  if (process.env.DSH_SESSION_HISTORY_NO_BRIDGE === '1') return { ok: false, reason: '测试环境跳过' };
  const bridgeUrl = process.env.DSHA_BRIDGE_URL ?? 'http://127.0.0.1:3091';
  const headers = await bridgeHeaders();
  if (headers === undefined) return { ok: false, reason: '这台机器没有宿主桥' };
  const url = bridgeUrl + '/app/share?' + new URLSearchParams({ text });
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    const body = await res.text();
    if (!res.ok) return { ok: false, reason: '宿主拒绝分享（' + res.status + '）' };
    if (/OK:/i.test(body)) return { ok: true };
    return { ok: false, reason: body.slice(0, 160) };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
}

async function shareViaBridge(filePath) {
  if (process.env.DSH_SESSION_HISTORY_NO_BRIDGE === '1') return { ok: false, reason: '测试环境跳过' };
  const bridgeUrl = process.env.DSHA_BRIDGE_URL ?? 'http://127.0.0.1:3091';
  const headers = await bridgeHeaders();
  if (headers === undefined) return { ok: false, reason: '这台机器没有宿主桥' };
  const url = `${bridgeUrl}/app/share?${new URLSearchParams({ path: filePath }).toString()}`;
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    if (!res.ok) return { ok: false, reason: '宿主拒绝分享（' + res.status + '）' };
    if (/OK:/i.test(text)) return { ok: true };
    // 把桥的原话交出去：这台 App 不接受文件路径时，界面要能说清原因
    return { ok: false, reason: text.slice(0, 200) };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
}
