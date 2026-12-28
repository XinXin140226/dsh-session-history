// 界面行为自测：新手指南、更新进度和进度条的即时反馈。
// 用最小 React 渲染器直接执行组件函数，不启动真实更新和定时器。
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// 导入页会挂任务轮询定时器；测试里不阻塞退出
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (fn, ms) => {
  const t = realSetInterval(fn, ms);
  t.unref?.();
  return t;
};

let hookStates = [];
let hookIndex = 0;
let pendingEffects = [];

const React = {
  createElement(type, props, ...children) {
    const flat = children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false);
    const nextProps = { ...(props ?? {}) };
    if (flat.length === 1) nextProps.children = flat[0];
    else if (flat.length > 1) nextProps.children = flat;
    return { type, props: nextProps, children: flat };
  },
  useState(initial) {
    const i = hookIndex++;
    if (!(i in hookStates)) hookStates[i] = typeof initial === 'function' ? initial() : initial;
    const set = (next) => {
      hookStates[i] = typeof next === 'function' ? next(hookStates[i]) : next;
    };
    return [hookStates[i], set];
  },
  useEffect(fn, deps) {
    const i = hookIndex++;
    const prev = hookStates[i];
    const changed = !prev || !deps || deps.some((d, k) => d !== prev[k]);
    if (changed) {
      hookStates[i] = deps;
      pendingEffects.push(fn);
    }
  },
  useCallback(fn) { hookIndex++; return fn; },
  useMemo(fn) { hookIndex++; return fn(); },
  useRef(initial) {
    const i = hookIndex++;
    if (!(i in hookStates)) hookStates[i] = { current: initial };
    return hookStates[i];
  },
};

try {
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true });
} catch { globalThis.navigator = { language: 'zh-CN' }; }

const store = new Map();
globalThis.localStorage = {
  getItem(k) { return store.has(k) ? store.get(k) : null; },
  setItem(k, v) { store.set(k, String(v)); },
  removeItem(k) { store.delete(k); },
};
globalThis.document = {
  activeElement: null,
  body: {},
  addEventListener() {},
  removeEventListener() {},
  createElement() { return { style: {}, value: '', remove() {}, appendChild() {}, select() {} }; },
  getElementById() { return null; },
  head: { appendChild() {} },
};
globalThis.location = { origin: 'http://test.local' };

const calls = [];
const requestBodies = [];
const responses = new Map();
let deferredApply = null;
let applyCalls = 0;

function defer() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return {
    promise,
    resolve(payload) {
      resolve({ status: 200, json: async () => payload });
    },
  };
}

globalThis.fetch = async (url, init) => {
  const key = String(url).split('?')[0];
  calls.push(key + ' ' + (init?.method ?? 'GET'));
  if (typeof init?.body === 'string') {
    try { requestBodies.push({ key, body: JSON.parse(init.body) }); } catch { /* 非 JSON 请求忽略 */ }
  }
  if (key.endsWith('update.apply')) {
    applyCalls += 1;
    if (deferredApply) return deferredApply.promise;
  }
  const body = responses.get(key);
  if (body === undefined) return { status: 404, json: async () => ({ ok: false, error: '未配置' }) };
  const payload = typeof body === 'function' ? body() : body;
  if (payload instanceof Error) throw payload;
  return { status: 200, json: async () => payload };
};

responses.set('http://test.local/api/session-history.update', {
  ok: true, current: '0.5.3', latest: '0.5.4', newer: true, linked: false,
});
responses.set('http://test.local/api/session-history.update.status', {
  ok: true, state: { running: false, stage: 'idle', target: '', loaded: 0, total: null, percent: null, error: '', result: null },
});

let mod;
globalThis.window = {
  __ModuleLoader__: { load: ({ factory }) => { mod = factory(requireStub); } },
};
const ReactDOM = { createPortal(node) { return node; } };
function requireStub(name) {
  if (name === 'react') return React;
  if (name === 'react-dom') return ReactDOM;
  throw new Error('未提供的模块：' + name);
}

