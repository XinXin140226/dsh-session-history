// 更新接口的失败分支必须带原因，不能只剩「请求失败（200）」
import { apply, Config } from '../index.js';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex, parseSha256Sums, normalizeVersion, compareVersion, downloadAsset, assetName, checkLatest } from '../lib/host/update.mjs';

// 不访问发布站点，也不让测试触发真实安装。测试非默认 profile 里的本地开发链接。
const home = await mkdtemp(join(tmpdir(), 'history-profile-'));
const profile = { name: 'custom', dir: join(home, 'profiles', 'custom'), home };
await mkdir(join(profile.dir, 'node_modules'), { recursive: true });
await symlink(join(import.meta.dirname, '..'), join(profile.dir, 'node_modules', 'dsh-session-history'), 'junction');
globalThis.fetch = async () => Response.json({
  tag_name: 'v0.0.1', assets: [{ name: 'dsh-session-history-0.0.1.tgz', digest: 'sha256:' + '0'.repeat(64) }],
});
const handlers = new Map();
const conn = { fetch: { register: d => handlers.set(d.path, d) } };
// 旧版映射：启动时应注册 imported 兼容路由，且不影响模型选择列表。
const dataDir = join(home, 'plugin-data', 'dsh-session-history');
mkdirSync(dataDir, { recursive: true });
writeFileSync(join(dataDir, 'idmap.ndjson'), JSON.stringify({
  originId: 'old-origin', sessionId: 'session-old', at: 1, systemHead: true, modelSource: 'imported/deepseek-history',
}) + '\n');
let adapterProviders = [];
const persistence = {
  create() {}, open() {}, stat: async () => ({}),
};
const llm = {
  listProviders: () => [],
  registerAdapter(providers) { adapterProviders = providers; return () => { adapterProviders = []; }; },
};
const fake = {
  get: k => k === 'connection' ? conn : k === 'profileContext' ? profile : k === 'sessionPersistence' ? persistence : k === 'llm' ? llm : undefined,
  provide: (n, v) => { fake[n] = v; },
  effect: f => { f(); return () => {}; },
  logger: { info() {}, warn() {} },
  connection: conn,
  fiber: { entry: {} },
};
await apply(fake, Config({ exportDir: join(home, 'out') }));
const legacyAdapterOk = adapterProviders.length === 1 && adapterProviders[0] === 'imported';
console.log('旧版导入兼容路由:', legacyAdapterOk);

const post = async (p, b) => {
  const res = await handlers.get(p).fetch(new Request('http://x' + p, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b ?? {}),
  }));
  return { status: res.status, data: await res.json() };
};
const get = async (p) => {
  const res = await handlers.get(p).fetch(new Request('http://x' + p));
  return { status: res.status, data: await res.json() };
};

const check = await get('/api/session-history.update');
console.log('检查:', check.status, JSON.stringify(check.data).slice(0, 140));

const applyNoForce = await post('/api/session-history.update.apply', {});
console.log('不带 force:', applyNoForce.status, JSON.stringify(applyNoForce.data).slice(0, 140));

// 摘要工具：SHA256SUMS.txt 解析与哈希计算
const sumHex = sha256Hex(Buffer.from('x'));
const sumLine = sumHex + '  dsh-session-history-9.9.9.tgz';
const sumOk = parseSha256Sums(sumLine, 'dsh-session-history-9.9.9.tgz') === sumHex && parseSha256Sums(sumLine, 'other.tgz') === undefined;
console.log('摘要校验工具:', sumOk);

// 旧的四段版本 0.5.1.1 也要能比较，保证已装旧版的用户能升到 0.5.2
const verOk = normalizeVersion('v0.5.1.1') === '0.5.1.1' && normalizeVersion('v0.5.2') === '0.5.2'
  && compareVersion('0.5.1.1', '0.5.1') === 1 && compareVersion('0.5.1', '0.5.1.1') === -1
  && compareVersion('0.5.1.1', '0.5.1.1') === 0 && compareVersion('0.5.2', '0.5.1.1') === 1;
console.log('版本比较:', verOk);

