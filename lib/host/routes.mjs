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
  reveal: '/api/session-history.reveal',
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
    const m = text.match(/"result"\s*:\s*"OK: ([^"]+)"/);
    if (!res.ok) return { ok: false, reason: `宿主拒绝导出（${res.status}）：${bridgeReason(text)}` };
    if (m === null) return { ok: false, reason: bridgeReason(text) };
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

// 常见文件管理器包名，按优先级逐个试；命中一个就停
const FILE_MANAGER_PKGS = [
  'com.android.documentsui',
  'com.google.android.documentsui',
  'com.android.fileexplorer',
  'com.mi.android.globalFileexplorer',
  'com.huawei.hidisk',
  'com.coloros.filemanager',
  'com.oppo.filemanager',
  'com.oneplus.filemanager',
  'com.sec.android.app.myfiles',
];

// 把桥返回的原始 JSON 翻成人话，别把 {"result":"NOT_FOUND: ..."} 直接甩给用户
export function bridgeReason(raw) {
  const text = String(raw ?? '').trim();
  const m = text.match(/"result"\s*:\s*"([^"]*)"/);
  const inner = (m ? m[1] : text).trim();
  if (/^OK:/i.test(inner)) return '已交给系统';
  if (/NOT_FOUND/i.test(inner)) return '宿主找不到这个文件（导出目录和宿主可读的目录不是同一个）';
  if (/FORBIDDEN/i.test(inner)) return '宿主不允许读取这个路径';
  if (/NO_CONTENT/i.test(inner)) return '宿主没拿到文件内容';
  if (/NO_URL/i.test(inner)) return '宿主只能打开网址，不能打开本地文件';
  if (/NO_NOTIFICATION/i.test(inner)) return '系统通知被关闭了';
  return inner.slice(0, 120) || '宿主没有说明原因';
}

// 解析 /app/apps 的文本输出：段落头 + 包名 + 制表符 + 标签（+ uid=）
export function parseAppsListing(text) {
  const out = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('[') || line.startsWith('显示')) continue;
    const m = line.match(/^([A-Za-z0-9_.]+)\s+(.+)$/);
    if (m === null) continue;
    const label = m[2].replace(/\s+uid=\d+$/, '').trim();
    if (label === '') continue;
    out.push({ pkg: m[1], label });
  }
  return out;
}

// 查应用是子串匹配（q=fil 会命中 Intent Filter Verification Service），必须按标签打分
const LABEL_EXCLUDE = /跨设备|Intent Filter|验证|同步|清理|传输|备份/i;

export function rankFileManagerCandidates(entries) {
  const best = new Map();
  for (const item of Array.isArray(entries) ? entries : []) {
    const pkg = String(item?.pkg ?? '').trim();
    const label = String(item?.label ?? '').trim();
    if (pkg === '' || label === '') continue;
    if (/dsh/i.test(pkg)) continue;
    if (LABEL_EXCLUDE.test(label)) continue;
    let score = 0;
    if (/^(文件管理|文件|files|file manager)$/i.test(label)) score = 100;
    else if (label.includes('文件管理')) score = 90;
    else if (label.includes('文件')) score = 80;
    else if (/files|file manager|文件浏览器|文档/i.test(label)) score = 70;
    if (score === 0) continue;
    // 同分时标签更长的更具体（文件管理 优于 文件）
    const prev = best.get(pkg);
    if (prev === undefined || score > prev.score || (score === prev.score && label.length > prev.label.length)) {
      best.set(pkg, { pkg, label, score });
    }
  }
  // 同分保持接口原顺序（Array.prototype.sort 在 V8 上是稳定的）
  return [...best.values()].sort((a, b) => b.score - a.score);
}

// 桌面端不搜应用：资源管理器/访达是系统自带，直接给兜底命令链
export const DESKTOP_FILE_MANAGERS = { win32: 'explorer', darwin: 'open', linux: 'xdg-open' };

function dirOf(filePath) {
  const text = String(filePath ?? '');
  const i = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
  return i <= 0 ? text : text.slice(0, i);
}

