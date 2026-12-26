// 宿主桥与文件管理器：导出落盘、reveal 能力探测、应用名搜索、桌面兜底命令。
import { readdir, stat, unlink } from 'node:fs/promises';
import { join, basename, resolve, relative, isAbsolute } from 'node:path';
import { mkdir, readFile, open, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { exportFileName } from '../report/names.mjs';
import { homedir } from 'node:os';

// 调宿主桥的 /app/export 把容器里的产物落进手机「下载」目录。
// 桥只认容器路径，落盘后返回 content uri；桌面没有桥就回退成网页下载。
export async function exportViaBridge(filePath) {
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

// 宿主桥凭据：优先 DSH_HOME，找不到再试默认 ~/.dsh 与安卓容器固定位置。
// 桌面/Windows 上通常没有这个文件，返回 undefined 表示没有桥。
export function bridgeHeadersPaths() {
  const list = [];
  if (process.env.DSH_HOME) list.push(join(process.env.DSH_HOME, '.bridge_headers'));
  list.push(join(homedir(), '.dsh', '.bridge_headers'));
  list.push('/root/.dsh/.bridge_headers');
  return [...new Set(list)];
}
export function bridgeHeadersPath() {
  return bridgeHeadersPaths()[0];
}

export async function hasBridge() {
  if (process.env.DSH_SESSION_HISTORY_NO_BRIDGE === '1') return false;
  return (await bridgeHeaders()) !== undefined;
}

export async function bridgeHeaders() {
  for (const file of bridgeHeadersPaths()) {
    try {
      const raw = await readFile(file, 'utf8');
      const headers = {};
      for (const line of raw.split('\n')) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
      if (Object.keys(headers).length > 0) return headers;
    } catch { /* 试下一个位置 */ }
  }
  return undefined;
}

// 常见文件管理器包名，按优先级逐个试；命中一个就停
export const FILE_MANAGER_PKGS = [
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
export const LABEL_EXCLUDE = /跨设备|Intent Filter|验证|同步|清理|传输|备份/i;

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

export function dirOf(filePath) {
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
export const APP_QUERY_KEYWORDS = ['文件管理', '文件', 'file manager', 'files'];
let discoveredCache = { at: 0, list: [] };

export async function discoverFileManagers(headers, base) {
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
export async function revealByBridge() {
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
export async function revealByDesktop(filePath) {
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
export async function revealCapability() {
  if (await hasBridge()) return 'bridge';
  return DESKTOP_FILE_MANAGERS[process.platform] === undefined ? 'none' : 'desktop';
}

export async function revealFile(filePath) {
  if (await hasBridge()) return revealByBridge();
  if (DESKTOP_FILE_MANAGERS[process.platform] !== undefined) return revealByDesktop(filePath);
  return { ok: false, reason: '这个平台没有可用的文件管理器' };
}