// 0.6.0 beta：测试版参与比较，但排在对应正式版之前；升级到 beta 的包名保留前缀。
const preOk = normalizeVersion('v0.6.0-beta.1') === '0.6.0-beta.1'
  && assetName('0.6.0-beta.1') === 'dsh-session-history-0.6.0-beta.1.tgz'
  && compareVersion('0.6.0-beta.1', '0.5.7') === 1
  && compareVersion('0.6.0-beta.1', '0.6.0-beta.2') === -1
  && compareVersion('0.6.0-beta.2', '0.6.0-beta.10') === -1
  && compareVersion('0.6.0-beta.1', '0.6.0') === -1
  && compareVersion('0.6.0-rc.1', '0.6.0-beta.9') === 1;
console.log('测试版比较:', preOk);

const releaseOf = (version, prerelease) => ({
  tag_name: 'v' + version, prerelease,
  assets: [{ name: assetName(version), digest: 'sha256:' + '1'.repeat(64) }],
});
let updateUrl = '';
globalThis.fetch = async (url) => {
  updateUrl = String(url);
  if (updateUrl.includes('/releases/latest')) return Response.json(releaseOf('0.5.7', false));
  if (updateUrl.includes('/releases?per_page=')) return Response.json([releaseOf('0.5.7', false), releaseOf('0.6.0-beta.1', true)]);
  throw new Error('unexpected ' + updateUrl);
};
const betaCheck = await checkLatest({ includePrerelease: true, timeoutMs: 1000 });
const stableCheck = await checkLatest({ includePrerelease: false, timeoutMs: 1000 });
const channelOk = betaCheck.ok && betaCheck.version === '0.6.0-beta.1'
  && stableCheck.ok && stableCheck.version === '0.5.7'
  && updateUrl.includes('/releases/latest');
console.log('测试版通道:', channelOk);

// 下载进度与校验阶段：注入假响应，不访问网络
const progressDir = await mkdtemp(join(tmpdir(), 'dsh-update-'));
const payload = Buffer.alloc(2048, 7);
const expected = sha256Hex(payload);
const progress = [];
const phases = [];
const mockFetch = async () => new Response(payload, { status: 200, headers: { 'content-length': String(payload.length) } });
const got = await downloadAsset({
  version: '9.9.9', dataDir: progressDir, expectedSha256: expected, timeoutMs: 5000, fetchImpl: mockFetch,
  onProgress: p => progress.push(p), onPhase: p => phases.push(p),
});
const progressOk = got.ok === true && got.bytes === payload.length
  && progress.some(p => p.percent === 100) && progress.length >= 2 && phases.includes('verify');
console.log('下载进度:', progressOk, 'progress', progress.length, 'phases', JSON.stringify(phases));

const badDownload = await downloadAsset({
  version: '9.9.9', dataDir: progressDir, expectedSha256: '0'.repeat(64), timeoutMs: 5000, fetchImpl: mockFetch,
});
const badOk = badDownload.ok === false && Array.isArray(badDownload.errors) && badDownload.errors.length === 3;
console.log('摘要拒绝:', badOk);
await rm(progressDir, { recursive: true, force: true });

const status = await get('/api/session-history.update.status');
const statusOk = status.status === 200 && status.data.ok === true && status.data.state
  && typeof status.data.state.running === 'boolean' && typeof status.data.state.stage === 'string';
console.log('更新状态接口:', statusOk, JSON.stringify(status.data).slice(0, 140));

// 任何 ok:false 都必须带原因，否则前端只能显示通用错误
const failing = [check.data, applyNoForce.data].filter(d => d.ok === false);
await rm(home, { recursive: true, force: true });
const ok = check.data.ok && check.data.linked && applyNoForce.data.linked && sumOk && verOk && preOk && channelOk && legacyAdapterOk && progressOk && badOk && statusOk && failing.every(d => typeof d.error === 'string' && d.error !== '');
console.log(ok ? 'UPDATE_TEST_OK' : 'UPDATE_TEST_FAIL');
process.exit(ok ? 0 : 1);
