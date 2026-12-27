// 更新接口的失败分支必须带原因，不能只剩「请求失败（200）」
import { apply, Config } from '../index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex, parseSha256Sums, normalizeVersion, compareVersion, downloadAsset } from '../lib/host/update.mjs';

const handlers = new Map();
const conn = { fetch: { register: d => handlers.set(d.path, d) } };
const fake = {
  get: k => k === 'connection' ? conn : undefined,
  provide: (n, v) => { fake[n] = v; },
  effect: f => { f(); return () => {}; },
  logger: { info() {}, warn() {} },
  connection: conn,
  fiber: { entry: {} },
};
await apply(fake, Config({ dataDir: '/tmp/update-test-data' }));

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
const ok = sumOk && verOk && progressOk && badOk && statusOk && failing.every(d => typeof d.error === 'string' && d.error !== '');
console.log(ok ? 'UPDATE_TEST_OK' : 'UPDATE_TEST_FAIL');
process.exit(ok ? 0 : 1);
