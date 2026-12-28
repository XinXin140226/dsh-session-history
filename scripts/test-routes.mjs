// M4 自测：Host 路由层。抓取注册的处理器，用真实后端与自包含测试包走一遍。
// 覆盖：扫描、清单（模式 roster）、工作区列表、导入（模式与工作区）、进度、
// 会话列表、导出文件名、下载、分享白名单、设置、路径穿越。
import { Context } from '@deepseek-ai/cordis';
import { apply as jsonlPlugin } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { apply as applyPlugin, Config } from '../index.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { ensureFixtures } from './fixtures.mjs';

process.env.DSH_SESSION_HISTORY_NO_BRIDGE = '1';

const FIX = ensureFixtures();
const ZIP = FIX.official;
const ROOT = '/tmp/test-routes-root';
const DATA = '/tmp/test-routes-data';
const OUT = '/tmp/test-routes-out';
const WS = '/tmp/test-routes-ws';

for (const dir of [ROOT, DATA, OUT, WS]) rmSync(dir, { recursive: true, force: true });
mkdirSync(DATA, { recursive: true });
mkdirSync(WS, { recursive: true });

const ctx = new Context();
await ctx.plugin(jsonlPlugin, { root: ROOT, compression: 'zstd' });
const persistence = ctx.sessionPersistence;

// 假工作区注册表：只记 attach 调用，够验证 cwd 与登记
const attached = [];
const makeWorkspace = (path) => ({
  id: 'ws-' + path.split('/').pop(),
  path,
  title: path.split('/').pop(),
  sessionIds: [],
  updatedAt: '2026-01-01T00:00:00.000Z',
  attachSession: async (sessionId) => { attached.push({ sessionId, path }); },
});
const workspaces = [makeWorkspace(WS)];

const handlers = new Map();
const fakeCtx = {
  config: { dataDir: DATA, exportDir: OUT },
  get: (k) => {
    if (k === 'sessionPersistence') return persistence;
    if (k === 'connection') return fakeCtx.connection;
    if (k === 'agentPresets') return {
      list: async () => [
        { id: 'ptc', name: 'ptc', order: 2 },
        { id: 'minimal', name: '极简', order: 3 },
        { id: 'broken-one', name: '坏的', order: 9, broken: '加载失败' },
      ],
    };
    if (k === 'workspaceRegistry') return {
      list: () => workspaces,
      resolveByPath: async (p) => workspaces.find(x => x.path === p),
      create: async (p) => { const x = makeWorkspace(p); workspaces.push(x); return x; },
    };
    if (k === 'configEditor') return {
      edit: async (entry, change) => { fakeCtx.savedConfig = change(fakeCtx.config ?? {}); },
    };
    if (k === 'sessionQuery') return {
      listSessions: async () => (await persistence.list()).map(s => ({
        sessionId: s.header.id, title: '会话' + s.header.id.slice(-4), updatedAt: s.header.createdAt,
      })),
    };
    return undefined;
  },
  logger: { info: () => {}, warn: () => {} },
  effect: (fn) => { const d = fn(); return () => d?.(); },
  fiber: { entry: { id: 'dsh-session-history' } },
  provide: (name, value) => { fakeCtx[name] = value; },
  connection: { fetch: { register: (def) => { handlers.set(def.path, def); } } },
};

await applyPlugin(fakeCtx, Config({ dataDir: DATA, exportDir: OUT }));

const call = async (path, { method = 'GET', body } = {}) => {
  const clean = path.split('?')[0];
  const def = handlers.get(clean);
  if (!def) throw new Error('路由没注册：' + clean);
  const req = new Request('http://localhost' + path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
  const res = await def.fetch(req);
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('json')) return res.json();
  return { buffer: Buffer.from(await res.arrayBuffer()), ct };
};

const scan = await call('/api/session-history.scan');
console.log('扫描:', scan.ok, '找到', scan.zips?.length ?? 0, '个包');

const cat = await call('/api/session-history.catalog', { method: 'POST', body: { zipPath: ZIP } });
const modeIds = (cat.modes ?? []).map(m => m.id);
console.log('清单:', cat.ok, cat.rows?.length, '条；模式', JSON.stringify(modeIds), '默认', JSON.stringify(cat.defaults));
const modesOk = modeIds.join(',') === 'ptc,minimal' && cat.defaults?.deepseek === 'minimal' && cat.defaults?.exchange === 'ptc';

const wsList = await call('/api/session-history.workspaces');
console.log('工作区列表:', wsList.ok, wsList.workspaces?.length, '个');
const wsOk = wsList.ok && wsList.workspaces?.some(x => x.path === WS);

const badMode = await call('/api/session-history.import', {
  method: 'POST', body: { zipPath: ZIP, ids: [cat.rows[0].originId], presetId: 'not-a-mode' },
});
console.log('非法模式被拒:', badMode.ok === false, badMode.error);

const picked = cat.rows.slice().sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, 3).map(r => r.originId);
const imp = await call('/api/session-history.import', {
  method: 'POST', body: { zipPath: ZIP, ids: picked, workspacePath: WS },
});
console.log('导入已发起:', imp.ok, '总数', imp.total);

