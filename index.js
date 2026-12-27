// dsh-session-history Host 半边。
// 能力：清单读取、后台导入、单个与批量导出、任务状态、取消，以及界面路由。
import Schema from '@deepseek-ai/schemastery';
import { mkdirSync } from 'node:fs';
import { mkdir, realpath, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { detectTier, tierParams, createRuntimeGovernor } from './lib/caps/tiers.mjs';
import { IdMap } from './lib/store/idmap.mjs';
import { TaskLock } from './lib/store/lock.mjs';
import { TaskProgress } from './lib/store/progress.mjs';
import { readCatalog, runImport } from './lib/plan/importer.mjs';
import { runExport } from './lib/plan/exporter.mjs';
import { registerRoutes } from './lib/host/routes.mjs';
import { dirUsage, clearDir, autoCleanIfDue, markClean } from './lib/store/cache.mjs';
import { OriginalStore } from './lib/store/originals.mjs';
import { checkLatest, downloadAsset, installPackage, inspectInstall, compareVersion } from './lib/host/update.mjs';
import { readFileSync } from 'node:fs';

export const Config = Schema.object({
  // 时间策略：保留原始时间，或统一改写为导入时间
  timeStrategy: Schema.union(['original', 'import-time']).default('original'),
  // 导入时在会话开头写入来源说明
  provenance: Schema.boolean().default(true),
  // 检索摘要档位：一行摘要、检索词列表、不显示。只在关闭工具调用导入时生效。
  toolSummary: Schema.union(['line', 'queries', 'off']).default('line'),
  // 工具调用导入，未显式设置时默认开；旧配置的 toolSummary=off 会保持关闭
  toolCalls: Schema.boolean(),
  // 图片导入，默认开；明确保存为 false 的用户保持关闭
  images: Schema.boolean().default(true),
  // 性能档位
  tier: Schema.union(['auto', 'low', 'mid', 'high']).default('auto'),
  // 插件数据目录，缺省落在 DSH 主目录下
  dataDir: Schema.string(),
  // 导出目录。必须是设备桥允许导出的位置：/root/.dsh 属凭据区，落不了手机
  exportDir: Schema.string(),
});

// 路由挂在 connection 服务上。声明依赖，Cordis 会等它就绪再激活插件，
// 避免开机时抢先激活、路由注册不上又不再重试。
export const inject = ['connection'];

// 把配置解析成实际生效的导入开关。未设置 toolCalls 时，旧配置的 toolSummary=off 继续表示关闭；
// images 未设置时默认开启，明确保存为 false 的保持关闭。
export function resolveImportOptions(config = {}) {
  return {
    images: config.images !== false,
    toolCalls: typeof config.toolCalls === 'boolean' ? config.toolCalls : config.toolSummary !== 'off',
  };
}

// 导入会话默认记录的预设：官方包用官方 minimal，插件自己的包用官方 ptc。
// 可选范围不写死，取宿主 agentPresets 的实时 roster（见 readModes）。
const MODE_DEFAULT = { deepseek: 'minimal', exchange: 'ptc' };
// roster 缓存时长：30 秒，够界面连续打开几个包
const MODE_TTL_MS = 30_000;

// 当前版本与安装形态，更新功能要用
const VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch { return '0.0.0'; }
})();

let sessionPersistenceRef;
const titleCache = new Map();


async function readEventsFor(sessionId) {
  const persistence = sessionPersistenceRef;
  if (!persistence?.open) throw new Error('当前环境没有会话持久化服务');
  const reader = await persistence.open(sessionId, 'read');
  try {
    const { events } = await reader.read();
    return events;
  } finally {
    await reader.close();
  }
}