const code = await readFile(new URL('../client.js', import.meta.url), 'utf8');
vm.runInThisContext(code, { filename: 'client.js' });
const T = mod.__test;
if (!T) throw new Error('缺少测试出口');

function expand(node) {
  if (node === null || node === undefined || node === false) return null;
  if (typeof node === 'string' || typeof node === 'number') return node;
  if (Array.isArray(node)) return node.map(expand).filter((item) => item !== null);
  if (typeof node.type === 'function') return expand(node.type(node.props));
  return { ...node, children: (node.children ?? []).map(expand).filter((item) => item !== null) };
}

function render(Component, props, { reset = false, runEffects = false } = {}) {
  if (reset) hookStates = [];
  hookIndex = 0;
  pendingEffects = [];
  const tree = expand(Component(props ?? {}));
  if (runEffects) {
    const effects = pendingEffects.slice();
    pendingEffects = [];
    for (const fn of effects) fn();
  }
  return tree;
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.children ?? []);
}

function walk(node, fn) {
  if (node === null || node === undefined || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = walk(child, fn);
      if (hit) return hit;
    }
    return null;
  }
  const hit = fn(node);
  if (hit) return hit;
  return walk(node.children ?? [], fn);
}

function findButton(tree, label) {
  return walk(tree, (node) => (node.type === 'button' && textOf(node).includes(label) ? node : null));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
  console.log('通过：' + message);
}

// 1. 首次指南：说明入口位置，打开按钮调用 openSection 并记录已读
store.delete(T.GUIDE_KEY);
let completeCount = 0;
let opened = '';
const gate = render(T.OnboardingGate, {
  complete: () => { completeCount += 1; },
  openSection: (id) => { opened = id; },
  primarySection: true,
}, { reset: true, runEffects: true });
const gateText = textOf(gate);
assert(gateText.includes('设置 → 聊天记录迁移'), '首次指南写明入口位置');
assert(gateText.includes('打开聊天记录迁移'), '首次指南提供打开入口按钮');
const openButton = findButton(gate, '打开聊天记录迁移');
assert(Boolean(openButton), '找到打开入口按钮');
openButton.props.onClick();
assert(opened === 'dsh-session-history', '打开按钮调用 openSection');
assert(completeCount === 1, '打开按钮只完成一次引导');
assert(store.get(T.GUIDE_KEY) === T.GUIDE_VERSION, '打开后记录指南版本');

// 2. 已读后不再显示，并主动完成协调器步骤
store.set(T.GUIDE_KEY, T.GUIDE_VERSION);
let skippedComplete = 0;
const skipped = render(T.OnboardingGate, {
  complete: () => { skippedComplete += 1; },
  primarySection: true,
}, { reset: true, runEffects: true });
assert(skipped === null, '已读后指南不再渲染');
assert(skippedComplete === 1, '已读后调用 complete 放行引导流程');

// 3. 入口退到插件标签时，指南给出对应路径
store.delete(T.GUIDE_KEY);
const fallback = render(T.OnboardingGate, { complete: () => {}, primarySection: false }, { reset: true, runEffects: true });
assert(textOf(fallback).includes('设置 → 插件 → 聊天记录迁移'), '插件标签入口显示备用路径');

// 4. 进度条：下载阶段显示真实百分比，安装阶段为不确定进度
const half = render(T.UpdateProgress, { state: { stage: 'downloading', loaded: 512, total: 1024, percent: 50 } }, { reset: true });
const barHalf = walk(half, (node) => (node.props?.role === 'progressbar' ? node : null));
assert(Boolean(barHalf), '下载阶段渲染 progressbar');
assert(barHalf.props['aria-valuenow'] === 50, '下载阶段 aria-valuenow 为 50');
assert(barHalf.children[0].props?.style?.width === '50%', '下载阶段进度宽度为 50%');
const installing = render(T.UpdateProgress, { state: { stage: 'installing', loaded: 0, total: null, percent: null } }, { reset: true });
const barInstall = walk(installing, (node) => (node.props?.role === 'progressbar' ? node : null));
assert(Boolean(barInstall), '安装阶段渲染 progressbar');
assert(barInstall.props['aria-valuenow'] === undefined, '安装阶段不伪造百分比');
assert(barInstall.props.className.includes('is-indeterminate'), '安装阶段使用不确定进度');