let status;
for (let i = 0; i < 100; i++) {
  await new Promise(r => setTimeout(r, 100));
  const st = await call('/api/session-history.status');
  status = st.status;
  if (!status.running && status.finishedAt) break;
}
console.log('导入结果: done', status.done, 'failed', status.failed, 'skipped', status.skipped);

const headers = await Promise.all((await persistence.list()).map(async (s) => {
  const reader = await persistence.open(s.header.id, 'read');
  const header = reader.header;
  await reader.close();
  return header;
}));
const importOk = status.done === 3 && status.failed === 0
  && headers.length === 3
  && headers.every(h => h.agentPreset === 'minimal' && h.cwd === WS)
  && attached.length === 3;
console.log('导入的头部 cwd 与模式:', JSON.stringify(headers.map(h => ({ cwd: h.cwd, agentPreset: h.agentPreset }))), '登记', attached.length, '次');

const list = await call('/api/session-history.sessions');
console.log('会话列表:', list.ok, list.rows?.length, '条，其中导入标记', list.rows?.filter(r => r.imported).length);
// 0.5.0 修复：已导入记账（之前 importedIds 存的是记录对象，这里永远是 0）
const importedRows = list.rows?.filter(r => r.imported) ?? [];
const importFlagOk = importedRows.length === 3 && importedRows.every(r => picked.length === 3);
let listOnlyImported = { rows: [] };
try { listOnlyImported = await call('/api/session-history.sessions?onlyImported=1'); } catch { /* 参数处理失败要报 */ }
const onlyOk = (listOnlyImported.rows?.length ?? 0) === 3;
console.log('导入标记:', importFlagOk, '只看导入的:', onlyOk, '条');
if (!importFlagOk || !onlyOk) { process.env.ROUTES_IMPORTED_FAIL = '1'; }

const expAll = await call('/api/session-history.export', { method: 'POST', body: { ids: list.rows.map(r => r.id) } });
const multiOk = expAll.ok && expAll.name === '多个对话聊天记录（3个）.zip' && expAll.exported === 3;
console.log('多个导出:', expAll.ok, expAll.exported, '个，', expAll.bytes, '字节，文件', expAll.name, multiOk ? 'OK' : '不对');

const expOne = await call('/api/session-history.export', { method: 'POST', body: { ids: [list.rows[0].id] } });
const oneOk = expOne.ok && /\.zip$/.test(expOne.name) && expOne.name !== expAll.name;
console.log('单个导出:', expOne.ok, '文件', expOne.name, oneOk ? 'OK' : '不对');

// 0.4.5 起单文件下载入口已删除：路由不再注册，文件本身在导出目录里
let dlGone = false;
try { await call('/api/session-history.download?name=' + encodeURIComponent(expAll.name)); }
catch { dlGone = true; }
console.log('下载入口已删除:', dlGone);

// 打开所在位置：测试环境不碰宿主桥，只校验越界拦截和返回形状
const revealOk = await call('/api/session-history.reveal', { method: 'POST', body: { name: expAll.name } });
const revealBad = await call('/api/session-history.reveal', { method: 'POST', body: { path: '/etc/passwd' } });
const revealShapeOk = revealOk.ok === false && typeof revealOk.reason === 'string'
  && Array.isArray((await call('/api/session-history.sessions')).rows) === true;
console.log('打开位置:', JSON.stringify(revealOk), '越界拒绝:', revealBad.ok === false);
// 能力位必须是三种之一
const caps = (await call('/api/session-history.sessions')).capabilities ?? {};
const capOk = ['bridge', 'desktop', 'none'].includes(caps.reveal);
console.log('能力位:', JSON.stringify(caps.config === undefined ? caps : caps), capOk ? 'OK' : '不对');

const cfg1 = await call('/api/session-history.settings');
console.log('设置读取:', cfg1.ok, JSON.stringify(cfg1.config), '兼容提示:', Array.isArray(cfg1.compat) ? cfg1.compat.length : '无');
const cfg2 = await call('/api/session-history.settings.save', { method: 'POST', body: { patch: { toolSummary: 'queries' } } });
const cfg3 = await call('/api/session-history.settings.save', { method: 'POST', body: { patch: { searchPreset: true } } });
console.log('设置保存:', cfg2.ok, '旧开关被拒:', cfg3.ok === false);

// 路径穿越仍在"打开位置"路由上被拦截（导出文件必须落在导出目录内）
const bad = await call('/api/session-history.reveal', { method: 'POST', body: { name: '../../etc/passwd' } });
console.log('路径穿越拦截:', bad.ok === false);

await ctx.fiber.dispose();
const ok = scan.ok && cat.rows.length === FIX.count && modesOk && wsOk && badMode.ok === false
  && importOk && importFlagOk && onlyOk && list.rows.length === 3 && multiOk && oneOk
  && dlGone && expAll.bytes > 0 && revealShapeOk && revealBad.ok === false && capOk
  && cfg2.ok && cfg3.ok === false && bad.ok === false
  && fakeCtx.savedConfig?.dataDir === DATA && fakeCtx.savedConfig.exportDir === OUT
  && fakeCtx.savedConfig.toolSummary === 'queries';
console.log(ok ? 'ROUTES_TEST_OK' : 'ROUTES_TEST_FAIL');
process.exit(ok ? 0 : 1);
