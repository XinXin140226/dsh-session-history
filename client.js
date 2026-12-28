// dsh-session-history Client 半边。
// 设置页：导入、导出、设置三段。侧栏：任务进度条。
// 界面样式注入宿主页面，颜色只用 DSH 主题 token，浅色与深色跟随系统。
window.__ModuleLoader__.load({
  id: 'dsh-session-history',
  factory(require) {
    const React = require('react');
    let ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch { /* 宿主没有 react-dom 时弹层退回普通渲染 */ }
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef } = React;

    // 相对路径与官方导出路由一致
    const API = {
      scan: 'api/session-history.scan',
      catalog: 'api/session-history.catalog',
      import: 'api/session-history.import',
      status: 'api/session-history.status',
      cancel: 'api/session-history.cancel',
      sessions: 'api/session-history.sessions',
      workspaces: 'api/session-history.workspaces',
      export: 'api/session-history.export',
      cache: 'api/session-history.cache',
      originals: 'api/session-history.originals',
      originalsClear: 'api/session-history.originals.clear',
      upload: 'api/session-history.upload',
      reveal: 'api/session-history.reveal',
      update: 'api/session-history.update',
      updateStatus: 'api/session-history.update.status',
      updateApply: 'api/session-history.update.apply',
      cacheClear: 'api/session-history.cache.clear',
      settings: 'api/session-history.settings',
      settingsSave: 'api/session-history.settings.save',
    };

    // 中英二选一：浏览器语言决定，环境里没有 navigator 时按中文
    const isZh = (() => {
      try {
        return String(globalThis.navigator?.language ?? 'zh').toLowerCase().startsWith('zh');
      } catch { return true; }
    })();
    const L = (zh, en) => (isZh ? zh : en);
    const TITLE = L('聊天记录迁移', 'Chat history migration');

    const PREF_WORKSPACE = 'dsh-session-history.workspace';
    const GUIDE_KEY = 'dsh-session-history.guideVersion';
    const GUIDE_VERSION = '1';
    const STYLE_ID = 'dsh-session-history-style';

    function readPref() {
      try { return globalThis.localStorage?.getItem(PREF_WORKSPACE) ?? ''; } catch { return ''; }
    }
    function writePref(value) {
      try { globalThis.localStorage?.setItem(PREF_WORKSPACE, value); } catch { /* 存不了就算了 */ }
    }
    function readGuideAck() {
      try { return globalThis.localStorage?.getItem(GUIDE_KEY) ?? ''; } catch { return ''; }
    }
    function writeGuideAck() {
      try { globalThis.localStorage?.setItem(GUIDE_KEY, GUIDE_VERSION); } catch { /* 存不了不影响完成引导 */ }
    }

    // 路由注册在站点根下的 /api/...，前端必须用绝对路径拼，
    // 否则页面在带层级的地址上打开时，相对路径会被解析到下一层而 404。
    const ORIGIN = (() => {
      try { return String(globalThis.location?.origin ?? ''); } catch { return ''; }
    })();
    const apiUrl = (path) => ORIGIN + '/' + String(path).replace(/^\/+/, '');

    async function getJson(path, init) {
      const res = await fetch(apiUrl(path), { headers: { accept: 'application/json' }, ...(init ?? {}) });
      const data = await res.json().catch(() => ({ ok: false, error: '响应不是 JSON（' + res.status + '）' }));
      if (!data.ok) throw new Error(data.error ?? ('请求失败（' + res.status + '）'));
      return data;
    }

    // 和 postJson 一样，但不因为 ok:false 抛错，调用方要自己看字段
    async function postJsonRaw(path, body) {
      const res = await fetch(apiUrl(path), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const data = await res.json().catch(() => ({ ok: false, error: '响应不是 JSON（' + res.status + '）' }));
      return { status: res.status, data };
    }

    async function postJson(path, body) {
      const res = await fetch(apiUrl(path), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const data = await res.json().catch(() => ({ ok: false, error: '响应不是 JSON（' + res.status + '）' }));
      if (!data.ok) throw new Error(data.error ?? ('请求失败（' + res.status + '）'));
      return data;
    }

    function fmtSize(n) {
      if (!Number.isFinite(n)) return '';
      if (n < 1024) return n + ' B';
      if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
      return (n / 1024 / 1024).toFixed(1) + ' MB';
    }

    function fmtTime(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '';
      const d = new Date(ms);
      const p = (x) => String(x).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function isAbsPath(p) {
      if (typeof p !== 'string' || p === '') return false;
      return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
    }

    function cx() {
      return Array.prototype.slice.call(arguments).filter(Boolean).join(' ');
    }

    // 图标路径选自 Lucide（ISC），只保留本插件用到的部分。
    const ICON_PATHS = {
      upload: [
        ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
        ['polyline', { points: '17 8 12 3 7 8' }],
        ['line', { x1: 12, x2: 12, y1: 3, y2: 15 }],
      ],
      download: [
        ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
        ['polyline', { points: '7 10 12 15 17 10' }],
        ['line', { x1: 12, x2: 12, y1: 15, y2: 3 }],
      ],
      settings: [
        ['path', { d: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z' }],
        ['circle', { cx: 12, cy: 12, r: 3 }],
      ],
      sliders: [
        ['line', { x1: 21, x2: 14, y1: 4, y2: 4 }],
        ['line', { x1: 10, x2: 3, y1: 4, y2: 4 }],
        ['line', { x1: 21, x2: 12, y1: 12, y2: 12 }],
        ['line', { x1: 8, x2: 3, y1: 12, y2: 12 }],
        ['line', { x1: 21, x2: 16, y1: 20, y2: 20 }],
        ['line', { x1: 12, x2: 3, y1: 20, y2: 20 }],
        ['line', { x1: 14, x2: 14, y1: 2, y2: 6 }],
        ['line', { x1: 8, x2: 8, y1: 10, y2: 14 }],
        ['line', { x1: 16, x2: 16, y1: 18, y2: 22 }],
      ],
      refresh: [
        ['path', { d: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }],
        ['path', { d: 'M3 3v5h5' }],
        ['path', { d: 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16' }],
        ['path', { d: 'M16 16h5v5' }],
      ],
      check: [
        ['circle', { cx: 12, cy: 12, r: 10 }],
        ['path', { d: 'm9 12 2 2 4-4' }],
      ],
      alert: [
        ['path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z' }],
        ['path', { d: 'M12 9v4' }],
        ['path', { d: 'M12 17h.01' }],
      ],
      book: [
        ['path', { d: 'M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z' }],
        ['path', { d: 'M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z' }],
      ],
      folder: [
        ['path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }],
      ],
      copy: [
        ['rect', { width: 14, height: 14, x: 8, y: 8, rx: 2, ry: 2 }],
        ['path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' }],
      ],
      x: [
        ['path', { d: 'M18 6 6 18' }],
        ['path', { d: 'm6 6 12 12' }],
      ],
      chevronLeft: [['path', { d: 'm15 18-6-6 6-6' }]],
      chevronRight: [['path', { d: 'm9 18 6-6-6-6' }]],
      history: [
        ['path', { d: 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }],
        ['path', { d: 'M3 3v5h5' }],
        ['path', { d: 'M12 7v5l4 2' }],
      ],
      package: [
        ['path', { d: 'm7.5 4.27 9 5.15' }],
        ['path', { d: 'M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z' }],
        ['path', { d: 'm3.3 7 8.7 5 8.7-5' }],
        ['path', { d: 'M12 22V12' }],
      ],
      info: [
        ['circle', { cx: 12, cy: 12, r: 10 }],
        ['path', { d: 'M12 16v-4' }],
        ['path', { d: 'M12 8h.01' }],
      ],
      arrowRight: [
        ['path', { d: 'M5 12h14' }],
        ['path', { d: 'm12 5 7 7-7 7' }],
      ],
    };

    function Icon({ name, size = 18, className = '' }) {
      const shapes = ICON_PATHS[name] ?? [];
      return h('svg', {
        className: cx('dshsh-icon', className),
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, ...shapes.map(([tag, attrs], i) => h(tag, { key: i, ...attrs })));
    }

    const CSS = `
.dshsh-root{--dshsh-brand:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary,#4f6ef7));--dshsh-brand-2:var(--dsw-alias-state-business-primary,#4f6ef7);--dshsh-ok:var(--dsw-alias-state-success-primary,#1a9b69);--dshsh-warn:var(--dsw-alias-state-warn-primary,#d08a1e);--dshsh-err:var(--dsw-alias-state-error-primary,#d93025);--dshsh-border:var(--dsw-alias-border-l1,rgb(0 0 0 / 10%));--dshsh-border-2:var(--dsw-alias-border-l2,rgb(0 0 0 / 18%));--dshsh-bg1:var(--dsw-alias-bg-layer-1,#fff);--dshsh-bg2:var(--dsw-alias-bg-layer-2,#f5f6f8);--dshsh-bg3:var(--dsw-alias-bg-layer-3,#eceff4);--dshsh-text1:var(--dsw-alias-label-primary,#1f2329);--dshsh-text2:var(--dsw-alias-label-secondary,#5b6270);--dshsh-text3:var(--dsw-alias-label-tertiary,#8a919e);display:flex;flex-direction:column;gap:16px;max-width:1080px;color:var(--dshsh-text1);font-size:13px;line-height:1.55;-webkit-font-smoothing:antialiased}
.dshsh-root *,.dshsh-root *::before,.dshsh-root *::after{box-sizing:border-box}
.dshsh-root :focus-visible{outline:2px solid var(--dshsh-brand);outline-offset:2px}
.dshsh-root ::selection{background:color-mix(in srgb,var(--dshsh-brand) 22%,transparent)}
.dshsh-root h2,.dshsh-root h3,.dshsh-root p{margin:0}
.dshsh-hero{position:relative;overflow:hidden;border:1px solid var(--dshsh-border);border-radius:22px;padding:24px;display:flex;align-items:flex-start;justify-content:space-between;gap:18px;background:var(--dshsh-bg1);background:linear-gradient(150deg,color-mix(in srgb,var(--dshsh-bg2) 88%,transparent),var(--dshsh-bg1));box-shadow:0 18px 50px rgb(0 0 0 / 8%)}
.dshsh-hero::before{content:"";position:absolute;inset:-55% -12% auto auto;width:360px;height:360px;border-radius:50%;background:radial-gradient(circle,color-mix(in srgb,var(--dshsh-brand) 24%,transparent),transparent 68%);pointer-events:none;animation:dshsh-drift 16s ease-in-out infinite alternate;will-change:transform}
.dshsh-hero::after{content:"";position:absolute;inset:auto auto -60% -5%;width:300px;height:300px;border-radius:50%;background:radial-gradient(circle,color-mix(in srgb,var(--dshsh-ok) 12%,transparent),transparent 70%);pointer-events:none;animation:dshsh-drift 21s ease-in-out infinite alternate-reverse;will-change:transform}
.dshsh-hero>*{position:relative;z-index:1}
.dshsh-hero-main{display:flex;align-items:flex-start;gap:14px;min-width:0}
.dshsh-logo{width:48px;height:48px;border-radius:15px;display:grid;place-items:center;flex:none;color:#fff;background:var(--dshsh-brand);background:linear-gradient(140deg,var(--dshsh-brand),color-mix(in srgb,var(--dshsh-brand-2) 72%,#111));box-shadow:0 10px 24px color-mix(in srgb,var(--dshsh-brand) 28%,transparent)}
.dshsh-hero-copy{min-width:0}
.dshsh-kicker{font-size:10.5px;font-weight:720;letter-spacing:.14em;text-transform:uppercase;color:var(--dshsh-text3)}
.dshsh-title{margin-top:3px!important;font-size:24px;line-height:1.2;letter-spacing:-.5px;font-weight:760}
.dshsh-subtitle{margin-top:6px!important;max-width:64ch;font-size:12.5px;line-height:1.6;color:var(--dshsh-text2)}
.dshsh-hero-actions{display:flex;align-items:center;gap:8px;flex:none;flex-wrap:wrap}
.dshsh-version{display:inline-flex;align-items:center;padding:4px 9px;border:1px solid var(--dshsh-border);border-radius:999px;background:var(--dshsh-bg2);color:var(--dshsh-text2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px}
.dshsh-tabs{display:inline-flex;align-self:flex-start;gap:4px;max-width:100%;overflow-x:auto;padding:5px;border:1px solid var(--dshsh-border);border-radius:14px;background:var(--dshsh-bg2);scrollbar-width:none}
.dshsh-tabs::-webkit-scrollbar{display:none}
.dshsh-tab{appearance:none;border:0;background:transparent;border-radius:10px;padding:8px 13px;display:inline-flex;align-items:center;justify-content:center;gap:7px;flex:none;color:var(--dshsh-text2);font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;transition:background .18s ease,color .18s ease,box-shadow .18s ease}
.dshsh-tab:hover{color:var(--dshsh-text1);background:color-mix(in srgb,var(--dshsh-bg1) 62%,transparent)}
.dshsh-tab.is-active{color:var(--dshsh-text1);background:var(--dshsh-bg1);box-shadow:0 2px 8px rgb(0 0 0 / 9%),inset 0 0 0 1px var(--dshsh-border)}
.dshsh-panel{display:flex;flex-direction:column;gap:14px;animation:dshsh-rise .32s cubic-bezier(.16,1,.3,1) both}
.dshsh-card{display:flex;flex-direction:column;gap:12px;padding:18px;border:1px solid var(--dshsh-border);border-radius:18px;background:var(--dshsh-bg1);background:color-mix(in srgb,var(--dshsh-bg2) 72%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 5%),0 12px 34px rgb(0 0 0 / 7%)}
.dshsh-card-muted{background:var(--dshsh-bg2);background:color-mix(in srgb,var(--dshsh-bg2) 82%,transparent);box-shadow:none}
.dshsh-card-head{display:flex;align-items:flex-start;gap:11px}
.dshsh-step{width:27px;height:27px;border-radius:9px;display:grid;place-items:center;flex:none;background:color-mix(in srgb,var(--dshsh-brand) 14%,var(--dshsh-bg1));color:var(--dshsh-brand);font-size:12px;font-weight:760;border:1px solid color-mix(in srgb,var(--dshsh-brand) 22%,transparent)}
.dshsh-head-icon{width:34px;height:34px;border-radius:11px;display:grid;place-items:center;flex:none;color:var(--dshsh-brand);background:color-mix(in srgb,var(--dshsh-brand) 12%,var(--dshsh-bg1));border:1px solid color-mix(in srgb,var(--dshsh-brand) 18%,transparent)}
.dshsh-step-title{font-size:14px;line-height:1.35;font-weight:700}
.dshsh-step-sub{margin-top:3px;font-size:11.5px;line-height:1.55;color:var(--dshsh-text2)}
.dshsh-stack{display:flex;flex-direction:column;gap:10px}
.dshsh-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dshsh-row-between{justify-content:space-between}
.dshsh-grow{flex:1;min-width:0}
.dshsh-label{font-size:12px;font-weight:650;color:var(--dshsh-text2)}
.dshsh-hint{font-size:12px;line-height:1.65;color:var(--dshsh-text2)}
.dshsh-error-text{color:var(--dshsh-err)}
.dshsh-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}
.dshsh-path{overflow-wrap:anywhere;word-break:break-word}
.dshsh-icon{flex:none;display:block}
.dshsh-input{width:100%;min-width:0;flex:1 1 220px;font:inherit;font-size:13px;padding:9px 11px;border-radius:10px;border:1px solid var(--dshsh-border);background:var(--dshsh-bg2);color:var(--dshsh-text1);outline:none;transition:border-color .16s ease,box-shadow .16s ease,background .16s ease}
.dshsh-input::placeholder{color:var(--dshsh-text3)}
.dshsh-input:focus{border-color:color-mix(in srgb,var(--dshsh-brand) 62%,var(--dshsh-border));box-shadow:0 0 0 3px color-mix(in srgb,var(--dshsh-brand) 14%,transparent);background:var(--dshsh-bg1)}
.dshsh-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:7px;padding:8px 14px;border-radius:10px;border:1px solid var(--dshsh-border-2);background:var(--dshsh-bg1);color:var(--dshsh-text1);font:inherit;font-size:12.5px;font-weight:600;line-height:1.2;cursor:pointer;text-decoration:none;white-space:nowrap;transition:transform .16s ease,background .16s ease,border-color .16s ease,box-shadow .16s ease,opacity .16s ease}
.dshsh-btn:hover:not(:disabled):not(.is-disabled){transform:translateY(-1px);background:color-mix(in srgb,var(--dshsh-bg1) 78%,var(--dshsh-brand));border-color:color-mix(in srgb,var(--dshsh-brand) 38%,var(--dshsh-border-2));box-shadow:0 6px 18px rgb(0 0 0 / 8%)}
.dshsh-btn:active:not(:disabled):not(.is-disabled){transform:translateY(0) scale(.985)}
.dshsh-btn:disabled,.dshsh-btn.is-disabled{opacity:.5;cursor:not-allowed;pointer-events:none}
.dshsh-btn-primary{border-color:transparent;color:#fff;background:var(--dshsh-brand);background:linear-gradient(135deg,var(--dshsh-brand),color-mix(in srgb,var(--dshsh-brand-2) 76%,var(--dshsh-brand)));box-shadow:0 8px 20px color-mix(in srgb,var(--dshsh-brand) 24%,transparent)}
.dshsh-btn-primary:hover:not(:disabled):not(.is-disabled){background:var(--dshsh-brand);background:linear-gradient(135deg,color-mix(in srgb,var(--dshsh-brand) 88%,#fff),var(--dshsh-brand-2));border-color:transparent}
.dshsh-btn-ghost{border-color:transparent;background:transparent;box-shadow:none}
.dshsh-btn-ghost:hover:not(:disabled):not(.is-disabled){background:var(--dshsh-bg2);border-color:transparent}
.dshsh-btn-sm{padding:6px 10px;border-radius:9px;font-size:11.5px}
.dshsh-icon-btn{appearance:none;border:1px solid transparent;background:transparent;color:var(--dshsh-text2);width:32px;height:32px;border-radius:9px;display:grid;place-items:center;cursor:pointer;transition:background .16s ease,color .16s ease}
.dshsh-icon-btn:hover{background:var(--dshsh-bg2);color:var(--dshsh-text1)}
.dshsh-tag{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;border:1px solid var(--dshsh-border);background:var(--dshsh-bg1);color:var(--dshsh-text2);font-size:10.5px;line-height:1.5;white-space:nowrap}
.dshsh-tag-ok{border-color:color-mix(in srgb,var(--dshsh-ok) 34%,transparent);color:var(--dshsh-ok);background:color-mix(in srgb,var(--dshsh-ok) 9%,transparent)}
.dshsh-tag-warn{border-color:color-mix(in srgb,var(--dshsh-warn) 35%,transparent);color:var(--dshsh-warn);background:color-mix(in srgb,var(--dshsh-warn) 9%,transparent)}
.dshsh-dropzone{display:flex;flex-direction:column;align-items:center;gap:8px;padding:24px 14px;border:1.5px dashed var(--dshsh-border-2);border-radius:16px;text-align:center;background:var(--dshsh-bg2);background:linear-gradient(160deg,color-mix(in srgb,var(--dshsh-bg2) 88%,transparent),var(--dshsh-bg1));transition:border-color .18s ease,background .18s ease,transform .18s ease}
.dshsh-dropzone.is-drag{border-color:var(--dshsh-brand);background:color-mix(in srgb,var(--dshsh-brand) 8%,var(--dshsh-bg1));transform:scale(.995)}
.dshsh-drop-icon{width:52px;height:52px;border-radius:16px;display:grid;place-items:center;color:var(--dshsh-brand);background:color-mix(in srgb,var(--dshsh-brand) 12%,var(--dshsh-bg1));border:1px solid color-mix(in srgb,var(--dshsh-brand) 20%,transparent);box-shadow:inset 0 1px 0 rgb(255 255 255 / 10%)}
.dshsh-drop-title{font-size:14px;font-weight:650}
.dshsh-dropzone .dshsh-btn{margin-top:2px}
.dshsh-upload-bar{width:min(280px,90%)}
.dshsh-details{border:1px solid var(--dshsh-border);border-radius:12px;padding:10px 12px;background:color-mix(in srgb,var(--dshsh-bg2) 70%,transparent)}
.dshsh-details summary{cursor:pointer;color:var(--dshsh-text2);font-size:12px;user-select:none}
.dshsh-details .dshsh-row{margin-top:8px}
.dshsh-empty-state{display:flex;flex-direction:column;align-items:center;gap:8px;padding:22px 14px;border:1px dashed var(--dshsh-border);border-radius:16px;text-align:center;color:var(--dshsh-text2);background:color-mix(in srgb,var(--dshsh-bg2) 55%,transparent)}
.dshsh-empty-icon{width:40px;height:40px;border-radius:12px;display:grid;place-items:center;color:var(--dshsh-text3);background:var(--dshsh-bg1);border:1px solid var(--dshsh-border)}
.dshsh-list{border:1px solid var(--dshsh-border);border-radius:14px;max-height:350px;overflow-y:auto;background:var(--dshsh-bg1);scrollbar-width:thin}
.dshsh-item{display:flex;align-items:flex-start;gap:10px;padding:9px 12px;border-bottom:1px solid var(--dshsh-border);cursor:pointer;transition:background .14s ease}
.dshsh-item:last-child{border-bottom:0}
.dshsh-item:hover{background:var(--dshsh-bg2)}
.dshsh-item.is-picked{background:color-mix(in srgb,var(--dshsh-brand) 8%,var(--dshsh-bg1))}
.dshsh-item-main{flex:1;min-width:0}
.dshsh-item-title{font-size:12.5px;line-height:1.5;color:var(--dshsh-text1);overflow-wrap:anywhere}
.dshsh-item-meta{margin-top:2px;font-size:11px;color:var(--dshsh-text2)}
.dshsh-check{appearance:none;width:18px;height:18px;margin:2px 0 0;flex:none;position:relative;border:1.5px solid var(--dshsh-border-2);border-radius:6px;background:var(--dshsh-bg1);cursor:pointer;transition:background .14s ease,border-color .14s ease}
.dshsh-check:checked{background:var(--dshsh-brand);border-color:var(--dshsh-brand)}
.dshsh-check:checked::after{content:"";position:absolute;left:5px;top:1px;width:5px;height:9px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}
.dshsh-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.dshsh-import-options{margin-top:12px;padding-top:12px;border-top:1px solid var(--dshsh-border)}
.dshsh-field{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding:11px 0;border-top:1px solid var(--dshsh-border)}
.dshsh-field:first-of-type{border-top:0;padding-top:0}
.dshsh-field-copy{flex:1;min-width:0}
.dshsh-field-title{font-size:12.5px;font-weight:650}
.dshsh-field-hint{margin-top:2px;font-size:11.5px;line-height:1.55;color:var(--dshsh-text2)}
.dshsh-switch{appearance:none;flex:none;width:40px;height:24px;margin:1px 0 0;border-radius:999px;border:1px solid var(--dshsh-border-2);background:var(--dshsh-bg2);position:relative;cursor:pointer;transition:background .18s ease,border-color .18s ease}
.dshsh-switch::after{content:"";position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgb(0 0 0 / 28%);transition:transform .18s ease}
.dshsh-switch:checked{background:var(--dshsh-brand);border-color:var(--dshsh-brand)}
.dshsh-switch:checked::after{transform:translateX(16px)}
.dshsh-switch:disabled{opacity:.5;cursor:not-allowed}
.dshsh-choice-row{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.dshsh-callout{display:flex;gap:9px;align-items:flex-start;padding:11px 12px;border:1px solid var(--dshsh-border);border-radius:12px;background:var(--dshsh-bg2);font-size:12px;line-height:1.65;color:var(--dshsh-text2)}
.dshsh-callout>.dshsh-icon{margin-top:2px}
.dshsh-callout-error{border-color:color-mix(in srgb,var(--dshsh-err) 30%,transparent);background:color-mix(in srgb,var(--dshsh-err) 7%,var(--dshsh-bg1));color:var(--dshsh-err)}
.dshsh-callout-success{border-color:color-mix(in srgb,var(--dshsh-ok) 32%,transparent);background:color-mix(in srgb,var(--dshsh-ok) 8%,var(--dshsh-bg1));color:var(--dshsh-ok)}
.dshsh-callout-warn{border-color:color-mix(in srgb,var(--dshsh-warn) 34%,transparent);background:color-mix(in srgb,var(--dshsh-warn) 9%,var(--dshsh-bg1));color:var(--dshsh-warn)}
.dshsh-callout-info{border-color:color-mix(in srgb,var(--dshsh-brand) 22%,transparent);background:color-mix(in srgb,var(--dshsh-brand) 6%,var(--dshsh-bg1));color:var(--dshsh-text2)}
.dshsh-progress{display:flex;flex-direction:column;gap:9px;padding:12px;border:1px solid var(--dshsh-border);border-radius:14px;background:color-mix(in srgb,var(--dshsh-bg2) 75%,transparent)}
.dshsh-progress-top{display:flex;align-items:center;gap:14px}
.dshsh-progress-top-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:9px}
.dshsh-progress-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.dshsh-progress-title{font-size:12.5px;font-weight:700}
.dshsh-progress-pct{font-size:11.5px;font-weight:700;color:var(--dshsh-brand);font-variant-numeric:tabular-nums}
.dshsh-stages{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dshsh-stage{display:inline-flex;align-items:center;gap:5px;color:var(--dshsh-text3);font-size:11px}
.dshsh-stage.is-active{color:var(--dshsh-text1);font-weight:650}
.dshsh-stage.is-done{color:var(--dshsh-ok)}
.dshsh-stage-dot{width:15px;height:15px;border-radius:50%;border:2px solid var(--dshsh-border-2);background:var(--dshsh-bg1);flex:none;position:relative}
.dshsh-stage.is-active .dshsh-stage-dot{border-color:var(--dshsh-brand);animation:dshsh-pulse 1.5s ease-in-out infinite}
.dshsh-stage.is-done .dshsh-stage-dot{border-color:var(--dshsh-ok);background:var(--dshsh-ok)}
.dshsh-stage.is-done .dshsh-stage-dot::after{content:"";position:absolute;left:3px;top:1px;width:4px;height:7px;border:solid #fff;border-width:0 1.6px 1.6px 0;transform:rotate(45deg)}
.dshsh-bar{height:8px;border-radius:999px;background:var(--dshsh-bg2);border:1px solid var(--dshsh-border);overflow:hidden;position:relative}
.dshsh-bar-fill{height:100%;border-radius:inherit;position:relative;overflow:hidden;background:var(--dshsh-brand);background:linear-gradient(90deg,var(--dshsh-brand),color-mix(in srgb,var(--dshsh-brand-2) 76%,#fff));transition:width .28s ease}
.dshsh-bar-fill::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgb(255 255 255 / 34%),transparent);animation:dshsh-shimmer 1.5s linear infinite}
.dshsh-bar.is-indeterminate .dshsh-bar-fill{width:38%;animation:dshsh-slide 1.25s ease-in-out infinite}
.dshsh-spinner{width:14px;height:14px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;display:inline-block;flex:none;animation:dshsh-spin .72s linear infinite}
.dshsh-update-card{position:relative}
.dshsh-update-card .dshsh-progress{margin-top:2px}
.dshsh-guide-path{display:inline-flex;align-items:center;gap:8px;padding:8px 11px;border:1px solid color-mix(in srgb,var(--dshsh-brand) 24%,transparent);border-radius:11px;background:color-mix(in srgb,var(--dshsh-brand) 7%,var(--dshsh-bg1));color:var(--dshsh-text1);font-size:12.5px;font-weight:650}
.dshsh-guide-steps{display:flex;flex-direction:column;gap:12px;margin-top:14px}
.dshsh-guide-step{display:flex;align-items:flex-start;gap:11px}
.dshsh-guide-num{width:26px;height:26px;border-radius:9px;display:grid;place-items:center;flex:none;background:var(--dshsh-bg2);border:1px solid var(--dshsh-border);color:var(--dshsh-text2);font-size:11.5px;font-weight:760}
.dshsh-guide-step-title{display:flex;align-items:center;gap:7px;font-size:13px;font-weight:700}
.dshsh-guide-step-text{margin-top:4px!important;font-size:12px;line-height:1.7;color:var(--dshsh-text2)}
.dshsh-scrim{--dshsh-brand:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary,#4f6ef7));--dshsh-brand-2:var(--dsw-alias-state-business-primary,#4f6ef7);--dshsh-ok:var(--dsw-alias-state-success-primary,#1a9b69);--dshsh-warn:var(--dsw-alias-state-warn-primary,#d08a1e);--dshsh-err:var(--dsw-alias-state-error-primary,#d93025);--dshsh-border:var(--dsw-alias-border-l1,rgb(0 0 0 / 10%));--dshsh-border-2:var(--dsw-alias-border-l2,rgb(0 0 0 / 18%));--dshsh-bg1:var(--dsw-alias-bg-layer-1,#fff);--dshsh-bg2:var(--dsw-alias-bg-layer-2,#f5f6f8);--dshsh-bg3:var(--dsw-alias-bg-layer-3,#eceff4);--dshsh-text1:var(--dsw-alias-label-primary,#1f2329);--dshsh-text2:var(--dsw-alias-label-secondary,#5b6270);--dshsh-text3:var(--dsw-alias-label-tertiary,#8a919e);position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:20px;background:rgb(0 0 0 / 58%);animation:dshsh-fade .18s ease both}
.dshsh-dialog{width:min(580px,100%);max-height:min(88vh,760px);overflow:auto;border:1px solid var(--dshsh-border-2);border-radius:20px;background-color:#232324;background-image:linear-gradient(var(--dshsh-bg1),var(--dshsh-bg1));color:var(--dshsh-text1);box-shadow:0 30px 90px rgb(0 0 0 / 45%);animation:dshsh-pop .26s cubic-bezier(.16,1,.3,1) both;outline:none}
body:not([data-ds-dark-theme]) .dshsh-dialog{background-color:#fff}
.dshsh-dialog-head{display:flex;align-items:flex-start;gap:12px;padding:20px 22px 12px}
.dshsh-dialog-icon{width:38px;height:38px;border-radius:12px;display:grid;place-items:center;flex:none;color:var(--dshsh-brand);background:color-mix(in srgb,var(--dshsh-brand) 12%,var(--dshsh-bg1));border:1px solid color-mix(in srgb,var(--dshsh-brand) 20%,transparent)}
.dshsh-dialog-title{font-size:17px;line-height:1.3;font-weight:740;letter-spacing:-.2px}
.dshsh-dialog-sub{margin-top:3px;font-size:12px;line-height:1.55;color:var(--dshsh-text2)}
.dshsh-dialog-close{margin-left:auto}
.dshsh-dialog-body{padding:4px 22px 18px}
.dshsh-dialog-foot{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding:14px 22px;border-top:1px solid var(--dshsh-border);background:color-mix(in srgb,var(--dshsh-bg2) 64%,transparent)}
.dshsh-sidebar{display:flex;flex-direction:column;gap:6px;padding:6px 8px;min-width:104px}
.dshsh-sidebar-head{display:flex;align-items:center;gap:6px;color:var(--dshsh-text2);font-size:10.5px}
.dshsh-sidebar-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshsh-sidebar-pct{font-variant-numeric:tabular-nums;font-weight:700;color:var(--dshsh-text1)}
.dshsh-sidebar-bar{height:4px;border-radius:999px;background:var(--dshsh-bg2);overflow:hidden}
.dshsh-sidebar-fill{height:100%;border-radius:inherit;background:var(--dshsh-brand);transition:width .25s ease}
.dshsh-sr{position:absolute!important;width:1px!important;height:1px!important;padding:0!important;margin:-1px!important;overflow:hidden!important;clip:rect(0,0,0,0)!important;white-space:nowrap!important;border:0!important}
.dshsh-tank{position:relative;width:156px;height:90px;flex:none;border-radius:14px;overflow:hidden;background:linear-gradient(180deg,color-mix(in srgb,var(--dshsh-brand) 12%,transparent),color-mix(in srgb,var(--dshsh-brand) 3%,transparent));box-shadow:inset 0 0 0 1px var(--dshsh-border-2)}
.dshsh-tank.is-ok{background:linear-gradient(180deg,color-mix(in srgb,var(--dshsh-ok) 12%,transparent),color-mix(in srgb,var(--dshsh-ok) 3%,transparent))}
.dshsh-tank.is-error{background:linear-gradient(180deg,color-mix(in srgb,var(--dshsh-err) 12%,transparent),color-mix(in srgb,var(--dshsh-err) 3%,transparent))}
.dshsh-tank-water{position:absolute;left:0;right:0;bottom:0;height:var(--lvl,0%);transition:height 1.1s cubic-bezier(.22,.61,.36,1)}
.dshsh-tank-water{background:linear-gradient(180deg,color-mix(in srgb,var(--dshsh-brand) 72%,transparent),var(--dshsh-brand))}
.dshsh-tank.is-ok .dshsh-tank-water{background:linear-gradient(180deg,color-mix(in srgb,var(--dshsh-ok) 72%,transparent),var(--dshsh-ok))}
.dshsh-tank.is-error .dshsh-tank-water{background:linear-gradient(180deg,color-mix(in srgb,var(--dshsh-err) 72%,transparent),var(--dshsh-err))}
.dshsh-tank-deep{position:absolute;inset:0;overflow:hidden}
.dshsh-wave{position:absolute;left:0;top:-6px;width:200%;height:7px;background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 120 8' preserveAspectRatio='none'%3E%3Cpath d='M0 4 Q15 0 30 4 T60 4 T90 4 T120 4 V8 H0Z' fill='rgba(255,255,255,.45)'/%3E%3C/svg%3E") repeat-x;background-size:60px 7px;animation:dshsh-wave 5.5s linear infinite}
.dshsh-wave.w2{top:-4px;opacity:.45;animation-duration:8.5s;animation-direction:reverse}
.dshsh-bubble{position:absolute;bottom:-8px;width:5px;height:5px;border-radius:50%;background:rgba(255,255,255,.55);opacity:0;animation:dshsh-bubble 7s ease-in infinite}
.dshsh-bubble.b1{left:14%;animation-delay:0s}
.dshsh-bubble.b2{left:32%;width:3px;height:3px;animation-delay:2.2s;animation-duration:9s}
.dshsh-bubble.b3{left:55%;animation-delay:4.1s}
.dshsh-bubble.b4{left:71%;width:7px;height:7px;animation-delay:1.3s;animation-duration:8s}
.dshsh-bubble.b5{left:86%;width:4px;height:4px;animation-delay:5.4s;animation-duration:10s}
.dshsh-fish{position:absolute;left:-34px;width:26px;height:13px;animation:dshsh-swim 12s linear infinite;will-change:transform;filter:drop-shadow(0 1px 2px rgb(0 0 0 / 18%))}
.dshsh-fish.f1{bottom:14px}
.dshsh-fish.f1 svg,.dshsh-fish.f3 svg{transform:scaleX(-1)}
.dshsh-fish.f2{bottom:44px;animation-duration:16s;animation-delay:-7s;animation-name:dshsh-swim-reverse}
.dshsh-fish.f3{bottom:68px;width:19px;height:10px;animation-duration:9.5s;animation-delay:-3.5s}
.dshsh-fish svg{display:block;width:100%;height:100%;fill:rgba(255,255,255,.84)}
.dshsh-tank-rays{position:absolute;inset:-30% -12%;pointer-events:none;opacity:.5;background:repeating-linear-gradient(104deg,rgb(255 255 255 / 7%) 0 9px,transparent 9px 30px);mix-blend-mode:soft-light;animation:dshsh-rays 11s ease-in-out infinite alternate}
.dshsh-tank-shine{position:absolute;inset:0;pointer-events:none;background:linear-gradient(196deg,rgb(255 255 255 / 13%) 0%,transparent 32%)}
.dshsh-tank-glass{position:absolute;inset:0;pointer-events:none;border-radius:14px;box-shadow:inset 0 0 0 1px rgba(255,255,255,.16),inset 0 18px 32px rgba(255,255,255,.06),inset 0 -12px 24px rgba(0,0,0,.10)}
.dshsh-tank[data-motion="off"] *{animation-play-state:paused!important}
@keyframes dshsh-wave{to{transform:translateX(60px)}}
@keyframes dshsh-bubble{0%{transform:translateY(0);opacity:0}12%{opacity:.75}100%{transform:translateY(-104px);opacity:0}}
@keyframes dshsh-swim{0%{transform:translateX(0)}100%{transform:translateX(320px)}}
@keyframes dshsh-swim-reverse{0%{transform:translateX(320px)}100%{transform:translateX(0)}}
@keyframes dshsh-rays{from{transform:translateX(-14px) rotate(-.4deg)}to{transform:translateX(14px) rotate(.4deg)}}
@keyframes dshsh-drift{from{transform:translate3d(0,0,0) scale(1)}to{transform:translate3d(-18px,10px,0) scale(1.08)}}
@keyframes dshsh-rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
@keyframes dshsh-pop{from{opacity:0;transform:translateY(10px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}
@keyframes dshsh-fade{from{opacity:0}to{opacity:1}}
@keyframes dshsh-slide{0%{transform:translateX(-110%)}55%{transform:translateX(90%)}100%{transform:translateX(270%)}}
@keyframes dshsh-shimmer{0%{transform:translateX(-100%)}100%{transform:translateX(230%)}}
@keyframes dshsh-spin{to{transform:rotate(360deg)}}
@keyframes dshsh-pulse{0%,100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--dshsh-brand) 26%,transparent)}50%{box-shadow:0 0 0 5px transparent}}
@media (max-width:720px){
.dshsh-root{gap:13px}
.dshsh-hero{padding:18px;flex-direction:column;gap:14px;border-radius:18px}
.dshsh-hero-actions{align-self:flex-start}
.dshsh-title{font-size:21px}
.dshsh-tabs{width:100%;align-self:stretch;border-radius:12px}
.dshsh-tab{flex:1;padding:9px 9px}
.dshsh-card{padding:14px;border-radius:16px}
.dshsh-grid-2{grid-template-columns:1fr}
.dshsh-field{flex-direction:column;gap:8px}
.dshsh-switch{align-self:flex-start}
.dshsh-dialog-head,.dshsh-dialog-body,.dshsh-dialog-foot{padding-left:16px;padding-right:16px}
.dshsh-dialog-title{font-size:16px}
.dshsh-progress-top{flex-direction:column;align-items:stretch}
.dshsh-tank{width:100%;height:76px}
.dshsh-fish{animation-name:dshsh-swim}
.dshsh-fish.f2{animation-name:dshsh-swim-reverse}
}
@media (prefers-reduced-motion:reduce){
.dshsh-root *,.dshsh-root *::before,.dshsh-root *::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}
.dshsh-wave,.dshsh-bubble,.dshsh-fish,.dshsh-tank-rays,.dshsh-hero::before,.dshsh-hero::after{animation:none!important}
.dshsh-bubble{display:none}
.dshsh-bar.is-indeterminate .dshsh-bar-fill{animation:none;width:100%;opacity:.45}
.dshsh-bar-fill::after{animation:none;opacity:.35}
.dshsh-scrim{backdrop-filter:none}
}
`;

    function Btn(props) {
      const { kind = '', size = '', icon, busy = false, className = '', children, disabled, ...rest } = props;
      return h('button', {
        type: 'button',
        ...rest,
        className: cx('dshsh-btn', kind ? 'dshsh-btn-' + kind : '', size === 'sm' ? 'dshsh-btn-sm' : '', className),
        disabled: disabled === true || busy,
        'aria-busy': busy || undefined,
      },
      busy ? h('span', { className: 'dshsh-spinner', 'aria-hidden': 'true' }) : (icon ? h(Icon, { name: icon, size: 15 }) : null),
      children);
    }

    function CardHead({ step, icon, title, hint }) {
      return h('div', { className: 'dshsh-card-head' },
        step !== undefined ? h('span', { className: 'dshsh-step' }, String(step)) : (icon ? h('span', { className: 'dshsh-head-icon' }, h(Icon, { name: icon, size: 18 })) : null),
        h('div', { className: 'dshsh-grow' },
          h('div', { className: 'dshsh-step-title' }, title),
          hint ? h('div', { className: 'dshsh-step-sub' }, hint) : null));
    }

    function Callout({ tone = 'info', icon, children }) {
      return h('div', { className: cx('dshsh-callout', 'dshsh-callout-' + tone) },
        icon ? h(Icon, { name: icon, size: 16 }) : null,
        h('div', { className: 'dshsh-grow' }, children));
    }

    function Dialog({ open, onClose, title, subtitle, icon, children, footer }) {
      const dialogRef = useRef(null);
      const closeRef = useRef(onClose);
      closeRef.current = onClose;
      useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined;
        const previous = document.activeElement;
        const timer = setTimeout(() => { try { dialogRef.current?.focus?.(); } catch { /* 忽略 */ } }, 0);
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            closeRef.current?.();
          }
        };
        document.addEventListener('keydown', onKey);
        return () => {
          clearTimeout(timer);
          document.removeEventListener('keydown', onKey);
          try { previous?.focus?.(); } catch { /* 忽略 */ }
        };
      }, [open]);
      if (!open) return null;
      const close = () => closeRef.current?.();
      const panel = h('div', { className: 'dshsh-scrim', onMouseDown: (event) => { if (event.target === event.currentTarget) close(); } },
        h('div', {
          className: 'dshsh-dialog',
          ref: dialogRef,
          tabIndex: -1,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': title,
          onMouseDown: (event) => event.stopPropagation(),
        },
        h('div', { className: 'dshsh-dialog-head' },
          icon ? h('span', { className: 'dshsh-dialog-icon' }, h(Icon, { name: icon, size: 20 })) : null,
          h('div', { className: 'dshsh-grow' },
            h('div', { className: 'dshsh-dialog-title' }, title),
            subtitle ? h('div', { className: 'dshsh-dialog-sub' }, subtitle) : null),
          h('button', { type: 'button', className: 'dshsh-icon-btn dshsh-dialog-close', onClick: close, 'aria-label': L('关闭', 'Close'), title: L('关闭', 'Close') }, h(Icon, { name: 'x', size: 18 }))),
        h('div', { className: 'dshsh-dialog-body' }, children),
        footer ? h('div', { className: 'dshsh-dialog-foot' }, footer) : null));
      if (typeof document !== 'undefined' && ReactDOM?.createPortal) return ReactDOM.createPortal(panel, document.body);
      return panel;
    }

    function GuideDialog({ open, firstRun, onClose, onOpen, primarySection }) {
      const location = primarySection
        ? L('设置 → 聊天记录迁移', 'Settings → Chat history migration')
        : L('设置 → 插件 → 聊天记录迁移', 'Settings → Plugins → Chat history migration');
      const steps = [
        { n: '1', icon: 'settings', title: L('找到插件', 'Find the plugin'), text: L('打开 DSH 设置，在左侧找到「聊天记录迁移」。如果你的设置页把插件收在标签里，就从插件标签打开。', 'Open DSH Settings and find Chat history migration on the left. If your build groups plugins under a tab, open it from Plugins.') },
        { n: '2', icon: 'upload', title: L('导入聊天记录', 'Import chats'), text: L('在「导入」里选择 DeepSeek 导出的 zip，勾选要导入的会话，再点导入。', 'In Import, choose the zip exported from DeepSeek, tick the chats, then press Import.') },
        { n: '3', icon: 'history', title: L('看进度', 'Watch progress'), text: L('导入或导出开始后，侧栏底部会显示进度。完成后回到会话列表就能看到导入的会话。', 'When an import or export starts, progress appears at the bottom of the sidebar. Finished imports show up in the session list.') },
      ];
      const footer = firstRun
        ? [
            h(Btn, { key: 'later', kind: 'ghost', onClick: onClose }, L('先看看', 'Look around')),
            primarySection && onOpen
              ? h(Btn, { key: 'open', kind: 'primary', onClick: onOpen }, L('打开聊天记录迁移', 'Open chat history migration'))
              : h(Btn, { key: 'ok', kind: 'primary', onClick: onClose }, L('知道了', 'Got it')),
          ]
        : [h(Btn, { key: 'ok', kind: 'primary', onClick: onClose }, L('知道了', 'Got it'))];
      return h(Dialog, {
        open,
        onClose,
        title: firstRun ? L('欢迎使用聊天记录迁移', 'Welcome to chat history migration') : TITLE,
        subtitle: L('三步找到入口并完成第一次导入。', 'Three steps to find it and import your first archive.'),
        icon: 'book',
        footer,
      },
      h('div', { className: 'dshsh-guide-path' },
        h(Icon, { name: 'settings', size: 15 }),
        h('span', null, location)),
      h('div', { className: 'dshsh-guide-steps' },
        ...steps.map((step) => h('div', { key: step.n, className: 'dshsh-guide-step' },
          h('span', { className: 'dshsh-guide-num' }, step.n),
          h('div', { className: 'dshsh-grow' },
            h('div', { className: 'dshsh-guide-step-title' }, h(Icon, { name: step.icon, size: 15 }), step.title),
            h('p', { className: 'dshsh-guide-step-text' }, step.text))))),
      h('div', { style: { marginTop: 14 } },
        h(Callout, { tone: 'info', icon: 'refresh' },
          L('插件更新在「设置」里。点更新后会出现进度条，安装完需要重启 DSH 才会加载新界面。', 'Plugin updates live in Settings. After you press Update, a progress bar appears. Restart DSH to load the new interface.'))));
    }

    function OnboardingGate(props) {
      const { complete, openSection, explicit, primarySection = true } = props;
      const [visible, setVisible] = useState(() => explicit === true || readGuideAck() !== GUIDE_VERSION);
      const doneRef = useRef(false);
      const finish = useCallback(() => {
        if (doneRef.current) return;
        doneRef.current = true;
        try { complete?.(); } catch { /* 协调器已经卸载 */ }
      }, [complete]);
      useEffect(() => {
        if (!visible) finish();
      }, [visible, finish]);
      if (!visible) return null;
      const close = () => { writeGuideAck(); finish(); setVisible(false); };
      const open = () => {
        writeGuideAck();
        finish();
        setVisible(false);
        if (primarySection) {
          try { openSection?.('dsh-session-history'); } catch { /* 入口不在设置页时只关闭 */ }
        }
      };
      return h(GuideDialog, { open: true, firstRun: true, onClose: close, onOpen: open, primarySection });
    }

    const UPDATE_STAGES = [
      { id: 'checking', label: L('检查版本', 'Check') },
      { id: 'downloading', label: L('下载', 'Download') },
      { id: 'verifying', label: L('校验', 'Verify') },
      { id: 'installing', label: L('安装', 'Install') },
    ];
    const UPDATE_TITLES = {
      checking: L('正在检查新版本', 'Checking for the new version'),
      downloading: L('正在下载安装包', 'Downloading the package'),
      verifying: L('正在校验安装包', 'Verifying the package'),
      installing: L('正在安装，请稍候', 'Installing, please wait'),
    };

    function UpdateProgress({ state }) {
      const stage = state?.stage ?? 'checking';
      const active = UPDATE_STAGES.findIndex((item) => item.id === stage);
      const determinate = stage === 'downloading' && Number.isFinite(state?.percent);
      const pct = determinate ? Math.max(0, Math.min(100, Math.round(state.percent))) : null;
      const title = UPDATE_TITLES[stage] ?? L('正在更新', 'Updating');
      const detail = stage === 'downloading' && state?.total
        ? fmtSize(state.loaded ?? 0) + ' / ' + fmtSize(state.total)
        : '';
      const tone = stage === 'error' ? 'error' : stage === 'done' ? 'ok' : 'busy';
      return h('div', { className: 'dshsh-progress', 'aria-live': 'polite' },
        h('div', { className: 'dshsh-progress-head' },
          h('span', { className: 'dshsh-progress-title' }, title),
          h('span', { className: 'dshsh-progress-pct' }, determinate ? pct + '%' : detail)),
        h('div', { className: 'dshsh-progress-top' },
          h('div', { className: 'dshsh-progress-top-copy' },
            h('div', { className: 'dshsh-stages' },
              ...UPDATE_STAGES.map((item, index) => h('div', {
                key: item.id,
                className: cx('dshsh-stage', index < active ? 'is-done' : '', index === active ? 'is-active' : ''),
              },
              h('span', { className: 'dshsh-stage-dot' }),
              h('span', null, item.label)))),
            h('div', {
              className: cx('dshsh-bar', determinate ? '' : 'is-indeterminate'),
              role: 'progressbar',
              'aria-label': title,
              'aria-valuemin': 0,
              'aria-valuemax': 100,
              'aria-valuenow': determinate ? pct : undefined,
              'aria-valuetext': title,
            }, h('div', {
              className: 'dshsh-bar-fill',
              style: determinate ? { width: pct + '%' } : undefined,
            }))),
          h(Tank, { pct: determinate ? pct : 42, tone, label: title })));
    }

    function UpdatePanel({ version }) {
      const [updateState, setUpdateState] = useState(null);
      const [view, setView] = useState(null);
      const [busy, setBusy] = useState(false);
      const [checking, setChecking] = useState(false);
      const [checkMsg, setCheckMsg] = useState('');
      const [checkError, setCheckError] = useState(false);
      const [error, setError] = useState('');
      const [confirmForce, setConfirmForce] = useState(false);
      const [polling, setPolling] = useState(false);

      useEffect(() => {
        let alive = true;
        getJson(API.updateStatus, { cache: 'no-store' }).then((d) => {
          if (!alive) return;
          const state = d.state;
          if (!state) return;
          if (state.running) {
            setView(state);
            setBusy(true);
            setPolling(true);
          } else if (state.stage === 'done' && state.result) {
            setView(state);
            setUpdateState((prev) => ({ ...(prev ?? {}), latest: state.target, restartRequired: true }));
          }
        }).catch(() => {});
        return () => { alive = false; };
      }, []);

      useEffect(() => {
        if (!polling) return undefined;
        let alive = true;
        let timer = null;
        let failures = 0;
        const tick = async () => {
          try {
            const d = await getJson(API.updateStatus, { cache: 'no-store' });
            if (!alive) return;
            failures = 0;
            const state = d.state;
            if (state) {
              setView(state);
              if (state.stage === 'done') {
                setUpdateState((prev) => ({ ...(prev ?? {}), latest: state.target, restartRequired: true }));
                setBusy(false);
                setPolling(false);
                return;
              }
              if (state.stage === 'error') {
                setError(state.error || L('更新失败', 'Update failed'));
                setBusy(false);
                setPolling(false);
                return;
              }
            }
          } catch {
            failures += 1;
            if (failures >= 3) {
              setPolling(false);
              return;
            }
          }
          if (alive) timer = setTimeout(tick, 400);
        };
        timer = setTimeout(tick, 350);
        return () => { alive = false; if (timer) clearTimeout(timer); };
      }, [polling]);

      const check = async () => {
        setChecking(true);
        setCheckMsg('');
        setCheckError(false);
        setError('');
        setView((prev) => (prev?.stage === 'error' ? null : prev));
        try {
          const d = await getJson(API.update);
          setUpdateState((prev) => ({ ...(prev ?? {}), ...d }));
          if (!d.ok) {
            setCheckError(true);
            setCheckMsg(d.error ?? L('检查失败', 'Check failed'));
          } else {
            setCheckMsg(d.newer
              ? L('发现新版本 ' + d.latest, 'Found ' + d.latest)
              : L('已经是最新版本', 'Up to date'));
          }
        } catch (e) {
          setCheckError(true);
          setCheckMsg(e.message);
        } finally {
          setChecking(false);
        }
      };

      const runApply = async (force) => {
        setBusy(true);
        setError('');
        setCheckMsg('');
        setCheckError(false);
        setConfirmForce(false);
        setView({ running: true, stage: 'checking', target: updateState?.latest ?? '', loaded: 0, total: null, percent: null, error: '', result: null });
        setPolling(true);
        try {
          let result = await postJsonRaw(API.updateApply, force ? { force: true } : {});
          let d = result.data;
          if (d.ok === false && d.linked && !force) {
            setBusy(false);
            setPolling(false);
            setView(null);
            setConfirmForce(true);
            return;
          }
          if (d.busy === true) {
            if (d.state) setView(d.state);
            setError('');
            setBusy(true);
            setPolling(true);
            return;
          }
          if (d.ok) {
            setView({ running: false, stage: 'done', target: d.to, loaded: d.bytes ?? 0, total: d.bytes ?? 0, percent: 100, error: '', result: d });
            setUpdateState((prev) => ({ ...(prev ?? {}), latest: d.to, restartRequired: true }));
            setBusy(false);
            setPolling(false);
          } else {
            setError((d.error ?? L('更新失败', 'Update failed')) + (d.output ? ' ' + String(d.output).slice(0, 160) : ''));
            setView({ running: false, stage: 'error', target: updateState?.latest ?? '', loaded: 0, total: null, percent: null, error: d.error ?? '', result: null });
            setBusy(false);
            setPolling(false);
          }
        } catch (e) {
          try {
            const status = await getJson(API.updateStatus, { cache: 'no-store' });
            const state = status.state;
            if (state?.running) {
              setView(state);
              return;
            }
            if (state?.stage === 'done') {
              setView(state);
              setUpdateState((prev) => ({ ...(prev ?? {}), latest: state.target, restartRequired: true }));
              setBusy(false);
              setPolling(false);
              return;
            }
            if (state?.stage === 'error') {
              setError(state.error || e.message);
              setView(state);
              setBusy(false);
              setPolling(false);
              return;
            }
          } catch { /* 再退回请求错误 */ }
          setError(e.message);
          setBusy(false);
          setPolling(false);
        }
      };

      const restartRequired = updateState?.restartRequired === true || view?.stage === 'done';
      const latest = updateState?.latest || view?.target || '';
      const showUpdate = updateState?.newer === true && !restartRequired;
      const progressVisible = busy || (view && (view.stage === 'checking' || view.stage === 'downloading' || view.stage === 'verifying' || view.stage === 'installing'));
      const doneTo = view?.target || view?.result?.to || updateState?.latest || '';
      const shownError = error || (view?.stage === 'error' ? view.error : '');

      return h('div', { className: 'dshsh-stack' },
        h('section', { className: 'dshsh-card dshsh-update-card' },
          h('div', { className: 'dshsh-row dshsh-row-between' },
            h(CardHead, { icon: 'refresh', title: L('插件更新', 'Plugin update'), hint: L('更新在后台下载并安装，装完后需要重启 DSH。', 'Updates download and install in the background; restart DSH when it finishes.') }),
            latest ? h('span', { className: 'dshsh-tag' }, L('最新 ', 'Latest ') + 'v' + latest) : null),
          h('div', { className: 'dshsh-hint' }, L('当前版本 ', 'Current version ') + 'v' + (version || '?')),
          h('div', { className: 'dshsh-row' },
            h(Btn, { size: 'sm', icon: 'refresh', busy: checking, disabled: busy || restartRequired, onClick: check }, checking ? L('检查中', 'Checking') : L('检查更新', 'Check')),
            showUpdate
              ? h(Btn, { size: 'sm', kind: 'primary', icon: 'download', busy: busy, disabled: checking, onClick: () => runApply(false) }, busy ? L('更新中', 'Updating') : L('更新到新版', 'Update'))
              : null),
          checkMsg ? h('div', { className: cx('dshsh-hint', checkError ? 'dshsh-error-text' : '') }, checkMsg) : null,
          progressVisible ? h(UpdateProgress, { state: view ?? { stage: 'checking', target: latest } }) : null,
          view?.stage === 'done'
            ? h(Callout, { tone: 'success', icon: 'check' },
              L('已更新到 v' + doneTo + '，重启 DSH 后生效。', 'Updated to v' + doneTo + '. Restart DSH to apply.'))
            : null,
          shownError
            ? h(Callout, { tone: 'error', icon: 'alert' }, shownError)
            : null),
        confirmForce
          ? h(Dialog, {
              open: true,
              onClose: () => setConfirmForce(false),
              title: L('覆盖本地开发链接？', 'Replace the local development link?'),
              subtitle: L('当前是本地开发链接，更新会覆盖成打包版本。', 'This is a local development link. Updating replaces it with the packaged build.'),
              icon: 'alert',
              footer: [
                h(Btn, { key: 'cancel', kind: 'ghost', onClick: () => setConfirmForce(false) }, L('取消', 'Cancel')),
                h(Btn, { key: 'continue', kind: 'primary', onClick: () => runApply(true) }, L('继续更新', 'Continue')),
              ],
            },
            h('div', { className: 'dshsh-hint' }, L('确认后会重新下载并安装当前发布版。安装完需要重启 DSH。', 'After you confirm, the current release is downloaded and installed. Restart DSH when it finishes.')))
          : null);
    }

    function useSessionPage(rows, onlyImported = false) {
      const [query, setQuery] = useState('');
      const [page, setPage] = useState(0);
      const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q && !onlyImported) return rows;
        return rows.filter(r => (!onlyImported || r.imported) && (!q || (r.title ?? '').toLowerCase().includes(q)));
      }, [rows, query, onlyImported]);
      const size = 60;
      const pages = Math.ceil(filtered.length / size);
      const pageRows = filtered.slice(page * size, (page + 1) * size);
      const search = e => { setQuery(e.target.value); setPage(0); };
      const pager = pages > 1 ? h('div', { className: 'dshsh-row' },
        h(Btn, { size: 'sm', icon: 'chevronLeft', disabled: page === 0, onClick: () => setPage(Math.max(0, page - 1)) }, L('上一页', 'Prev')),
        h('span', { className: 'dshsh-label' }, (page + 1) + ' / ' + pages),
        h(Btn, { size: 'sm', disabled: page + 1 >= pages, onClick: () => setPage(Math.min(pages - 1, page + 1)) }, L('下一页', 'Next'))) : null;
      return { query, search, filtered, pageRows, pager, setPage };
    }

    // 侧栏和导入页共享轮询，慢请求不重叠，空闲时不重复渲染。
    const listeners = new Set();
    let timer, polling = false, lastStatus = null;
    async function pollTask() {
      if (polling) return;
      polling = true;
      try {
        const { status } = await getJson(API.status);
        if (!status || (!status.running && !lastStatus?.running && status.finishedAt === lastStatus?.finishedAt)) return;
        lastStatus = status;
        for (const notify of listeners) notify(status);
      } catch { /* 下次重试 */ }
      finally { polling = false; }
    }

    function useTaskStatus() {
      const [status, setStatus] = useState(lastStatus);
      useEffect(() => {
        listeners.add(setStatus);
        pollTask();
        if (listeners.size === 1) timer = setInterval(pollTask, 1200);
        return () => {
          listeners.delete(setStatus);
          if (!listeners.size) clearInterval(timer);
        };
      }, []);
      return status;
    }

    function taskPercent(status) {
      const processed = status.done + (status.skipped ?? 0) + (status.failed ?? 0);
      return status.total > 0 ? Math.min(100, Math.round(processed * 100 / status.total)) : 0;
    }

    // 迁移进度舱：水面对应真实百分比，气泡、游鱼和光束来自 dsh-our-free-model 的鱼缸动效。
    // 鱼缸原实现是 MIT，版权 Ebony-Vinyl；这里只保留和进度有关的装饰，不引入新依赖。
    function Tank({ pct, tone = 'busy', label }) {
      const [visible, setVisible] = useState(true);
      const tankRef = useRef(null);
      useEffect(() => {
        if (typeof IntersectionObserver !== 'function' || !tankRef.current) return undefined;
        const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)));
        observer.observe(tankRef.current);
        return () => observer.disconnect();
      }, []);
      if (pct === null || pct === undefined) return null;
      const value = Math.max(0, Math.min(100, Math.round(pct)));
      const fish = ['f1', 'f2', 'f3'].map(name => h('i', { className: 'dshsh-fish ' + name, key: name },
        h('svg', { viewBox: '0 0 24 14' }, h('path', { d: 'M1 7c2.5-3.5 7-5 11-3.2L18.5 1v12L12 10.2C8 12 3.5 10.5 1 7zm16.4 0l5.1-3.4v6.8L17.4 7zM8.4 5.6a1 1 0 11-2 0 1 1 0 012 0z' }))));
      const bubbles = ['b1', 'b2', 'b3', 'b4', 'b5'].map(name => h('i', { className: 'dshsh-bubble ' + name, key: name }));
      return h('div', {
        className: cx('dshsh-tank', tone === 'ok' ? 'is-ok' : tone === 'error' ? 'is-error' : ''),
        ref: tankRef,
        'data-motion': visible ? 'on' : 'off',
        role: 'img',
        'aria-label': label ?? (value + '%'),
        style: { '--lvl': value + '%' },
      },
      h('div', { className: 'dshsh-tank-water' },
        h('div', { className: 'dshsh-tank-deep' }, ...bubbles, ...fish),
        h('i', { className: 'dshsh-wave w2' }),
        h('i', { className: 'dshsh-wave w1' })),
      h('i', { className: 'dshsh-tank-rays' }),
      h('i', { className: 'dshsh-tank-shine' }),
      h('div', { className: 'dshsh-tank-glass' }));
    }

    function ProgressBar({ status }) {
      if (!status?.running) return null;
      const pct = taskPercent(status);
      const exporting = status.kind === 'export';
      const title = exporting ? L('正在导出', 'Exporting') : L('正在导入', 'Importing');
      const label = exporting ? L('导出进度', 'Export progress') : L('导入进度', 'Import progress');
      const tankPct = status.total > 0 ? pct : 38;
      return h('div', { className: 'dshsh-progress', 'aria-live': 'polite' },
        h('div', { className: 'dshsh-progress-head' },
          h('span', { className: 'dshsh-progress-title' }, title),
          h('span', { className: 'dshsh-progress-pct' }, status.total > 0 ? pct + '%' : L('处理中', 'Working'))),
        h('div', { className: 'dshsh-progress-top' },
          h('div', { className: 'dshsh-progress-top-copy' },
            h('div', { className: 'dshsh-row' },
              h('span', { className: 'dshsh-label' }, status.done + ' / ' + status.total),
              status.skipped ? h('span', { className: 'dshsh-label' }, L('跳过 ' + status.skipped, 'Skipped ' + status.skipped)) : null,
              status.failed ? h('span', { className: 'dshsh-label dshsh-error-text' }, L('失败 ' + status.failed, 'Failed ' + status.failed)) : null),
            h('div', { className: cx('dshsh-bar', status.total > 0 ? '' : 'is-indeterminate'), role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': status.total > 0 ? pct : undefined, 'aria-label': label },
              h('div', { className: 'dshsh-bar-fill', style: status.total > 0 ? { width: pct + '%' } : undefined })),
            status.currentTitle ? h('div', { className: 'dshsh-hint dshsh-path' }, status.currentTitle) : null),
          h(Tank, { pct: tankPct, tone: status.failed ? 'error' : 'busy', label: title + ' ' + (status.total > 0 ? pct + '%' : '') })));
    }

    // 导入段
    function ImportPanel() {
      const [zips, setZips] = useState([]);
      const [zipPath, setZipPath] = useState('');
      const [rows, setRows] = useState([]);
      const [picked, setPicked] = useState(() => new Set());
      const { query, search, filtered, pageRows, pager, setPage } = useSessionPage(rows);
      const status = useTaskStatus();
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [result, setResult] = useState(null);
      const [withImages, setWithImages] = useState(true);
      const [withToolCalls, setWithToolCalls] = useState(true);
      const [imagesAvailable, setImagesAvailable] = useState(true);
      const [presetId, setPresetId] = useState('');
      const [modes, setModes] = useState([]);
      const [workspaces, setWorkspaces] = useState([]);
      const [workspacePath, setWorkspacePath] = useState(() => readPref());
      const [customPath, setCustomPath] = useState('');

      useEffect(() => {
        getJson(API.scan).then((d) => {
          setZips(d.zips ?? []);
          if ((d.zips ?? []).length > 0) setZipPath(d.zips[0].path);
        }).catch(() => {});
        getJson(API.workspaces).then((d) => {
          const list = d.workspaces ?? [];
          setWorkspaces(list);
          setWorkspacePath((prev) => (prev !== '' && list.some((w) => w.path === prev) ? prev : (list[0]?.path ?? '')));
        }).catch(() => {});
        getJson(API.settings).then((d) => {
          const c = d.config ?? {};
          const canImages = d.caps?.imagesAvailable !== false;
          setImagesAvailable(canImages);
          setWithImages(canImages && c.images !== false);
          setWithToolCalls(c.toolCalls !== false);
        }).catch(() => {});
      }, []);

      const loadCatalog = useCallback(async (p) => {
        setBusy(true); setError(''); setResult(null);
        try {
          const d = await postJson(API.catalog, { zipPath: p });
          const got = d.rows ?? [];
          setRows(got);
          setPicked(new Set());
          setPage(0);
          setModes(d.modes ?? []);
          setPresetId(got[0]?.kind === 'exchange'
            ? (d.defaults?.exchange ?? '')
            : (d.defaults?.deepseek ?? ''));
        } catch (e) { setError(e.message); }
        finally { setBusy(false); }
      }, []);

      // 只显示本次挂载后发起的导入；切换文件后不反复弹出旧结果。
      const mountedAt = useMemo(() => Date.now(), []);
      useEffect(() => {
        if (status?.kind === 'import' && !status.running && status.finishedAt && status.startedAt >= mountedAt) {
          setResult(status);
        }
      }, [status, mountedAt]);

      const toggle = (id) => {
        setPicked((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id); else next.add(id);
          return next;
        });
      };

      const start = async () => {
        setError(''); setResult(null);
        try {
          await postJson(API.import, {
            zipPath, ids: [...picked], withImages, withToolCalls,
            ...(presetId ? { presetId } : {}),
            ...(workspacePath ? { workspacePath } : {}),
          });
          pollTask();
        } catch (e) { setError(e.message); }
      };

      const isPluginPack = rows.length > 0 && rows[0]?.kind === 'exchange';
      const running = status?.running === true && status.kind === 'import';

      const [dragging, setDragging] = useState(false);
      const [uploading, setUploading] = useState(false);

      const handleFile = async (file) => {
        if (!file) return;
        if (!/\.zip$/i.test(file.name)) { setError(L('请选择 zip 文件', 'Pick a .zip file')); return; }
        setError(''); setUploading(true); setResult(null);
        try {
          const res = await fetch(apiUrl(API.upload + '?name=' + encodeURIComponent(file.name)), {
            method: 'POST',
            headers: { 'content-type': 'application/zip' },
            body: file,
          });
          const data = await res.json().catch(() => ({ ok: false, error: '上传失败（' + res.status + '）' }));
          if (!data.ok) throw new Error(data.error ?? '上传失败');
          setZipPath(data.path);
          await loadCatalog(data.path);
        } catch (e) { setError(e.message); }
        finally { setUploading(false); }
      };

      const optionRow = (label, hint, checked, onChange, disabled) => h('div', { className: 'dshsh-field' },
        h('div', { className: 'dshsh-field-copy' },
          h('div', { className: 'dshsh-field-title' }, label),
          h('div', { className: 'dshsh-field-hint' }, hint)),
        h('input', {
          type: 'checkbox', className: 'dshsh-switch', role: 'switch',
          checked, disabled,
          onChange: (e) => onChange(e.target.checked),
        }));

      return h('div', { className: 'dshsh-panel' },
        h('section', { className: 'dshsh-card' },
          h(CardHead, { step: 1, title: L('选择聊天记录包', 'Pick the chat archive'), hint: L('支持 DeepSeek 官方导出包和本插件导出的旧包。', 'DeepSeek exports and archives made by this plugin are supported.') }),
          h('div', {
            className: cx('dshsh-dropzone', dragging ? 'is-drag' : ''),
            onDragOver: (e) => { e.preventDefault(); setDragging(true); },
            onDragLeave: () => setDragging(false),
            onDrop: (e) => {
              e.preventDefault(); setDragging(false);
              const file = e.dataTransfer?.files?.[0];
              handleFile(file);
            },
          },
          h('span', { className: 'dshsh-drop-icon' }, h(Icon, { name: 'upload', size: 26 })),
          h('div', { className: 'dshsh-drop-title' }, uploading ? L('正在上传，别关页面', 'Uploading, keep this page open') : L('把聊天记录压缩包拖到这里', 'Drop the chat export here')),
          h('div', { className: 'dshsh-hint' }, L('也可以点下面的按钮选文件。', 'Or pick a file below.')),
          h('label', { className: cx('dshsh-btn dshsh-btn-primary', uploading || busy ? 'is-disabled' : '') },
            L('选择文件', 'Choose file'),
            h('input', {
              type: 'file', accept: '.zip,application/zip', className: 'dshsh-sr',
              disabled: uploading || busy,
              onChange: (e) => handleFile(e.target.files?.[0]),
            })),
          uploading ? h('div', { className: 'dshsh-bar is-indeterminate dshsh-upload-bar' }, h('div', { className: 'dshsh-bar-fill' })) : null),
          zips.length > 0 && rows.length === 0 ? h('div', { className: 'dshsh-stack' },
            h('div', { className: 'dshsh-label' }, L('本机找到的包', 'Found on this device')),
            ...zips.slice(0, 4).map((z) => h(Btn, {
              key: z.path, size: 'sm', icon: 'package', disabled: busy,
              onClick: () => { setZipPath(z.path); loadCatalog(z.path); },
            }, z.name + '（' + fmtSize(z.size) + '）'))) : null,
          h('details', { className: 'dshsh-details' },
            h('summary', null, L('文件已经在设备上，直接填路径', 'The file is already here, enter its path')),
            h('div', { className: 'dshsh-row' },
              h('input', {
                className: 'dshsh-input', value: zipPath, placeholder: L('zip 文件的完整路径', 'Full path to the zip file'),
                onChange: (e) => setZipPath(e.target.value),
              }),
              h(Btn, { size: 'sm', disabled: busy || zipPath === '', onClick: () => { setZipPath(zipPath); loadCatalog(zipPath); } }, busy ? L('读取中', 'Reading') : L('读取', 'Read'))))),
        rows.length === 0 && !uploading ? h('div', { className: 'dshsh-empty-state' },
          h('span', { className: 'dshsh-empty-icon' }, h(Icon, { name: 'book', size: 21 })),
          h('div', { className: 'dshsh-hint' }, L('选好压缩包后，这里会列出里面有哪些对话。第一次用？点右上角的「使用指南」。', 'After you pick a file, its conversations appear here. First time? Open the Guide button in the top right.'))) : null,
        error ? h(Callout, { tone: 'error', icon: 'alert' }, error) : null,
        rows.length > 0 ? h('section', { className: 'dshsh-card' },
          h(CardHead, { step: 2, title: L('选择要导入的会话', 'Pick conversations'), hint: L('勾选后点下一步，导入时会保留原始时间、思考和工具记录。', 'Tick the chats you want. Original times, reasoning and tool records are kept.') }),
          h('div', { className: 'dshsh-row' },
            h('div', { className: 'dshsh-grow' },
              h('input', { className: 'dshsh-input', value: query, placeholder: L('按标题搜索', 'Search by title'), onChange: search })),
            h('span', { className: 'dshsh-label' }, L('共 ' + filtered.length + ' 个', filtered.length + ' chats'))),
          h('div', { className: 'dshsh-row' },
            h(Btn, { size: 'sm', onClick: () => setPicked(new Set(filtered.map((r) => r.originId))) }, L('全选', 'Select all')),
            h(Btn, { size: 'sm', onClick: () => setPicked(new Set()) }, L('清空', 'Clear')),
            h(Btn, { size: 'sm', onClick: () => setPicked(new Set(rows.filter((r) => r.updatedAtMs > Date.now() - 30 * 864e5).map((r) => r.originId))) }, L('最近三十天', 'Last 30 days'))),
          h('div', { className: 'dshsh-list' },
            ...pageRows.map((r) => {
              const on = picked.has(r.originId);
              return h('label', { key: r.originId, className: cx('dshsh-item', on ? 'is-picked' : '') },
                h('input', { type: 'checkbox', className: 'dshsh-check', checked: on, onChange: () => toggle(r.originId) }),
                h('div', { className: 'dshsh-item-main' },
                  h('div', { className: 'dshsh-item-title' }, r.title || (L('未命名会话', 'Untitled session') + ' · ' + String(r.originId).slice(-8))),
                  h('div', { className: 'dshsh-item-meta' }, L(r.messageCount + ' 条消息', r.messageCount + ' messages') + (r.updatedAtMs ? ' · ' + fmtTime(r.updatedAtMs) : ''))),
                r.pinned ? h('span', { className: 'dshsh-tag dshsh-tag-warn' }, L('置顶', 'Pinned')) : null);
            })),
          pager) : null,
        rows.length > 0 ? h('section', { className: 'dshsh-card' },
          h(CardHead, { step: 3, title: L('导入设置', 'Import settings'), hint: L('选好目标工作区和导入后的模式。', 'Choose where the chats go and which mode to use after import.') }),
          h('div', { className: 'dshsh-grid-2' },
            h('div', { className: 'dshsh-stack' },
              h('span', { className: 'dshsh-label' }, L('导入到哪个工作区', 'Target workspace')),
              workspaces.length > 0 ? h('select', {
                className: 'dshsh-input',
                value: workspacePath,
                disabled: running,
                onChange: (e) => { setWorkspacePath(e.target.value); writePref(e.target.value); },
              }, ...workspaces.map((w) => h('option', { key: w.id, value: w.path },
                (w.title || w.path) + ' · ' + w.path + (w.sessionCount ? '（' + w.sessionCount + ' 个会话）' : '')))) : h('div', { className: 'dshsh-hint' }, L('读取工作区列表失败，导入会落在插件自己的目录里。', 'No workspace list; sessions stay in the plugin directory.')),
              h('div', { className: 'dshsh-row' },
                h('input', {
                  className: 'dshsh-input', value: customPath,
                  placeholder: L('或填一个已存在的绝对路径', 'Or an existing absolute path'),
                  onChange: (e) => setCustomPath(e.target.value),
                }),
                h(Btn, { size: 'sm', disabled: running || !isAbsPath(customPath.trim()), onClick: () => {
                  const p = customPath.trim();
                  if (!isAbsPath(p)) return;
                  setWorkspacePath(p); writePref(p); setCustomPath('');
                } }, L('用这个路径', 'Use path'))),
              h('div', { className: 'dshsh-hint' }, workspacePath
                ? L('导入的会话会出现在这个工作区下面。', 'Imported sessions appear under this workspace.')
                : L('还没选工作区，会话会留在插件自己的目录里。', 'No workspace chosen; sessions stay in the plugin directory.'))),
            h('div', { className: 'dshsh-stack' },
              h('span', { className: 'dshsh-label' }, L('导入后用什么模式', 'Mode after import')),
              h('div', { className: 'dshsh-choice-row' },
                ...(modes.length > 0 ? modes : [{ id: 'minimal', name: 'minimal' }]).map((m) => h(Btn, {
                  key: m.id, size: 'sm', kind: presetId === m.id ? 'primary' : '', title: m.description || m.id,
                  disabled: running,
                  onClick: () => setPresetId(m.id),
                }, m.name || m.id))),
              h('div', { className: 'dshsh-hint' }, isPluginPack
                ? L('旧版插件包默认 ptc。', 'Older plugin packages default to ptc.')
                : L('官方格式默认极简。', 'Official packages default to minimal.')))),
          h('div', { className: 'dshsh-stack dshsh-import-options' },
            h('span', { className: 'dshsh-label' }, L('附加内容', 'Extra content')),
            optionRow(
              L('导入图片', 'Import images'),
              imagesAvailable
                ? L('默认跟随设置。关闭后仅保留图片文件名；长边超过 2048 或文件大于 1.2 MB 时会压缩。', 'Uses your setting. Turn off to keep filenames only; images are compressed when the long edge exceeds 2048 or the file exceeds 1.2 MB.')
                : L('当前 DSH 没有附件存储，图片只能保留文件名。', 'This DSH has no attachment storage, so images keep filenames only.'),
              withImages,
              setWithImages,
              running || !imagesAvailable),
            optionRow(
              L('导入工具调用', 'Import tool calls'),
              L('把检索、打开、查找、图片搜索显示成工具调用卡片；关闭后按设置里的摘要显示。', 'Show search, open, find and image search as tool-call cards. Turn off to use the summary mode from settings.'),
              withToolCalls,
              setWithToolCalls,
              running))) : null,
        rows.length > 0 ? h('section', { className: 'dshsh-card' },
          h('div', { className: 'dshsh-row' },
            h(Btn, { kind: 'primary', icon: 'upload', busy: running, disabled: picked.size === 0, onClick: start },
              running ? L('导入中', 'Importing') : L('导入 ' + picked.size + ' 个会话', 'Import ' + picked.size + ' chats')),
            running ? h(Btn, { kind: 'ghost', onClick: () => postJson(API.cancel).catch(() => {}) }, L('取消', 'Cancel')) : null,
            !running && picked.size === 0 ? h('span', { className: 'dshsh-hint' }, L('先勾选会话', 'Pick chats first')) : null),
          running ? h(ProgressBar, { status }) : null,
          result ? h('div', { className: 'dshsh-stack' },
            h(Callout, { tone: result.failed ? 'warn' : 'success', icon: result.failed ? 'alert' : 'check' },
              L('完成 ' + result.done + ' 个', 'Done: ' + result.done)
              + (result.skipped ? L('，跳过 ' + result.skipped + ' 个', ', skipped ' + result.skipped) : '')
              + (result.failed ? L('，失败 ' + result.failed + ' 个', ', failed ' + result.failed) : '')
              + (result.images ? L('，导入图片 ' + result.images + ' 张', ', images ' + result.images) : '')
              + (result.savedBytes ? L('（压缩省下 ' + fmtSize(result.savedBytes) + '）', ' (saved ' + fmtSize(result.savedBytes) + ')') : '')
              + (result.imageFailures ? L('，图片失败 ' + result.imageFailures + ' 张', ', image failures ' + result.imageFailures) : '')
              + (result.toolCalls ? L('，导入工具调用 ' + result.toolCalls + ' 次', ', tool calls ' + result.toolCalls) : '')
              + (result.toolFailures ? L('，工具失败或未完成 ' + result.toolFailures + ' 次', ', tool failures ' + result.toolFailures) : '')),
            result.warnings?.length ? h('div', { className: 'dshsh-hint' },
              ...result.warnings.slice(0, 3).map((w, i) => h('div', { key: i }, w))) : null,
            result.errors?.length ? h('div', { className: 'dshsh-hint dshsh-error-text' },
              ...result.errors.slice(0, 5).map((e, i) => h('div', { key: i }, e.title + '：' + e.reason))) : null) : null) : null);
    }

    // 导出段
    function ExportPanel() {
      const [rows, setRows] = useState([]);
      const [picked, setPicked] = useState(() => new Set());
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [done, setDone] = useState(null);
      const [onlyImported, setOnlyImported] = useState(false);
      const { query, search, filtered, pageRows, pager, setPage } = useSessionPage(rows, onlyImported);
      const overLimit = picked.size > 300;
      const [revealMsg, setRevealMsg] = useState('');
      // bridge：Android 宿主桥；desktop：桌面系统命令；none：都不可用，只留「复制路径」
      const [revealCap, setRevealCap] = useState('none');
      const status = useTaskStatus();
      const running = status?.running === true && status.kind === 'export';

      // 列表本身已有 imported 标记，切换筛选不再请求一遍所有会话标题。
      useEffect(() => {
        let active = true;
        setBusy(true);
        getJson(API.sessions).then(d => {
          if (!active) return;
          setRows(d.rows ?? []);
          if (typeof d.capabilities?.reveal === 'string') setRevealCap(d.capabilities.reveal);
        }).catch(e => { if (active) setError(e.message); })
          .finally(() => { if (active) setBusy(false); });
        return () => { active = false; };
      }, []);

      const doReveal = async (name) => {
        setRevealMsg('');
        try {
          const r = await postJsonRaw(API.reveal, { name });
          const d = r.data ?? {};
          if (d.ok) {
            if (d.via === 'desktop') {
              setRevealMsg(L('已打开文件所在文件夹。', 'Opened the containing folder.'));
            } else if (d.app) {
              setRevealMsg(L('已打开「' + d.app + '」，去「下载/DSHA/」里找这个文件。', 'Opened ' + d.app + '; look in Download/DSHA/.'));
            } else {
              setRevealMsg(L('已打开文件管理器，去「下载/DSHA/」里找这个文件。', 'Opened the file manager; look in Download/DSHA/.'));
            }
            return;
          }
          setRevealMsg((d.reason || L('没能打开文件夹', 'Could not open the folder')) + (d.path ? ' ' + d.path : ''));
        } catch (e) { setRevealMsg(e.message); }
      };

      const doCopy = async (path) => {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(path);
          } else {
            const el = document.createElement('textarea');
            el.value = path;
            document.body.appendChild(el);
            el.select();
            document.execCommand('copy');
            el.remove();
          }
          setRevealMsg(L('路径已复制，可以粘到文件管理器地址栏。', 'Path copied. Paste it into the file manager.'));
        } catch {
          setRevealMsg(L('复制失败，可以手动记录：', 'Copy failed, note it down: ') + path);
        }
      };

      const run = async () => {
        setBusy(true); setError(''); setDone(null);
        try {
          const d = await postJson(API.export, { ids: [...picked] });
          setDone(d);
        } catch (e) { setError(e.message); }
        finally { setBusy(false); }
      };

      return h('div', { className: 'dshsh-panel' },
        h('section', { className: 'dshsh-card' },
          h(CardHead, { icon: 'download', title: L('选择要导出的会话', 'Pick sessions to export'), hint: L('导出的是标准 DeepSeek 数据包结构，别的工具也能读。', 'The zip follows the standard DeepSeek data-package layout, so other tools can read it too.') }),
          h('div', { className: 'dshsh-row' },
            h('div', { className: 'dshsh-grow' },
              h('input', { className: 'dshsh-input', value: query, placeholder: L('按标题搜索', 'Search by title'), onChange: search })),
            h('label', { className: 'dshsh-row', style: { cursor: 'pointer', gap: 6 } },
              h('input', {
                type: 'checkbox', className: 'dshsh-check',
                checked: onlyImported,
                onChange: (e) => { setOnlyImported(e.target.checked); setPage(0); setPicked(new Set()); },
              }),
              h('span', { className: 'dshsh-label' }, L('只看导入的', 'Imported only')))),
          h('div', { className: 'dshsh-row' },
            filtered.length <= 300
              ? h(Btn, { size: 'sm', onClick: () => setPicked(new Set(filtered.map(r => r.id))) }, L('全选', 'Select all'))
              : h(Btn, { size: 'sm', onClick: () => setPicked(prev => new Set([...prev, ...pageRows.map(r => r.id)])) }, L('选中本页', 'Select page')),
            h(Btn, { size: 'sm', onClick: () => setPicked(new Set()) }, L('清空', 'Clear')),
            h('span', { className: 'dshsh-label' }, L('共 ' + filtered.length + ' 个，已选 ' + picked.size, filtered.length + ' chats, ' + picked.size + ' selected'))),
          h('div', { className: 'dshsh-hint' }, L('注意：导入过的会话会按原始片段导出，提问、回复、思考、检索记录、内容提示、附件元数据和图片都在；DSH 里新聊的消息只保留文字、思考和图片；DSH 原生工具调用和命令结果不写进包。非图片附件官方原包本身也没有文件字节，只保留元数据。需要完整留档请保留 DeepSeek 官方原始导出包。', 'Note: imported sessions are exported from their original fragments, including prompts, replies, reasoning, search records, notices, attachment metadata and images. Messages written in DSH keep text, reasoning and images. Tool calls and command results made natively in DSH are not exported. The original DeepSeek export does not contain non-image file bytes either, only metadata. Keep the original DeepSeek export for full archiving.')),
          h('div', { className: 'dshsh-list' },
            ...pageRows.map((r) => h('label', { key: r.id, className: cx('dshsh-item', picked.has(r.id) ? 'is-picked' : '') },
              h('input', {
                type: 'checkbox', className: 'dshsh-check', checked: picked.has(r.id),
                onChange: () => setPicked((prev) => {
                  const next = new Set(prev);
                  if (next.has(r.id)) next.delete(r.id); else next.add(r.id);
                  return next;
                }),
              }),
              h('div', { className: 'dshsh-item-main' },
                h('div', { className: 'dshsh-item-title' }, r.blank
                  ? L('新对话（还没发消息）', 'New chat (no messages yet)')
                  : (r.title || (L('未命名会话', 'Untitled session') + ' · ' + String(r.id).slice(-8)))),
                h('div', { className: 'dshsh-item-meta' }, fmtTime(r.updatedAt))),
              r.imported ? h('span', { className: 'dshsh-tag dshsh-tag-ok' }, L('导入', 'Imported')) : null))),
          pager,
          filtered.length > 300 || overLimit ? h('div', { className: 'dshsh-hint' }, L('每次最多导出 300 个会话，可跨页勾选。', 'Select up to 300 chats across pages.')) : null,
          h('div', { className: 'dshsh-row' },
            h(Btn, { kind: 'primary', icon: 'download', busy: busy, disabled: !picked.size || overLimit, onClick: run },
              busy ? L('导出中', 'Exporting') : L('导出已选 ' + picked.size + ' 个', 'Export ' + picked.size + ' selected')),
            done?.name && revealCap !== 'none' ? h(Btn, { icon: 'folder', onClick: () => doReveal(done.name) }, L('打开所在文件夹', 'Open folder')) : null,
            done?.path ? h(Btn, { icon: 'copy', onClick: () => doCopy(done.path) }, L('复制路径', 'Copy path')) : null),
          running ? h(ProgressBar, { status }) : null,
          done ? h(Callout, { tone: done.failed ? 'warn' : 'success', icon: done.failed ? 'alert' : 'check' },
            done.saved
              ? L('已导出 ' + done.exported + ' 个，' + fmtSize(done.bytes) + '。文件在手机「下载/DSHA/」里：' + done.name,
                'Exported ' + done.exported + ', ' + fmtSize(done.bytes) + '. Saved to Downloads/DSHA: ' + done.name)
              : L('已导出 ' + done.exported + ' 个，' + fmtSize(done.bytes) + (done.failed ? '，失败 ' + done.failed + ' 个' : '') + '。保存到下载目录没成功：' + (done.saveReason ?? '未知原因') + '。文件在本机：' + done.path,
                'Exported ' + done.exported + ', ' + fmtSize(done.bytes) + (done.failed ? ', failed ' + done.failed : '') + '. Save failed: ' + (done.saveReason ?? 'unknown') + '. File at: ' + done.path)) : null,
          done?.formatVersion ? h('div', { className: 'dshsh-hint' }, L('包结构：deepseek_data v' + done.formatVersion + '（manifest / user / chat_sessions）', 'Package format: deepseek_data v' + done.formatVersion + ' (manifest / user / chat_sessions)')) : null,
          done && (done.images > 0 || done.imagesSkipped > 0)
            ? h('div', { className: 'dshsh-hint' }, L('图片：带上了 ' + (done.images ?? 0) + ' 张，' + (done.imagesSkipped ?? 0) + ' 张因读不到字节而跳过。',
              'Images: ' + (done.images ?? 0) + ' included, ' + (done.imagesSkipped ?? 0) + ' skipped because bytes were unavailable.')) : null,
          revealMsg ? h('div', { className: 'dshsh-hint' }, revealMsg) : null,
          error ? h(Callout, { tone: 'error', icon: 'alert' }, error) : null));
    }

    // 设置段：读写插件配置。改动写回 profile 补丁，插件会重启一次。
    function SettingsPanel() {
      const [config, setConfig] = useState(null);
      const [draft, setDraft] = useState({});
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState('');
      const [error, setError] = useState('');
      const [cacheInfo, setCacheInfo] = useState(null);
      const [cacheBusy, setCacheBusy] = useState(false);
      const [cacheMsg, setCacheMsg] = useState('');
      const [version, setVersion] = useState('');
      const [resolvedTier, setResolvedTier] = useState('');
      const [tierBasis, setTierBasis] = useState('');
      const [originalInfo, setOriginalInfo] = useState(null);
      const [compat, setCompat] = useState([]);

      const loadCache = useCallback(async () => {
        setCacheBusy(true);
        try {
          const d = await getJson(API.originals);
          setCacheInfo({ bytes: d.cache?.bytes ?? 0, files: d.cache?.files ?? 0 });
          setOriginalInfo({ bytes: d.originals?.bytes ?? 0, files: d.originals?.files ?? 0 });
        } catch { /* 读不到就不显示数字 */ }
        finally { setCacheBusy(false); }
      }, []);

      const clearOriginals = async () => {
        setCacheBusy(true); setCacheMsg('');
        try {
          const d = await postJson(API.originalsClear, {});
          setCacheMsg(L('原图已清 ' + (d.files ?? 0) + ' 张，释放 ' + fmtSize(d.bytes ?? 0), 'Originals cleared: ' + (d.files ?? 0) + ' images, freed ' + fmtSize(d.bytes ?? 0)));
          await loadCache();
        } catch (e) { setCacheMsg(e.message); }
        finally { setCacheBusy(false); }
      };

      const clearCache = async () => {
        setCacheBusy(true); setCacheMsg('');
        try {
          const d = await postJson(API.cacheClear, {});
          setCacheMsg(L('已清理 ' + (d.files ?? 0) + ' 个文件，释放 ' + fmtSize(d.bytes ?? 0), 'Cleared ' + (d.files ?? 0) + ' files, freed ' + fmtSize(d.bytes ?? 0)));
          await loadCache();
        } catch (e) { setCacheMsg(e.message); }
        finally { setCacheBusy(false); }
      };

      useEffect(() => {
        getJson(API.settings).then((d) => {
          setConfig(d.config ?? {}); setDraft(d.config ?? {});
          if (typeof d.version === 'string') setVersion(d.version);
          if (typeof d.config?.resolvedTier === 'string') setResolvedTier(d.config.resolvedTier);
          if (typeof d.config?.tierBasis === 'string') setTierBasis(d.config.tierBasis);
          setCompat(Array.isArray(d.compat) ? d.compat : []);
        }).catch((e) => setError(e.message));
        loadCache();
      }, [loadCache]);

      const set = (k, v) => setDraft((prev) => ({ ...prev, [k]: v }));
      const dirty = config !== null && Object.keys(draft).some((k) => draft[k] !== config[k]);
      const resolvedTierLabel = ({ low: L('低', 'Low'), mid: L('标准', 'Mid'), high: L('高', 'High') })[resolvedTier] ?? resolvedTier;

      const save = async () => {
        setBusy(true); setError(''); setMsg('');
        try {
          const patch = {};
          for (const k of Object.keys(draft)) if (draft[k] !== config[k]) patch[k] = draft[k];
          await postJson(API.settingsSave, { patch });
          setMsg(L('已保存，插件会重启一次使配置生效', 'Saved. The plugin restarts once to apply it.'));
          setConfig(draft);
        } catch (e) { setError(e.message); }
        finally { setBusy(false); }
      };

      const toggle = (k, label, hint) => h('div', { className: 'dshsh-field' },
        h('div', { className: 'dshsh-field-copy' },
          h('div', { className: 'dshsh-field-title' }, label),
          hint ? h('div', { className: 'dshsh-field-hint' }, hint) : null),
        h('input', {
          type: 'checkbox', className: 'dshsh-switch',
          checked: Boolean(draft[k]),
          disabled: config === null,
          onChange: (e) => set(k, e.target.checked),
        }));

      const choose = (k, label, options, hint) => h('div', { className: 'dshsh-field' },
        h('div', { className: 'dshsh-field-copy' },
          h('div', { className: 'dshsh-field-title' }, label),
          hint ? h('div', { className: 'dshsh-field-hint' }, hint) : null,
          h('div', { className: 'dshsh-choice-row' },
            ...options.map(([value, text]) => h(Btn, {
              key: value, size: 'sm', kind: draft[k] === value ? 'primary' : '',
              disabled: config === null,
              onClick: () => set(k, value),
            }, text)))));

      if (config === null) {
        return h('div', { className: 'dshsh-card' },
          h('div', { className: 'dshsh-hint' }, error || L('正在读取配置', 'Loading settings')));
      }

      return h('div', { className: 'dshsh-panel' },
        compat.length > 0 ? h(Callout, { tone: 'error', icon: 'alert' },
          L('当前 DSH 版本和插件不完全兼容：', 'This DSH build is not fully compatible: ') + compat.join('；')) : null,
        h('section', { className: 'dshsh-card' },
          h(CardHead, { icon: 'sliders', title: L('导入偏好', 'Import preferences'), hint: L('改完点保存，插件会重启一次。', 'Save when done; the plugin restarts once.') }),
          toggle('provenance', L('写入来源说明', 'Write provenance note'), L('在每轮对话开头加一行说明，讲清这段记录的来历', 'Adds a note at the start of each turn explaining where the record came from')),
          toggle('images', L('导入图片', 'Import images'), L('长边超过 2048 或文件大于 1.2 MB 时重新编码；压完更大或失败的单张保留原图，读不出的只留文件名', 'Re-encodes images when the long edge exceeds 2048 or the file exceeds 1.2 MB. Keeps the original if compression makes it larger or fails, and keeps only the file name if the image cannot be read')),
          toggle('toolCalls', L('导入工具调用', 'Import tool calls'), L('把检索、打开、查找、图片搜索显示成工具调用卡片；关闭后按下面的摘要模式显示', 'Show search, open, find and image search as tool-call cards. Turn off to use the summary mode below')),
          choose('timeStrategy', L('时间处理', 'Time handling'), [['original', L('保留原始时间', 'Keep original time')], ['import-time', L('改写为导入时间', 'Use import time')]], L('保留原始时间会还原真实顺序，老会话排在侧栏靠下', 'Original times restore the real order; older sessions sort lower in the sidebar')),
          draft.toolCalls === false ? choose('toolSummary', L('关闭工具调用后的检索摘要', 'Search summary when tool calls are off'), [['line', L('一行摘要', 'One-line summary')], ['queries', L('带检索词', 'With query terms')], ['off', L('不显示', 'Hide')]], L('只影响检索和打开过程的展示，不影响导入内容', 'Only affects how search and open steps are shown, not the imported content')) : null,
          choose('tier', L('性能档位', 'Performance tier'), [['auto', L('自动', 'Auto')], ['low', L('低', 'Low')], ['mid', L('标准', 'Mid')], ['high', L('高', 'High')]],
            tierBasis
              ? L('自动按设备判定，当前 ' + resolvedTierLabel + '（' + tierBasis + '）', 'Auto, now ' + resolvedTierLabel + ' (' + tierBasis + ')')
              : L('自动会按设备核数与可用内存选档，并在导入时按实测速度下调', 'Auto picks a tier from CPU cores and free memory, then steps down if the measured speed is low'))),
        h('section', { className: 'dshsh-card' },
          h(CardHead, { icon: 'refresh', title: L('更新通道', 'Update channel'), hint: L('保存后生效。测试版只在主动开启时出现。', 'Takes effect after save. Beta releases appear only when you opt in.') }),
          toggle('beta', L('接收测试版', 'Beta updates'), L('开启后检查更新会包含 0.6.0-beta.1 这类测试版，正式版仍优先。', 'Include beta releases such as 0.6.0-beta.1 when checking for updates. Stable releases still win.'))),
        h(UpdatePanel, { version }),
        h('section', { className: 'dshsh-card dshsh-card-muted' },
          h(CardHead, { icon: 'folder', title: L('附件缓存', 'Attachment cache'), hint: L('看图时生成的临时文件。超过七天没用会自动清一次，也可以现在清。', 'Temporary files made while viewing images. Cleared automatically after seven days, or now.') }),
          h('div', { className: 'dshsh-row dshsh-row-between' },
            h('span', { className: 'dshsh-label' }, cacheBusy ? L('读取中', 'Reading') : L('看图缓存 ', 'View cache ') + fmtSize(cacheInfo?.bytes ?? 0)),
            h(Btn, { size: 'sm', disabled: cacheBusy || (cacheInfo?.files ?? 0) === 0, onClick: clearCache }, L('清理', 'Clear'))),
          h('div', { className: 'dshsh-row dshsh-row-between' },
            h('span', { className: 'dshsh-label' }, L('原图存档 ', 'Originals ') + fmtSize(originalInfo?.bytes ?? 0) + '（' + (originalInfo?.files ?? 0) + L(' 张）', ' images)')),
            h('div', { className: 'dshsh-row' },
              h('a', {
                href: apiUrl(API.originals), target: '_blank', rel: 'noreferrer',
                className: 'dshsh-btn dshsh-btn-sm', style: { textDecoration: 'none' },
              }, L('明细', 'Details')),
              h(Btn, { size: 'sm', disabled: cacheBusy || (originalInfo?.files ?? 0) === 0, onClick: clearOriginals }, L('清理', 'Clear')))),
          cacheMsg ? h('div', { className: 'dshsh-hint' }, cacheMsg) : null),
        h('div', { className: 'dshsh-row' },
          h(Btn, { kind: 'primary', busy: busy, disabled: !dirty, onClick: save }, busy ? L('保存中', 'Saving') : L('保存', 'Save')),
          dirty ? h('span', { className: 'dshsh-hint' }, L('有未保存的改动', 'Unsaved changes')) : null),
        msg ? h(Callout, { tone: 'success', icon: 'check' }, msg) : null,
        error ? h(Callout, { tone: 'error', icon: 'alert' }, error) : null);
    }

    function Page(props) {
      const primarySection = props?.primarySection !== false;
      const [tab, setTab] = useState('import');
      const [guideOpen, setGuideOpen] = useState(false);
      const [version, setVersion] = useState('');

      useEffect(() => {
        getJson(API.settings).then((d) => {
          if (typeof d.version === 'string') setVersion(d.version);
        }).catch(() => {});
      }, []);

      const tabs = [
        { id: 'import', icon: 'upload', label: L('导入', 'Import') },
        { id: 'export', icon: 'download', label: L('导出', 'Export') },
        { id: 'settings', icon: 'settings', label: L('设置', 'Settings') },
      ];

      return h('div', { className: 'dshsh-root' },
        h('header', { className: 'dshsh-hero' },
          h('div', { className: 'dshsh-hero-main' },
            h('span', { className: 'dshsh-logo' }, h(Icon, { name: 'history', size: 24 })),
            h('div', { className: 'dshsh-hero-copy' },
              h('div', { className: 'dshsh-kicker' }, L('DSH 插件', 'DSH plugin')),
              h('h2', { className: 'dshsh-title' }, TITLE),
              h('p', { className: 'dshsh-subtitle' }, L('把 DeepSeek 导出包带进 DSH，也能把本机会话带出去。', 'Bring DeepSeek exports into DSH, and take local chats back out.')))),
          h('div', { className: 'dshsh-hero-actions' },
            version ? h('span', { className: 'dshsh-version' }, 'v' + version) : null,
            h(Btn, { icon: 'book', onClick: () => setGuideOpen(true) }, L('使用指南', 'Guide')))),
        h('div', { className: 'dshsh-tabs', role: 'tablist', 'aria-label': TITLE },
          ...tabs.map((item) => h('button', {
            key: item.id, type: 'button', role: 'tab',
            'aria-selected': tab === item.id,
            className: cx('dshsh-tab', tab === item.id ? 'is-active' : ''),
            onClick: () => setTab(item.id),
          }, h(Icon, { name: item.icon, size: 15 }), item.label))),
        h('div', { key: tab },
          tab === 'import' ? h(ImportPanel) : tab === 'export' ? h(ExportPanel) : h(SettingsPanel)),
        guideOpen ? h(GuideDialog, { open: true, firstRun: false, primarySection, onClose: () => setGuideOpen(false) }) : null);
    }

    // 侧栏进度：任务跑起来时在底部动作位显示一条紧凑进度
    function SidebarProgress() {
      const status = useTaskStatus();
      if (!status?.running) return null;
      const pct = taskPercent(status);
      const isExport = status.kind === 'export';
      return h('div', {
        className: 'dshsh-sidebar',
        title: status.done + ' / ' + status.total + (status.failed ? L('，失败 ' + status.failed, ', failed ' + status.failed) : ''),
      },
      h('div', { className: 'dshsh-sidebar-head' },
        h(Icon, { name: isExport ? 'download' : 'upload', size: 13 }),
        h('span', { className: 'dshsh-sidebar-name' }, isExport ? L('导出', 'Export') : L('导入', 'Import')),
        h('span', { className: 'dshsh-sidebar-pct' }, status.total > 0 ? pct + '%' : L('处理中', 'Working'))),
      h('div', { className: 'dshsh-sidebar-bar' },
        h('div', { className: 'dshsh-sidebar-fill', style: { width: pct + '%' } })));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const disposers = [];
          let styleEl;
          if (typeof document !== 'undefined' && document.head) {
            const old = document.getElementById?.(STYLE_ID);
            if (old?.remove) old.remove();
            styleEl = document.createElement('style');
            styleEl.id = STYLE_ID;
            styleEl.textContent = CSS;
            document.head.appendChild(styleEl);
          }
          const slots = ctx.slots;
          if (!slots?.inject || !slots?.register) {
            return () => { try { styleEl?.remove?.(); } catch { /* 忽略 */ } };
          }

          // 设置页：主座位不存在就退到插件设置标签页。label 是导航条目上的文字，必须给。
          const registerPageIn = (slotName) => {
            try {
              const dispose = slots.inject(slotName, () => slots.register(
                { name: slotName, id: 'dsh-session-history', order: 80, label: TITLE },
                (props) => h(Page, { ...(props ?? {}), primarySection: slotName === 'settings.section' }),
              ));
              disposers.push(dispose);
              return true;
            } catch { return false; }
          };
          const primarySection = registerPageIn('settings.section');
          if (!primarySection) registerPageIn('settings.plugins.tab');

          // 首次使用的引导，和设置页入口共同指向同一个指南
          try {
            const dispose = slots.inject('settings.onboarding', () => slots.register(
              { name: 'settings.onboarding', id: 'dsh-session-history-guide', order: 20 },
              (props) => h(OnboardingGate, { ...(props ?? {}), primarySection }),
            ));
            disposers.push(dispose);
          } catch { /* 座位不存在就不显示首次引导，页面里的使用指南仍然可用 */ }

          // 侧栏底部动作位的紧凑进度，任务跑起来才显示
          try {
            const dispose = slots.inject('sidebar.footer.action', () => slots.register(
              { name: 'sidebar.footer.action', id: 'dsh-session-history-progress', order: 90, label: TITLE },
              SidebarProgress,
            ));
            disposers.push(dispose);
          } catch { /* 座位不存在就只在设置页里看进度 */ }

          return () => {
            for (const d of disposers) { try { d?.(); } catch { /* 已卸载 */ } }
            try { styleEl?.remove?.(); } catch { /* 忽略 */ }
          };
        }, 'session-history ui');
      },
      __test: {
        Page, ImportPanel, ExportPanel, SettingsPanel,
        GuideDialog, UpdatePanel, OnboardingGate, UpdateProgress, ProgressBar, Dialog, Icon,
        GUIDE_KEY, GUIDE_VERSION, STYLE_ID, CSS, UPDATE_STAGES,
        readGuideAck, writeGuideAck,
      },
    };
  },
});
