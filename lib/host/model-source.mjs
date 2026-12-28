// 导入会话的模型来源，以及旧版导入的兼容路由。
//
// DSH 0.3 和 0.4 在压缩上下文时，会用最后一条助手消息的 source.provider 和
// source.model 选摘要模型。0.5.x 写入的 imported/deepseek-history 没有适配器，
// 从旧版导入的会话切换模型时会直接报 no adapter registered for provider "imported"。
// 新导入改为记录当前默认模型的真实路由；旧会话用一个只在需要时注册的兼容路由接手。

export const LEGACY_PROVIDER = 'imported';
export const LEGACY_MODEL = 'deepseek-history';
export const LEGACY_PROVIDER_NAME = '旧版导入兼容';

/** 只接受非空的 provider 和 model，和 DSH 消息来源的必填项保持一致。 */
export function validModelSource(value) {
  if (!value || typeof value !== 'object') return undefined;
  const { provider, model } = value;
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return undefined;
  return { provider, model };
}

/** 读当前默认模型，并确认 provider 已有适配器。读不到就返回 undefined。 */
export function resolveImportModelSource(ctx) {
  let selection;
  try { selection = ctx.get?.('agentDefaultModel')?.currentSelection?.(); } catch { /* 服务未加载 */ }
  const source = validModelSource(selection);
  if (source === undefined) return undefined;
  try {
    const llm = ctx.get?.('llm');
    if (typeof llm?.listProviders === 'function') {
      const providers = llm.listProviders();
      if (Array.isArray(providers) && !providers.some(p => p?.id === source.provider)) return undefined;
    }
  } catch { return undefined; }
  return source;
}

/** 幂等记录是否来自旧版导入，或者当时没有可取的真实模型来源。 */
export function recordNeedsLegacy(record) {
  if (!record || typeof record.sessionId !== 'string') return false;
  if (typeof record.modelSource !== 'string' || record.modelSource === '') return true;
  return record.modelSource.startsWith(LEGACY_PROVIDER + '/');
}

/**
 * 确认至少还有一个旧版导入会话真的存在于持久化里。
 * 记录不会随删除一起消失，所以不能只看幂等表；数量少时逐个 stat，数量多时查一次清单。
 */
export async function hasLegacyImportedSessions({ idmap, persistence }) {
  const legacy = idmap.records().filter(recordNeedsLegacy);
  if (legacy.length === 0) return false;
  if (legacy.length <= 16 && typeof persistence?.stat === 'function') {
    let uncertain = false;
    for (const rec of legacy) {
      try {
        if (await persistence.stat(rec.sessionId) !== undefined) return true;
      } catch { uncertain = true; /* 读不到状态时按仍存在处理 */ }
    }
    return uncertain;
  }
  if (typeof persistence?.list === 'function') {
    try {
      const rows = await persistence.list();
      const live = new Set();
      for (const row of rows ?? []) {
        const id = row?.header?.id ?? row?.id ?? row?.sessionId;
        if (typeof id === 'string') live.add(id);
      }
      return legacy.some(rec => live.has(rec.sessionId));
    } catch { /* 读不到清单时宁可启用兼容路由 */ }
  }
  return true;
}

function selectionFromAgent(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined;
  try {
    const agent = ctx.get?.('agents')?.get?.(sessionId);
    return validModelSource(agent?.model?.current?.());
  } catch { return undefined; }
}

function selectionFromDefault(ctx) {
  try { return validModelSource(ctx.get?.('agentDefaultModel')?.currentSelection?.()); } catch { return undefined; }
}

/** 摘要路由按以下顺序取：当前会话选中的模型、默认模型、第一个能列出模型的已注册 provider。 */
export async function resolveLegacyTarget(ctx, { sessionId, llm, signal } = {}) {
  const specific = selectionFromAgent(ctx, sessionId);
  if (specific !== undefined) return specific;
  const fallback = selectionFromDefault(ctx);
  if (fallback !== undefined) return fallback;
  const providers = Array.isArray(llm?.listProviders?.()) ? llm.listProviders() : [];
  for (const provider of providers.slice(0, 8)) {
    if (!provider || provider.id === LEGACY_PROVIDER) continue;
    try {
      const models = await llm.listModels(provider.id, signal);
      const model = Array.isArray(models) ? models.find(item => typeof item?.id === 'string' && item.id !== '') : undefined;
      if (model !== undefined) return { provider: provider.id, model: model.id };
    } catch { /* 换下一个 provider */ }
  }
  throw new Error('没有可用的模型来承接旧版导入会话的摘要，请先配置一个模型');
}

/**
 * DSH 的 LLM 适配器接口子集。只接管 imported/deepseek-history，
 * 不对其他 provider 做任何改写；listModels 为空，模型选择器不会列出它。
 */
export function createLegacyModelAdapter({ ctx, llm }) {
  return {
    providerInfo(provider) { return { id: provider, name: LEGACY_PROVIDER_NAME }; },
    async listModels() { return []; },
    async resolveModel(provider, model, signal) {
      const target = await resolveLegacyTarget(ctx, { llm, signal });
      const info = await llm.resolveModelInfo(target.provider, target.model, signal);
      return { ...info, provider, id: model, name: LEGACY_PROVIDER_NAME };
    },
    stream(options) {
      const run = async function* () {
        const target = await resolveLegacyTarget(ctx, { sessionId: options.sessionId, llm, signal: options.signal });
        const forwarded = { ...options, provider: target.provider, model: target.model };
        // 旧来源没有可用的推理强度记录，交给目标适配器自己的默认值。
        delete forwarded.reasoningEffort;
        yield* llm.stream(forwarded);
      };
      return run();
    },
  };
}

/** 注册兼容路由。已有同名 provider 时不动，避免和别的插件重复注册。 */
export function installLegacyModelAdapter({ ctx, llm, logger }) {
  if (typeof llm?.registerAdapter !== 'function') return false;
  try {
    const providers = llm.listProviders?.();
    if (Array.isArray(providers) && providers.some(provider => provider?.id === LEGACY_PROVIDER)) return false;
  } catch { /* 读不到列表也继续尝试注册 */ }
  ctx.effect(() => {
    let handle;
    try {
      handle = llm.registerAdapter([LEGACY_PROVIDER], createLegacyModelAdapter({ ctx, llm }));
    } catch (error) {
      logger?.warn?.('session history: 旧版导入兼容路由没有注册：%s', String(error?.message ?? error));
      return () => {};
    }
    return () => { try { handle?.(); } catch { /* 已经释放 */ } };
  }, 'session-history legacy model adapter');
  return true;
}
