// 导入来源修复：新导入写真实模型路由，旧版 imported 来源由兼容适配器接手。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSession } from '../lib/deepseek/parse.mjs';
import { mapSession, assertInvariants } from '../lib/map/events.mjs';
import {
  LEGACY_MODEL, LEGACY_PROVIDER, createLegacyModelAdapter, hasLegacyImportedSessions,
  installLegacyModelAdapter, recordNeedsLegacy, resolveImportModelSource, resolveLegacyTarget,
} from '../lib/host/model-source.mjs';

const raw = {
  id: 'model-source-fixture', title: '模型来源',
  inserted_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:01:00Z',
  messages: [
    { role: 'USER', inserted_at: '2026-01-01T00:00:00Z', fragments: [{ type: 'REQUEST', content: '你好' }] },
    { role: 'ASSISTANT', inserted_at: '2026-01-01T00:00:30Z', fragments: [{ type: 'RESPONSE', content: '你好。' }] },
  ],
};

const mapped = mapSession(parseSession(raw), {
  sessionId: 'session-model-source', cwd: '/tmp', modelSource: { provider: 'real', model: 'real-1' },
});
assertInvariants(mapped.header, mapped.events);
const assistants = mapped.events.filter(event => event.type === 'assistant/message');
assert.equal(assistants.length, 1);
assert.deepEqual(assistants[0].data.message.source, { kind: 'model', provider: 'real', model: 'real-1' });

const fallback = mapSession(parseSession(raw), { sessionId: 'session-legacy', cwd: '/tmp' });
assert.deepEqual(fallback.events.find(event => event.type === 'assistant/message').data.message.source,
  { kind: 'model', provider: LEGACY_PROVIDER, model: LEGACY_MODEL });

const llm = {
  providers: [{ id: 'real', name: 'Real' }],
  async resolveModelInfo(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: 128000 } };
  },
  listProviders() { return this.providers; },
  async listModels() { return []; },
  stream(options) {
    return (async function* () {
      yield { type: 'text', text: options.provider + '/' + options.model };
    })();
  },
};
const defaultCtx = {
  get(key) {
    if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'real', model: 'real-1' }) };
    if (key === 'llm') return llm;
    return undefined;
  },
};
assert.deepEqual(resolveImportModelSource(defaultCtx), { provider: 'real', model: 'real-1' });
llm.providers = [];
assert.equal(resolveImportModelSource(defaultCtx), undefined);
llm.providers = [{ id: 'real', name: 'Real' }];

assert.equal(recordNeedsLegacy({ sessionId: 's' }), true);
assert.equal(recordNeedsLegacy({ sessionId: 's', modelSource: 'imported/deepseek-history' }), true);
assert.equal(recordNeedsLegacy({ sessionId: 's', modelSource: 'real/real-1' }), false);

const idmap = { records: () => [{ sessionId: 'old', modelSource: 'imported/deepseek-history' }] };
assert.equal(await hasLegacyImportedSessions({ idmap, persistence: { stat: async id => id === 'old' ? {} : undefined } }), true);
assert.equal(await hasLegacyImportedSessions({ idmap, persistence: { stat: async () => undefined } }), false);
assert.equal(await hasLegacyImportedSessions({ idmap: { records: () => [] }, persistence: { stat: async () => ({}) } }), false);

assert.deepEqual(await resolveLegacyTarget(defaultCtx, { llm }), { provider: 'real', model: 'real-1' });
const adapter = createLegacyModelAdapter({ ctx: defaultCtx, llm });
assert.deepEqual(adapter.providerInfo(LEGACY_PROVIDER), { id: LEGACY_PROVIDER, name: '旧版导入兼容' });
assert.deepEqual(await adapter.listModels(), []);
const info = await adapter.resolveModel(LEGACY_PROVIDER, LEGACY_MODEL);
assert.equal(info.provider, LEGACY_PROVIDER);
assert.equal(info.id, LEGACY_MODEL);
assert.equal(info.context.contextWindow, 128000);
const chunks = [];
for await (const chunk of adapter.stream({ provider: LEGACY_PROVIDER, model: LEGACY_MODEL, sessionId: 'session-old', messages: [] })) chunks.push(chunk);
assert.deepEqual(chunks, [{ type: 'text', text: 'real/real-1' }]);

let registered;
const effectCtx = {
  effect(fn) { const dispose = fn(); this.disposer = dispose; },
  get(key) { return key === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'real', model: 'real-1' }) } : undefined; },
};
const registerLlm = {
  ...llm,
  registerAdapter(providers, instance) {
    registered = { providers, instance };
    return () => { registered = undefined; };
  },
};
assert.equal(installLegacyModelAdapter({ ctx: effectCtx, llm: registerLlm, logger: { warn() {} } }), true);
assert.equal(registered.providers[0], LEGACY_PROVIDER);
assert.equal(registered.instance.providerInfo(LEGACY_PROVIDER).id, LEGACY_PROVIDER);
effectCtx.disposer();
assert.equal(registered, undefined);

const dir = mkdtempSync(join(tmpdir(), 'model-source-'));
try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
console.log('MODEL_SOURCE_TEST_OK');
