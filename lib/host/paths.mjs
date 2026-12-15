// 路径与上传校验：绝对路径判定、zip 校验、重名避让、工作区解析、导出定位。
import { stat, mkdir, realpath } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

// 扫描位置按平台给：安卓看 /storage/emulated/0/Download 及子目录；
// 桌面系统看用户下载目录，Windows 的下载目录走 USERPROFILE。
function buildScanDirs() {
  const dirs = [];
  const home = homedir();
  if (process.platform === 'android' || existsSync('/storage/emulated/0/Download')) {
    dirs.push('/storage/emulated/0/Download', '/storage/emulated/0/Download/Browser', '/storage/emulated/0/Download/DSHA', '/sdcard/Download');
  }
  dirs.push(join(home, 'Downloads'), join(home, '下载'));
  const seen = new Set();
  return dirs.filter(d => {
    const key = d.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return existsSync(d);
  });
}

// 每次调用现算，测试可以改 HOME 观察平台差异
export function scanDirs() { return buildScanDirs(); }
export const SCAN_DIRS = buildScanDirs();

export function isAbsoluteAny(p) {
  return typeof p === 'string' && (isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\'));
}

// 接受绝对路径，也接受上传目录里的文件名。找不到就报能看懂的原因。
export function assertZipPath(p, uploadDir) {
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
export function uniquePath(target) {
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
export async function resolveWorkspacePath(raw) {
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
export async function locateExport(exportsDir, body) {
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