// 5. 更新点击后立即出现进度区，POST 未返回前就可见
responses.set('http://test.local/api/session-history.update.apply', { ok: true });
deferredApply = defer();
applyCalls = 0;
const updateTree1 = render(T.UpdatePanel, { version: '0.5.3' }, { reset: true });
const checkButton = findButton(updateTree1, '检查更新');
assert(Boolean(checkButton), '初始有检查更新按钮');
await checkButton.props.onClick();
const updateTree2 = render(T.UpdatePanel, { version: '0.5.3' });
assert(textOf(updateTree2).includes('发现新版本 0.5.4'), '检查后提示新版本');
const updateButton = findButton(updateTree2, '更新到新版');
assert(Boolean(updateButton), '发现新版本后出现更新按钮');
const applyPromise = updateButton.props.onClick();
const updateTree3 = render(T.UpdatePanel, { version: '0.5.3' });
assert(textOf(updateTree3).includes('正在检查新版本'), 'POST 未返回时立即显示当前阶段');
assert(Boolean(walk(updateTree3, (node) => (node.props?.role === 'progressbar' ? node : null))), 'POST 未返回时立即显示进度条');
assert(applyCalls === 1, '只发起一次更新请求');
deferredApply.resolve({ ok: true, from: '0.5.3', to: '0.5.4', bytes: 1024, sha256: 'abc', verified: true, command: 'dsh plugin add', restartRequired: true });
await applyPromise;
deferredApply = null;
const updateTree4 = render(T.UpdatePanel, { version: '0.5.3' });
const doneText = textOf(updateTree4);
assert(doneText.includes('已更新到 v0.5.4'), '更新完成后显示目标版本');
assert(doneText.includes('重启 DSH 后生效'), '更新完成后提示重启');
assert(!findButton(updateTree4, '更新到新版'), '更新完成后隐藏更新按钮');

// 6. 更新失败：显示原因和输出片段，保留手动重试
responses.set('http://test.local/api/session-history.update', {
  ok: true, current: '0.5.3', latest: '0.5.4', newer: true, linked: false,
});
deferredApply = defer();
const failTree1 = render(T.UpdatePanel, { version: '0.5.3' }, { reset: true });
const failCheck = findButton(failTree1, '检查更新');
await failCheck.props.onClick();
const failTree2 = render(T.UpdatePanel, { version: '0.5.3' });
const failUpdate = findButton(failTree2, '更新到新版');
assert(Boolean(failUpdate), '失败场景里也能找到更新按钮');
const failPromise = failUpdate.props.onClick();
const failTree3 = render(T.UpdatePanel, { version: '0.5.3' });
assert(textOf(failTree3).includes('正在检查新版本'), '失败前也先显示当前阶段');
deferredApply.resolve({ ok: false, error: '网络中断', output: 'detail from installer' });
await failPromise;
deferredApply = null;
const failTree4 = render(T.UpdatePanel, { version: '0.5.3' });
assert(textOf(failTree4).includes('网络中断'), '更新失败后显示原因');
assert(textOf(failTree4).includes('detail from installer'), '更新失败后显示安装输出片段');
assert(Boolean(findButton(failTree4, '更新到新版')), '更新失败后保留手动重试按钮');