export async function apply(ctx, config) {
  sessionPersistenceRef = ctx.get?.('sessionPersistence');
  const persistence = ctx.get?.('sessionPersistence');
  const sessionQuery = ctx.get?.('sessionQuery');
  const attachments = ctx.get?.('attachments');
  const importOptions = resolveImportOptions(config);
  const imagesEnabled = importOptions.images;
  const toolCallsEnabled = importOptions.toolCalls;

  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  const dataDir = config.dataDir ?? join(dshHome, 'plugin-data', 'dsh-session-history');
  const importCwd = join(dataDir, 'workspace');
  // 导出落在凭据区外，手机端才能经设备桥落盘与分享
  const exportsDir = config.exportDir ?? join(homedir(), 'Documents', 'dsh-session-history');
  const cacheDir = join(dshHome, 'cache', 'attachments');
  const cacheStamp = join(dataDir, 'cache-clean.stamp');
  const uploadDir = join(dataDir, 'uploads');
  const originals = new OriginalStore(join(dataDir, 'originals'));
  // 导出图片的回退来源：DSH 自带的附件对象，按内容哈希放在 DSH_HOME/attachments/v1/objects
  const attachmentsRoot = join(dshHome, 'attachments', 'v1');
  mkdirSync(importCwd, { recursive: true });
  mkdirSync(exportsDir, { recursive: true });

  const device = await detectTier();
  const tier = config.tier === 'auto' ? device.tier : config.tier;
  const params = device.tier === tier ? device.params : tierParams(tier);

  const idmap = new IdMap(join(dataDir, 'idmap.ndjson'));
  const lock = new TaskLock(join(dataDir, 'task.lock'));
  // 运行时降档器：单会话导出耗时持续偏高就把并发降下来，避免小内存设备被拖死
  const governor = createRuntimeGovernor(tier, params);

  let lastProgress;
  const progress = new TaskProgress((state) => { lastProgress = state; }, params.throttleMs);

  // 更新进度放在内存里：下载完成后本来就要重启，不需要跨进程保留。
  const updateState = {
    running: false,
    stage: 'idle',
    target: '',
    loaded: 0,
    total: null,
    percent: null,
    error: '',
    result: null,
  };
  let updatePromise = null;
  const setUpdate = (patch) => { Object.assign(updateState, patch); };
  const updateSnapshot = () => ({
    ...updateState,
    result: updateState.result === null ? null : { ...updateState.result },
  });

  // DSH 版本兼容检查：把缺失的接口列出来，导入页和设置页能直接显示原因
  const compat = [];
  if (!persistence) compat.push('没有会话持久化服务（sessionPersistence），当前 DSH 版本可能不兼容');
  else if (typeof persistence.create !== 'function') compat.push('会话持久化服务缺少 create 接口，当前 DSH 版本可能不兼容');
  if (!sessionQuery && !persistence) compat.push('没有会话查询服务，导出不可用');

  const caps = {
    import: Boolean(persistence) && typeof persistence.create === 'function',
    export: Boolean(sessionQuery) || Boolean(persistence),
    imagesAvailable: Boolean(attachments),
    images: Boolean(attachments) && imagesEnabled,
    toolCalls: toolCallsEnabled,
    device: {
      platform: device.platform,
      isAndroid: device.isAndroid,
      // 容器亲和性会把它限制成 1，真机核数看 cpuCores
      affinityCores: device.cores,
      cpuCores: device.cpuCores ?? device.cores,
      freeGb: Number(((device.effectiveFree ?? 0) / 1024 ** 3).toFixed(1)),
      basis: device.basis ?? '',
    },
    tier,
  };

  // 幂等表反查：DSH 会话 id 是否来自导入
  const importedIds = new Set();
  for (const rec of idmap.records()) {
    if (typeof rec.sessionId === 'string') importedIds.add(rec.sessionId);
  }

  // 会话 id 到导入时标题的映射，作为标题兜底来源
  const importedTitles = new Map();
  try {
    for (const rec of idmap.records()) {
      if (typeof rec.sessionId === 'string' && typeof rec.title === 'string' && rec.title !== '') {
        importedTitles.set(rec.sessionId, rec.title);
      }
    }
  } catch { /* 表坏了就不兜底 */ }

  // 导入模式不写死：读宿主 agentPresets 的 roster，并过滤加载失败的条目
  let modesCache = { at: 0, rows: [] };
  const readModes = async () => {
    if (Date.now() - modesCache.at < MODE_TTL_MS) return modesCache.rows;
    let rows = [];
    try {
      const reg = ctx.get?.('agentPresets');
      if (reg?.list) {
        rows = (await reg.list())
          .filter(r => r && typeof r.id === 'string' && r.id !== '' && r.broken === undefined)
          .map(r => ({ id: r.id, name: r.name ?? r.id, description: r.description ?? '', order: r.order ?? 0 }));
      }
    } catch (e) {
      ctx.logger?.warn?.('session history: 读不到预设 roster：%s', String(e?.message ?? e));
    }
    modesCache = { at: Date.now(), rows };
    return rows;
  };
  // 默认模式：官方包极简、插件包 ptc；这个 id 不在 roster 里就退回 roster 第一个
  const defaultModeFor = (kind, rows = modesCache.rows) => {
    const want = MODE_DEFAULT[kind] ?? MODE_DEFAULT.deepseek;
    if (rows.some(r => r.id === want)) return want;
    return rows[0]?.id;
  };
  // 工作区列表：给导入面板选目标用
  const workspaceRows = async () => {
    const reg = ctx.get?.('workspaceRegistry');
    if (!reg?.list) return [];
    try {
      return reg.list().map(ws => ({
        id: String(ws.id),
        path: ws.path,
        title: ws.title,
        sessionCount: (ws.sessionIds ?? []).length,
        updatedAt: ws.updatedAt,
      }));
    } catch (e) {
      ctx.logger?.warn?.('session history: 读不到工作区：%s', String(e?.message ?? e));
      return [];
    }
  };
  // 导入默认落点：当前工作区（注册表顺序第一个），没有注册表才用插件自己的目录
  const defaultWorkspacePath = () => {
    const reg = ctx.get?.('workspaceRegistry');
    try {
      const rows = reg?.list ? reg.list() : [];
      const first = rows[0]?.path;
      if (typeof first === 'string' && first !== '') return first;
    } catch (e) {
      ctx.logger?.warn?.('session history: 读不到默认工作区：%s', String(e?.message ?? e));
    }
    return importCwd;
  };

  // 导入完成后把会话登记进工作区；失败只算警告，会话已经在盘上了
  const attachWorkspace = async (sessionId, cwd) => {
    const reg = ctx.get?.('workspaceRegistry');
    if (!reg?.list) return { ok: false, reason: '这个 profile 没有工作区服务' };
    try {
      let ws = typeof reg.resolveByPath === 'function' ? await reg.resolveByPath(cwd) : undefined;
      if (ws === undefined && typeof reg.create === 'function') ws = await reg.create(cwd);
      if (ws === undefined) return { ok: false, reason: '没找到也没建成对应工作区' };
      await ws.attachSession(sessionId);
      return { ok: true, id: String(ws.id) };
    } catch (e) {
      return { ok: false, reason: String(e?.message ?? e) };
    }
  };
  const canonicalCwd = async (dir) => {
    try { return await realpath(dir); } catch { return dir; }
  };
  const attachWorkspaceSafe = async (sessionId, cwd) => {
    try { await mkdir(cwd, { recursive: true }); } catch { /* 建不出来交给登记去报 */ }
    return attachWorkspace(sessionId, cwd);
  };
  // 开机先读一次，导入时默认值才有得选
  await readModes();

  const services = {
    persistence,
    sessionQuery,
    idmap,
    lock,
    progress,
    params,
    // 官方包默认极简，插件自己的包默认 ptc；导入时可临时改
    presetIdFor: (kind) => defaultModeFor(kind),
    attachWorkspace,
    timeStrategy: config.timeStrategy,
    includeToolLine: config.toolSummary !== 'off',
    toolSummary: config.toolSummary,
    provenance: config.provenance,
    attachments,
    withImages: Boolean(attachments) && imagesEnabled,
    withToolCalls: toolCallsEnabled,
    originals,
    async attachmentBytes({ ref, id } = {}) {
      try {
        if (ref !== null && typeof ref === 'object' && typeof attachments?.fileHostPath === 'function') {
          const hostPath = attachments.fileHostPath(ref);
          if (typeof hostPath === 'string' && hostPath !== '') {
            return { bytes: new Uint8Array(await readFile(hostPath)) };
          }
        }
      } catch {
        // 不是本机文件存储就继续按哈希找
      }
      const sha = String(id ?? '').replace(/^sha256:/, '');
      if (/^[0-9a-f]{64}$/i.test(sha)) {
        try {
          const bytes = new Uint8Array(await readFile(join(attachmentsRoot, 'objects', sha.slice(0, 2), sha)));
          return { bytes };
        } catch {
          return undefined;
        }
      }
      return undefined;
    },
    // 没显式选工作区时落到注册表的第一个工作区；读不到才退回插件数据目录。
    // 0.3.0 的工作区登记会校验会话头里的 cwd 与工作区规范路径一致：一律先过 realpath，
    // 登记前目录必须已存在，先建出来再登记。
    resolveCwd: async () => canonicalCwd(await defaultWorkspacePath()),
    attachWorkspace: attachWorkspaceSafe,
  };

  // 每次启动检查一次，满七天就清附件缓存
  const cleanResult = await autoCleanIfDue({ cacheDir, stampFile: cacheStamp, logger: ctx.logger });

  ctx.logger?.info?.(
    'session history ready: import=%s export=%s tier=%s data=%s',
    caps.import, caps.export, tier, dataDir,
  );

  const service = {
    caps,
    compat,
    async catalog(zipPath) {
      if (!caps.import) throw new Error('当前环境不能导入：' + (compat.join('；') || '缺少会话服务'));
      return readCatalog(zipPath);
    },
    startImport(zipPath, selectedIds, options = {}) {
      if (!caps.import) throw new Error('当前环境不能导入：' + (compat.join('；') || '缺少会话服务'));
      if (progress.get().running) throw new Error('已有任务在跑');
      const runServices = { ...services };
      if (typeof options.withImages === 'boolean') {
        runServices.withImages = options.withImages && Boolean(attachments);
      }
      if (typeof options.withToolCalls === 'boolean') runServices.withToolCalls = options.withToolCalls;
      // 两种包都允许临时改模式，区别只在默认值；取值已由路由按 roster 校验
      if (typeof options.presetId === 'string' && options.presetId !== '') {
        const chosen = options.presetId;
        runServices.presetIdFor = () => chosen;
      }
      // 工作区选了就整批落到那里（路径已由路由校验并 realpath 归一）
      if (typeof options.workspacePath === 'string' && options.workspacePath !== '') {
        const chosenCwd = options.workspacePath;
        runServices.resolveCwd = () => chosenCwd;
      }
      const promise = runImport({ zipPath, selectedIds, services: runServices })
        .then((r) => {
          for (const rec of idmap.records()) {
            if (typeof rec.sessionId === 'string') importedIds.add(rec.sessionId);
          }
          return r;
        })
        .catch(e => ({ error: String(e?.message ?? e) }));
      return { promise, status: () => progress.get() };
    },
    importAndWait(zipPath, selectedIds) { return runImport({ zipPath, selectedIds, services }); },
    startExport(sessionIds, outPath, options = {}) {
      if (!caps.export) throw new Error('当前环境不能导出：' + (compat.join('；') || '缺少会话服务'));
      if (progress.get().running) throw new Error('已有任务在跑');
      const importedSet = new Set(options.importedIds ?? [...importedIds]);
      const promise = runExport({
        sessionIds, outPath,
        services: { ...services, isImported: id => importedSet.has(id), concurrency: governor.params.concurrency, governor },
      })
        .catch(e => ({ error: String(e?.message ?? e) }));
      return { promise, status: () => progress.get() };
    },
    exportAndWait(sessionIds, outPath) {
      return runExport({
        sessionIds, outPath,
        services: { ...services, isImported: id => importedIds.has(id), concurrency: governor.params.concurrency, governor },
      });
    },
   // 会话列表，供导出与预览共用
    async sessionRows() {
      const sq = ctx.get?.('sessionQuery');
      if (!sq?.listSessions) return [];
      const records = await sq.listSessions();
      const rows = records.map(r => {
        const id = r.sessionId ?? r.header?.id;
        return {
          id,
          title: '',
          blank: false,
          updatedAt: r.updatedAt ?? r.header?.createdAt ?? r.header?.updatedAt ?? 0,
          imported: importedIds.has(id),
          // 旧格式会话需要升级后才能读/导出：列表照常显示，导出失败时给出原因
          migrationRequired: r.formatStatus === 'migration-required' || undefined,
        };
      }).filter(r => r.id);

      // 标题来源按可靠性排：官方标题快照 > 翻日志 > 导入时记下的标题
      const missing = [];
      const sq2 = ctx.get?.('sessionQuery');
      if (sq2?.readTitleSnapshots) {
        for (let i = 0; i < rows.length; i += 50) {
          const chunk = rows.slice(i, i + 50);
          try {
            const snaps = await sq2.readTitleSnapshots(chunk.map(r => r.id));
            snaps.forEach((entry, k) => {
              const t = entry?.value?.title ?? entry?.title;
              if (typeof t === 'string' && t.trim() !== '') {
                chunk[k].title = t.trim();
                titleCache.set(chunk[k].id, t.trim());
              }
            });
          } catch { /* 这一批读不到，走兜底 */ }
        }
      }
      for (const row of rows) {
        if (row.title === '') missing.push(row);
      }

      let cursor = 0;
      const worker = async () => {
        while (cursor < missing.length) {
          const row = missing[cursor++];
          const cached = titleCache.get(row.id);
          if (cached !== undefined) { row.title = cached; continue; }
          try {
            const events = await readEventsFor(row.id);
            let title = '';
            let hasUser = false;
            for (const e of events) {
              if (e.type === 'session/title' && typeof e.data?.title === 'string') title = e.data.title;
              if (e.type === 'user/message') hasUser = true;
            }
            // 一条用户消息都没有的会话就是刚开的新对话，DSH 还没来得及起标题
            row.blank = !hasUser;
            row.title = title;
            if (title !== '') titleCache.set(row.id, title);
          } catch { /* 读不到就留空 */ }
          if (row.title === '') row.title = importedTitles.get(row.id) ?? '';
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      return rows;
    },

    // 缓存占用与清理，供设置页展示与手动触发
    async originalInfo() {
      const usage = await originals.usage();
      const cache = await dirUsage(cacheDir);
      return { originals: usage, cache };
    },
    async originalOf(id) {
      return originals.get(String(id).replace(/^sha256:/, ''));
    },
    async clearOriginals() {
      return originals.clear();
    },
    async cacheInfo() {
      const usage = await dirUsage(cacheDir);
      return { ...usage, dir: cacheDir };
    },
    async clearCache() {
      const removed = await clearDir(cacheDir);
      await markClean(cacheStamp);
      return removed;
    },
    status() { return lastProgress ?? progress.get(); },
    cancel() { progress.cancel(); },
    importedCount() { return idmap.size(); },
    importedIds() { return [...importedIds]; },
    isImported(sessionId) { return importedIds.has(sessionId); },
    // 保存配置：走官方编辑器，写回 profile 补丁并重启本插件
    async saveConfig(patch) {
      const entry = ctx.fiber?.entry;
      const editor = ctx.get?.('configEditor');
      if (entry === undefined || editor === undefined) {
        throw new Error('当前 profile 不能保存配置，请在插件设置里手动修改');
      }
      const merged = {
        timeStrategy: config.timeStrategy,
        provenance: config.provenance,
        toolSummary: config.toolSummary,
        toolCalls: toolCallsEnabled,
        images: imagesEnabled,
        tier: config.tier,
        ...patch,
      };
      await editor.edit(entry, () => merged);
    },
    modes: () => readModes(),
    hasMode: async (id) => (await readModes()).some(r => r.id === id),
    async defaultModes() {
      const rows = await readModes();
      return { deepseek: defaultModeFor('deepseek', rows), exchange: defaultModeFor('exchange', rows), rows };
    },
    workspaces: () => workspaceRows(),
    version: VERSION,
    // 更新进度，界面轮询这个快照
    updateStatus() {
      return updateSnapshot();
    },
    // 检查更新：唯一联网入口
    async updateCheck() {
      const info = await checkLatest();
      const install = await inspectInstall(process.env.DSH_PROFILE_DIR ?? join(dshHome, 'profiles', process.env.DSH_PROFILE ?? 'web'));
      if (!info.ok) return { ok: false, current: VERSION, error: info.error, errors: info.errors, linked: install.linked };
      return {
        ok: true,
        current: VERSION,
        latest: info.version,
        tag: info.tag,
        via: info.via,
        sha256: info.sha256,
        verified: typeof info.sha256 === 'string',
        newer: compareVersion(info.version, VERSION) > 0,
        linked: install.linked,
      };
    },
    // 下载并安装；链接安装需要 force 才覆盖。同一时间只跑一份。
    async updateApply(options = {}) {
      if (updatePromise !== null) {
        return { ok: false, busy: true, error: '更新正在进行', state: updateSnapshot() };
      }
      updatePromise = (async () => {
        setUpdate({ running: true, stage: 'checking', target: '', loaded: 0, total: null, percent: null, error: '', result: null });
        try {
          const install = await inspectInstall(process.env.DSH_PROFILE_DIR ?? join(dshHome, 'profiles', process.env.DSH_PROFILE ?? 'web'));
          if (install.linked && options.force !== true) {
            setUpdate({ running: false, stage: 'idle' });
            return {
              ok: false,
              linked: true,
              error: '当前是本地开发链接，更新会覆盖成打包版本',
              reason: '当前是本地开发链接，更新会覆盖成打包版本。确认覆盖请带上 force。',
            };
          }
          const info = await checkLatest();
          if (!info.ok) {
            setUpdate({ running: false, stage: 'error', error: info.error });
            return { ok: false, error: info.error, errors: info.errors };
          }
          if (compareVersion(info.version, VERSION) <= 0) {
            setUpdate({ running: false, stage: 'idle' });
            return { ok: false, error: '已经是最新版本', current: VERSION };
          }
          setUpdate({ target: info.version, stage: 'downloading' });
          const got = await downloadAsset({
            version: info.version,
            dataDir,
            expectedSha256: info.sha256,
            onProgress: (p) => setUpdate({ stage: 'downloading', loaded: p.loaded, total: p.total, percent: p.percent }),
            onPhase: (phase) => { if (phase === 'verify') setUpdate({ stage: 'verifying' }); },
          });
          if (!got.ok) {
            setUpdate({ running: false, stage: 'error', error: got.error });
            return { ok: false, error: got.error, errors: got.errors };
          }
          setUpdate({ stage: 'installing', loaded: got.bytes, total: got.bytes, percent: 100 });
          const installed = await installPackage({ tgzPath: got.path, profile: process.env.DSH_PROFILE ?? 'web' });
          if (!installed.ok) {
            setUpdate({ running: false, stage: 'error', error: '安装命令执行失败' });
            return { ok: false, error: '安装命令执行失败', command: installed.command, output: installed.output };
          }
          const result = {
            ok: true,
            from: VERSION,
            to: info.version,
            bytes: got.bytes,
            sha256: got.sha256,
            verified: got.verified === true,
            command: installed.command,
            restartRequired: true,
          };
          setUpdate({ running: false, stage: 'done', error: '', result });
          return result;
        } catch (e) {
          const error = String(e?.message ?? e);
          setUpdate({ running: false, stage: 'error', error });
          return { ok: false, error };
        } finally {
          updatePromise = null;
        }
      })();
      return updatePromise;
    },
    config: {
      timeStrategy: config.timeStrategy,
      provenance: config.provenance,
      toolSummary: config.toolSummary,
      toolCalls: toolCallsEnabled,
      images: imagesEnabled,
      // 这里必须是配置原值（auto/低/中/高），不能是解析后的档位，否则界面会存回具体档位
      tier: config.tier,
      resolvedTier: tier,
      tierBasis: device.basis ?? '',
    },
  };

  // Cordis 要求服务先 provide；直接赋值会被拒绝
  ctx.provide('sessionHistory', service);
  ctx.effect(() => {
    // 少数环境里服务比插件晚一步，短时间内重试几次再放弃
    let attempts = 0;
    const tryRegister = () => {
      const conn = ctx.get?.('connection');
      if (conn?.fetch?.register) {
        registerRoutes(ctx, { config, service, exportsDir, uploadDir, connection: conn });
        return;
      }
      attempts += 1;
      if (attempts > 20) {
        ctx.logger?.warn?.('session history: 迟迟拿不到 connection 服务，界面路由未注册');
        return;
      }
      const timer = setTimeout(tryRegister, 500);
      timer.unref?.();
    };
    tryRegister();
    return () => {};
  }, 'session-history routes');
}