export function desktopRevealCommands(platform, filePath) {
  const dir = dirOf(filePath);
  if (platform === 'win32') {
    return [
      { cmd: 'explorer.exe', args: ['/select,"' + filePath + '"'] },
      { cmd: 'explorer.exe', args: [dir] },
      { cmd: 'cmd.exe', args: ['/c', 'start', '', dir] },
    ];
  }
  if (platform === 'darwin') {
    return [
      { cmd: 'open', args: ['-R', filePath] },
      { cmd: 'open', args: [dir] },
    ];
  }
  return [
    { cmd: 'xdg-open', args: [dir] },
    { cmd: 'gio', args: ['open', dir] },
    { cmd: 'nautilus', args: [dir] },
    { cmd: 'dolphin', args: [dir] },
    { cmd: 'thunar', args: [dir] },
    { cmd: 'nemo', args: [dir] },
    { cmd: 'caja', args: [dir] },
    { cmd: 'pcmanfm', args: [dir] },
  ];
}

// 按应用名搜文件管理器：中文名优先，缓存 5 分钟
const APP_QUERY_KEYWORDS = ['文件管理', '文件', 'file manager', 'files'];
let discoveredCache = { at: 0, list: [] };

async function discoverFileManagers(headers, base) {
  const now = Date.now();
  if (now - discoveredCache.at < 300000 && discoveredCache.list.length > 0) return discoveredCache.list;
  const merged = [];
  for (const q of APP_QUERY_KEYWORDS) {
    try {
      const res = await fetch(base + '/app/apps?' + new URLSearchParams({ q }), {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const text = await res.text();
      let payload = text;
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed?.result === 'string') payload = parsed.result;
      } catch { /* 有的版本直接回纯文本 */ }
      for (const row of parseAppsListing(payload)) merged.push(row);
    } catch { /* 单个关键词失败不影响其它 */ }
  }
  const list = rankFileManagerCandidates(merged);
  if (list.length > 0) discoveredCache = { at: now, list };
  return list;
}

// Android：先按应用名搜，再退内置包名表
async function revealByBridge() {
  if (process.env.DSH_SESSION_HISTORY_NO_BRIDGE === '1') return { ok: false, reason: '测试环境跳过' };
  const headers = await bridgeHeaders();
  if (headers === undefined) return { ok: false, reason: '这台机器没有宿主桥' };
  const base = process.env.DSHA_BRIDGE_URL ?? 'http://127.0.0.1:3091';
  const seen = new Set();
  const candidates = [];
  for (const row of await discoverFileManagers(headers, base)) {
    if (seen.has(row.pkg)) continue;
    seen.add(row.pkg);
    candidates.push({ pkg: row.pkg, label: row.label });
  }
  for (const pkg of FILE_MANAGER_PKGS) {
    if (seen.has(pkg)) continue;
    seen.add(pkg);
    candidates.push({ pkg, label: '' });
  }
  for (const candidate of candidates) {
    try {
      const res = await fetch(base + '/app/launch?' + new URLSearchParams({ pkg: candidate.pkg }), {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      const text = await res.text();
      if (/OK:/i.test(text)) {
        return { ok: true, via: 'file-manager', pkg: candidate.pkg, label: candidate.label || undefined };
      }
    } catch { /* 这个包名不可用就试下一个 */ }
  }
  return { ok: false, via: 'file-manager', reason: '没找到能打开的文件管理器，文件在「下载/DSHA/」里，可以用「复制路径」' };
}

// 桌面：交给系统文件管理器
async function revealByDesktop(filePath) {
  const { spawn } = await import('node:child_process');
  let lastError = '';
  for (const spec of desktopRevealCommands(process.platform, filePath)) {
    const started = await new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      try {
        const child = spawn(spec.cmd, spec.args, { detached: true, stdio: 'ignore' });
        // explorer 成功也常返回 1，所以只看能不能启动，不看退出码
        child.on('error', (e) => done({ ok: false, error: e }));
        child.unref();
        setTimeout(() => done({ ok: true }), 400);
      } catch (e) {
        done({ ok: false, error: e });
      }
    });
    if (started.ok) return { ok: true, via: 'desktop', pkg: spec.cmd };
    lastError = String(started.error?.message ?? started.error ?? '');
  }
  return { ok: false, via: 'desktop', reason: '这台机器没找到可用的文件管理器' + (lastError === '' ? '' : '：' + lastError) };
}

// bridge：Android 宿主桥在；desktop：桌面平台能调系统文件管理器；none：都没有
async function revealCapability() {
  if (await hasBridge()) return 'bridge';
  return DESKTOP_FILE_MANAGERS[process.platform] === undefined ? 'none' : 'desktop';
}

async function revealFile(filePath) {
  if (await hasBridge()) return revealByBridge();
  if (DESKTOP_FILE_MANAGERS[process.platform] !== undefined) return revealByDesktop(filePath);
  return { ok: false, reason: '这个平台没有可用的文件管理器' };
}