// 7. 导入页：图片与工具调用默认开启，可按次关闭，关闭图片必须显式发给后端
responses.set('http://test.local/api/session-history.scan', { ok: true, zips: [{ path: '/tmp/demo.zip', name: 'deepseek_data-demo.zip', size: 220414875, mtime: Date.now() }] });
responses.set('http://test.local/api/session-history.workspaces', { ok: true, workspaces: [{ id: 'ws-1', path: '/tmp/ws', title: '测试工作区', sessionCount: 0 }] });
responses.set('http://test.local/api/session-history.settings', { ok: true, version: '0.5.5', config: { provenance: true, images: true, toolCalls: true, timeStrategy: 'original', toolSummary: 'line', tier: 'auto' }, caps: { imagesAvailable: true } });
responses.set('http://test.local/api/session-history.catalog', { ok: true, rows: [{ originId: 'a1', title: 'ADB 帮助翻译解释', messageCount: 12, updatedAtMs: Date.now() - 3600e3, pinned: false }], imported: 0, modes: [{ id: 'minimal', name: '极简' }], defaults: { deepseek: 'minimal', exchange: 'ptc' } });
responses.set('http://test.local/api/session-history.import', { ok: true, total: 1 });
responses.set('http://test.local/api/session-history.status', { ok: true, status: { running: false } });

const importTree1 = render(T.ImportPanel, {}, { reset: true, runEffects: true });
await new Promise(r => setTimeout(r, 30));
const importTree2 = render(T.ImportPanel, {});
const zipButton = findButton(importTree2, 'deepseek_data-demo.zip');
assert(Boolean(zipButton), '导入页列出本机压缩包');
await zipButton.props.onClick();
await new Promise(r => setTimeout(r, 30));
const importTree3 = render(T.ImportPanel, {});
assert(textOf(importTree3).includes('导入图片') && textOf(importTree3).includes('导入工具调用'), '导入设置显示图片和工具调用开关');

const switchByLabel = (tree, label) => {
  const field = walk(tree, (node) => (node.type === 'div' && String(node.props?.className ?? '').split(' ').includes('dshsh-field') && textOf(node).includes(label) ? node : null));
  return field ? walk(field, (node) => (node.type === 'input' && node.props?.type === 'checkbox' ? node : null)) : null;
};
const imageSwitch = switchByLabel(importTree3, '导入图片');
const toolSwitch = switchByLabel(importTree3, '导入工具调用');
assert(imageSwitch?.props?.checked === true && toolSwitch?.props?.checked === true, '图片和工具调用默认开启');
assert(imageSwitch?.props?.disabled === false && toolSwitch?.props?.disabled === false, '有附件存储时两个开关都可操作');
imageSwitch.props.onChange({ target: { checked: false } });
const importTree4 = render(T.ImportPanel, {});
assert(switchByLabel(importTree4, '导入图片')?.props?.checked === false, '图片开关可以按次关闭');

const row = walk(importTree4, (node) => (node.type === 'label' && String(node.props?.className ?? '').includes('dshsh-item') && textOf(node).includes('ADB 帮助翻译解释') ? node : null));
assert(Boolean(row), '导入页列出待导入会话');
const rowCheck = walk(row, (node) => (node.type === 'input' && node.props?.type === 'checkbox' ? node : null));
rowCheck.props.onChange();
const importTree5 = render(T.ImportPanel, {});
const startButton = findButton(importTree5, '导入 1 个会话');
assert(Boolean(startButton), '勾选后出现导入按钮');
await startButton.props.onClick();
const importBody = requestBodies.filter(x => x.key.endsWith('session-history.import')).at(-1)?.body;
assert(importBody?.withImages === false && importBody?.withToolCalls === true, '导入请求显式带上图片关闭和工具调用开启');

