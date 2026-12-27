// 界面行为自测：新手指南、更新进度和进度条的即时反馈。
// 用最小 React 渲染器直接执行组件函数，不启动真实更新和定时器。
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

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

// 7. 样式与依赖约束
assert(T.CSS.includes('prefers-reduced-motion'), '样式包含 prefers-reduced-motion 降级');
assert(code.includes("require('react-dom')"), '客户端只新增 react-dom 依赖');
assert(!/https?:\/\//.test(code), '客户端没有外部 CDN 或远程资源引用');

console.log('\nCLIENT_UI_TEST_OK');
