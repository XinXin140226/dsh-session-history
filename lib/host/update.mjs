// 插件更新：唯一联网的功能。
// 版本检查先直连 GitHub API，取不到再走代理读 releases.atom。
// 下载按 gh-proxy.com、ghfast.top、官方地址的顺序尝试。
import { mkdir, writeFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const REPO = 'XinXin140226/dsh-session-history';
const PROXIES = ['https://gh-proxy.com/', 'https://ghfast.top/'];

export function assetName(version) {
  return `dsh-session-history-${version}.tgz`;
}

/** 把版本号规整成 x.y.z 或 x.y.z.w，便于比较。 */
export function normalizeVersion(text) {
  const m = String(text ?? '').match(/(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/);
  if (m === null) return undefined;
  return m[4] === undefined ? `${m[1]}.${m[2]}.${m[3]}` : `${m[1]}.${m[2]}.${m[3]}.${m[4]}`;
}

/** 版本比较，返回 1 / 0 / -1。 */
export function compareVersion(a, b) {
  const pa = normalizeVersion(a)?.split('.').map(Number);
  const pb = normalizeVersion(b)?.split('.').map(Number);
  if (pa === undefined || pb === undefined) return 0;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** 从 SHA256SUMS.txt 文本里取出指定文件的摘要。 */
export function parseSha256Sums(text, name) {
  const lines = String(text ?? '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2].trim() === name) return m[1].toLowerCase();
  }
  return undefined;
}

/** 发布页的 SHA256SUMS.txt，作为拿不到 API 摘要时的第二来源。 */
export async function fetchExpectedSha256(version, timeoutMs = 12000) {
  const name = assetName(version);
  const urls = [
    `https://github.com/${REPO}/releases/download/v${version}/SHA256SUMS.txt`,
    ...PROXIES.map(p => `${p}https://github.com/${REPO}/releases/download/v${version}/SHA256SUMS.txt`),
  ];
  for (const url of urls) {
    try {
      const text = await getText(url, timeoutMs);
      const got = parseSha256Sums(text, name);
      if (got !== undefined) return got;
    } catch { /* 换下一个来源 */ }
  }
  return undefined;
}

async function getText(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'dsh-session-history' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** 查最新版本：直连 API，失败再用代理读 atom。 */
export async function checkLatest({ timeoutMs = 12000 } = {}) {
  const attempts = [];
  attempts.push({ via: 'github-api', url: `https://api.github.com/repos/${REPO}/releases/latest`, parse: (t) => {
    const j = JSON.parse(t);
    const version = normalizeVersion(j.tag_name);
    const asset = Array.isArray(j.assets) ? j.assets.find(a => a && a.name === assetName(version ?? '')) : undefined;
    const digest = typeof asset?.digest === 'string' ? asset.digest.match(/^sha256:([0-9a-f]{64})$/i) : null;
    return { tag: j.tag_name, version, sha256: digest ? digest[1].toLowerCase() : undefined };
  } });
  for (const proxy of PROXIES) {
    attempts.push({ via: proxy, url: `${proxy}https://github.com/${REPO}/releases.atom`, parse: (t) => {
      const m = t.match(/releases\/tag\/([^"<\s]+)/);
      if (m === null) throw new Error('原子源里没有版本号');
      return { tag: decodeURIComponent(m[1]), version: normalizeVersion(m[1]) };
    } });
  }
  attempts.push({ via: 'github-atom', url: `https://github.com/${REPO}/releases.atom`, parse: (t) => {
    const m = t.match(/releases\/tag\/([^"<\s]+)/);
    if (m === null) throw new Error('原子源里没有版本号');
    return { tag: decodeURIComponent(m[1]), version: normalizeVersion(m[1]) };
  } });

  const errors = [];
  for (const a of attempts) {
    try {
      const text = await getText(a.url, timeoutMs);
      const parsed = a.parse(text);
      if (parsed.version === undefined) throw new Error('版本号解析失败');
      let sha = parsed.sha256;
      if (sha === undefined) sha = await fetchExpectedSha256(parsed.version);
      return { ok: true, version: parsed.version, tag: parsed.tag, via: a.via, sha256: sha };
    } catch (e) {
      errors.push(`${a.via}: ${String(e?.message ?? e)}`);
    }
  }
  return { ok: false, error: '所有线路都没取到版本信息', errors };
}

/** 按代理顺序把 asset 下到本地，返回落盘路径。onProgress 报告下载字节，onPhase 在开始校验时触发。 */
export async function downloadAsset({ version, dataDir, timeoutMs = 120000, expectedSha256, onProgress = () => {}, onPhase = () => {}, fetchImpl } = {}) {
  const name = assetName(version);
  const dir = join(dataDir, 'updates');
  await mkdir(dir, { recursive: true });
  const target = join(dir, name);
  const path = `/releases/download/v${version}/${name}`;
  const candidates = [
    ...PROXIES.map(p => ({ via: p, url: `${p}https://github.com/${REPO}${path}` })),
    { via: 'github', url: `https://github.com/${REPO}${path}` },
  ];
  // 先拿到可信摘要：API 的 digest 优先，其次发布页的 SHA256SUMS.txt
  const expected = typeof expectedSha256 === 'string' && expectedSha256 !== ''
    ? expectedSha256.toLowerCase()
    : await fetchExpectedSha256(version, Math.min(timeoutMs, 12000));

  const fetcher = fetchImpl ?? fetch;
  const errors = [];
  for (const c of candidates) {
    try {
      onProgress({ loaded: 0, total: null, percent: null });
      const res = await fetcher(c.url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'dsh-session-history' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const header = res.headers?.get?.('content-length');
      const headerNumber = header === null || header === undefined ? NaN : Number(header);
      const total = Number.isFinite(headerNumber) && headerNumber > 0 ? headerNumber : null;
      let loaded = 0;
      let lastEmit = 0;
      const emitProgress = (force) => {
        const now = Date.now();
        if (!force && now - lastEmit < 80) return;
        lastEmit = now;
        onProgress({ loaded, total, percent: total === null ? null : Math.min(100, Math.round((loaded / total) * 100)) });
      };
      let buf;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          chunks.push(chunk);
          loaded += chunk.length;
          emitProgress(false);
        }
        buf = Buffer.concat(chunks);
      } else {
        buf = Buffer.from(await res.arrayBuffer());
        loaded = buf.length;
      }
      emitProgress(true);
      if (buf.length < 1024) throw new Error('文件太小，可能不是包');
      onPhase('verify');
      const got = sha256Hex(buf);
      if (expected !== undefined && got !== expected) {
        throw new Error(`摘要不一致，下载内容可能被替换（期望 ${expected.slice(0, 12)}…，实际 ${got.slice(0, 12)}…）`);
      }
      await writeFile(target, buf);
      return { ok: true, path: target, bytes: buf.length, via: c.via, sha256: got, verified: expected !== undefined };
    } catch (e) {
      errors.push(`${c.via}: ${String(e?.message ?? e)}`);
    }
  }
  return { ok: false, error: '下载失败', errors };
}

/** 用 dsh 自己的安装命令把包装进 profile。 */
export async function installPackage({ tgzPath, profile, timeoutMs = 180000, mode } = {}) {
  let cli = mode;
  if (cli === undefined) cli = (await detectPluginCli()).mode ?? 'add';
  const verb = cli === 'install' ? 'install' : 'add';
  const args = ['plugin'];
  if (typeof profile === 'string' && profile !== '') args.push('--profile', profile);
  args.push(verb, tgzPath);
  try {
    const { stdout, stderr } = await run('dsh', args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, command: `dsh ${args.join(' ')}`, output: `${stdout}${stderr}`.trim().slice(-2000) };
  } catch (e) {
    const code = e?.code ?? '';
    const error = code === 'ENOENT'
      ? '这台机器找不到 dsh 命令，请在插件市场里更新'
      : String(e?.message ?? e);
    return {
      ok: false,
      command: `dsh ${args.join(' ')}`,
      error,
      output: `${e?.stdout ?? ''}${e?.stderr ?? ''}`.trim().slice(-2000),
    };
  }
}

/** 判断当前安装是不是本地开发链接，链接的更新会被覆盖安装。 */
// 更新安装依赖 dsh CLI 的 plugin 子命令。0.3.0 起插件管理器仍在，但命令名可能变；
// 这里探测当前 CLI 支持哪些写法，供 updateApply 选用并给出可读错误。
let pluginCliCache;
export async function detectPluginCli({ env = process.env, execFileImpl } = {}) {
  if (pluginCliCache !== undefined) return pluginCliCache;
  const run = execFileImpl ?? (await import('node:child_process')).execFile;
  const tryHelp = (args) => new Promise((resolve) => {
    try {
      run('dsh', args, { env, timeout: 15000 }, (err, stdout, stderr) => {
        if (err) { resolve({ ok: false, code: err.code }); return; }
        resolve({ ok: true, text: String(stdout) + String(stderr) });
      });
    } catch { resolve({ ok: false }); }
  });
  const help = await tryHelp(['plugin', '--help']);
  if (!help.ok) { pluginCliCache = { ok: false, mode: 'none' }; return pluginCliCache; }
  const addOk = /\badd\b/.test(help.text) && /--profile/.test(help.text);
  const installOk = /\binstall\b/.test(help.text) && /--profile/.test(help.text);
  pluginCliCache = addOk ? { ok: true, mode: 'add' } : installOk ? { ok: true, mode: 'install' } : { ok: true, mode: 'unknown' };
  return pluginCliCache;
}

// 测试用：清掉 CLI 探测缓存
export function resetPluginCliCache() { pluginCliCache = undefined; }

export async function inspectInstall(profileDir) {
  const link = join(profileDir, 'node_modules', 'dsh-session-history');
  try {
    const st = await lstat(link);
    if (st.isSymbolicLink()) return { linked: true, path: link };
  } catch { /* 没装 */ }
  return { linked: false, path: link };
}