// 8. 设置页：图片导入不再是实验性功能，关闭工具调用后才显示摘要档位
responses.set('http://test.local/api/session-history.originals', { ok: true, cache: { bytes: 0, files: 0 }, originals: { bytes: 0, files: 0 } });
const settingsTree1 = render(T.SettingsPanel, {}, { reset: true, runEffects: true });
await new Promise(r => setTimeout(r, 30));
const settingsTree2 = render(T.SettingsPanel, {});
const settingsText = textOf(settingsTree2);
assert(settingsText.includes('导入图片') && settingsText.includes('导入工具调用'), '设置页显示图片和工具调用开关');
assert(settingsText.includes('接收测试版'), '设置页有测试版更新开关');
assert(!settingsText.includes('实验性'), '图片导入不再标成实验性');
assert(!settingsText.includes('关闭工具调用后的检索摘要'), '工具调用开启时不显示摘要档位');
const settingsToolSwitch = switchByLabel(settingsTree2, '导入工具调用');
assert(settingsToolSwitch?.props?.checked === true, '设置页工具调用默认开启');
settingsToolSwitch.props.onChange({ target: { checked: false } });
const settingsTree3 = render(T.SettingsPanel, {});
assert(textOf(settingsTree3).includes('关闭工具调用后的检索摘要'), '关闭工具调用后显示摘要档位');

// 9. 超过原先截断的 300 条仍可访问，筛选在本地完成。
const listUrl = 'http://test.local/api/session-history.sessions';
responses.set(listUrl, { ok: true, rows: Array.from({ length: 301 }, (_, i) => ({
  id: 'id-' + i, title: '会话编号' + (i + 1), imported: i === 300, updatedAt: 1700000000000,
})) });
render(T.ExportPanel, {}, { reset: true, runEffects: true });
await new Promise(r => setTimeout(r, 20));
let page = render(T.ExportPanel, {});
assert(textOf(page).includes('1 / 6') && !textOf(page).includes('会话编号61'), '导出列表只渲染当前页');
findButton(page, '选中本页').props.onClick();
for (let i = 0; i < 5; i++) {
  findButton(page, '下一页').props.onClick();
  page = render(T.ExportPanel, {});
}
assert(textOf(page).includes('会话编号301') && textOf(page).includes('已选 60'), '能翻到第 301 条，保留跨页勾选');
const importedOnly = walk(page, node => node.type === 'input' && node.props?.type === 'checkbox' ? node : null);
importedOnly.props.onChange({ target: { checked: true } });
page = render(T.ExportPanel, {});
assert(textOf(page).includes('共 1 个，已选 0') && textOf(page).includes('会话编号301')
  && calls.filter(k => k.startsWith(listUrl + ' ')).length === 1, '只看导入的无需重新读取 DSH 会话');
const bar = render(T.ProgressBar, { status: { running: true, done: 2, skipped: 2, failed: 1, total: 10 } }, { reset: true });
assert(textOf(bar).includes('50%'), '进度计入失败和跳过');
assert(Boolean(walk(bar, (node) => String(node.props?.className ?? '').includes('dshsh-tank'))), '进度条带迁移进度舱');
const updateTank = walk(half, (node) => String(node.props?.className ?? '').includes('dshsh-tank') ? node : null);
assert(updateTank?.props?.['aria-label'] === '正在下载安装包', '更新进度舱写明当前阶段');

// 10. 样式与依赖约束
assert(T.CSS.includes('prefers-reduced-motion'), '样式包含 prefers-reduced-motion 降级');
assert(T.CSS.includes('.dshsh-scrim{--dshsh-brand'), '弹层在 portal 里也有完整主题变量');
assert(T.CSS.includes('background-color:#232324'), '弹层有不透明底色，不会透出背后的聊天内容');
assert(T.CSS.includes('@keyframes dshsh-wave') && T.CSS.includes('.dshsh-tank'), '样式包含进度舱水波动效');
assert(code.includes("require('react-dom')"), '客户端只新增 react-dom 依赖');
assert(!/https?:\/\//.test(code.replaceAll('http://www.w3.org/2000/svg', '')), '客户端没有外部 CDN 或远程资源引用');

console.log('\nCLIENT_UI_TEST_OK');
