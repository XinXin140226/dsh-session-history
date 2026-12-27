// 0.5.5：工具调用导入、阶段拆分、工具结果与导出回原。
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { Context } from '@deepseek-ai/cordis';
import { apply as jsonlPlugin } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4';
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session';
import { buildZip } from '../lib/zip/writer.mjs';
import { openZip } from '../lib/zip/reader.mjs';
import { readCatalog, runImport } from '../lib/plan/importer.mjs';
import { runExport } from '../lib/plan/exporter.mjs';
import { IdMap } from '../lib/store/idmap.mjs';
import { TaskLock } from '../lib/store/lock.mjs';
import { TaskProgress } from '../lib/store/progress.mjs';
import { toolCallOf, toolStagesOf } from '../lib/deepseek/tools.mjs';

const TMP = '/tmp/test-tool-import';
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const T0 = Date.parse('2026-03-01T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const ORIGIN = 'origin-tool-1';
const OLD_SEARCH = '（检索 1 次 · 打开 1 页：example.com）';

const results = Array.from({ length: 25 }, (_, i) => ({
  title: '结果 ' + (i + 1),
  url: 'https://example.com/' + (i + 1),
  snippet: i === 0 ? '长'.repeat(1500) : '摘要 ' + (i + 1),
}));

const origin = {
  id: ORIGIN,
  title: '工具导入测试',
  pinned: false,
  current_message_id: 4,
  inserted_at: iso(T0),
  updated_at: iso(T0 + 3000),
  messages: [
    {
      id: 1, parent_id: null, role: 'USER', status: 'FINISHED', thinking_enabled: true,
      search_enabled: false, accumulated_token_usage: 0, inserted_at: iso(T0),
      fragments: [{ type: 'REQUEST', content: '帮我查两件事' }],
    },
    {
      id: 2, parent_id: 1, role: 'ASSISTANT', status: 'FINISHED', thinking_enabled: true,
      search_enabled: true, accumulated_token_usage: 120, inserted_at: iso(T0 + 1000),
      fragments: [
        { type: 'THINK', content: '先搜索再打开', elapsed_secs: 1.5 },
        { type: 'TOOL_SEARCH', stage_id: 's1', status: 'FINISHED', queries: ['测试检索'], results },
        { type: 'TOOL_OPEN', stage_id: 's1', status: 'FINISHED', url: 'https://example.com/open', title: '打开页', site_name: 'example', snippet: '页面摘要' },
        { type: 'THINK', content: '页内找不到就搜图' },
        { type: 'TOOL_FIND', stage_id: 's2', status: 'NO_RESULT', pattern: 'needle' },
        { type: 'TOOL_IMAGE_SEARCH', stage_id: 's3', status: 'WIP', results: [{ title: '图结果', source_page_url: 'https://img.example/1', snippet: '图摘要' }] },
        { type: 'READ_LINK', stage_id: 's4', results: [{ url: 'https://raw.example' }] },
        { type: 'PARTIAL_FILE_READ', stage_id: 's4', file_name: 'a.txt' },
        { type: 'TOOL_WEIRD', stage_id: 's5', status: 'FINISHED' },
        { type: 'RESPONSE', content: '最后回答' },
      ],
    },
    {
      id: 3, parent_id: 2, role: 'USER', status: 'FINISHED', thinking_enabled: true,
      search_enabled: false, accumulated_token_usage: 0, inserted_at: iso(T0 + 2000),
      fragments: [{ type: 'REQUEST', content: '再查一下' }],
    },
    {
      id: 4, parent_id: 3, role: 'ASSISTANT', status: 'FINISHED', thinking_enabled: true,
      search_enabled: true, accumulated_token_usage: 40, inserted_at: iso(T0 + 3000),
      fragments: [
        { type: 'THINK', content: '没有阶段编号的调用' },
        { type: 'TOOL_SEARCH', status: 'FINISHED', queries: ['第二个检索'], results: [{ title: '一条', url: 'https://two.example' }] },
        { type: 'RESPONSE', content: '第二个回答' },
      ],
    },
  ],
};
const zipPath = TMP + '/official.zip';
writeFileSync(zipPath, buildZip([
  { name: 'manifest.json', data: JSON.stringify({ export_format_version: 3 }) },
  { name: 'user.json', data: JSON.stringify({ user_id: '', email: null, mobile: { mobile_number: '', area_code: '' }, oauth_profiles: [] }) },
  { name: 'chat_session_index.json', data: JSON.stringify([{ id: origin.id, title: origin.title, pinned: false, message_count: origin.messages.length, inserted_at: origin.inserted_at, updated_at: origin.updated_at }]) },
  { name: 'chat_sessions/' + ORIGIN + '.json', data: JSON.stringify(origin) },
]));

const fails = [];
const check = (name, cond, extra) => {
  if (!cond) { fails.push(name + (extra === undefined ? '' : ' ' + extra)); console.log('FAIL', name, extra ?? ''); }
  else console.log('OK', name);
};

async function loadScenario(tag, withToolCalls) {
  const root = TMP + '/' + tag;
  mkdirSync(root, { recursive: true });
  const ctx = new Context();
  await ctx.plugin(jsonlPlugin, { root: root + '/sessions', compression: 'zstd' });
  const idmap = new IdMap(root + '/idmap.ndjson');
  const services = {
    persistence: ctx.sessionPersistence, idmap,
    lock: new TaskLock(root + '/task.lock'), progress: new TaskProgress(() => {}),
    params: { batchSize: 120 }, resolveCwd: () => root, presetIdFor: () => 'minimal',
    timeStrategy: 'original', includeToolLine: true, toolSummary: 'line', provenance: false,
    withImages: false,
    ...(withToolCalls === undefined ? {} : { withToolCalls }),
  };
  const result = await runImport({ zipPath, selectedIds: [ORIGIN], services });
  const sessionId = idmap.get(ORIGIN);
  let events = [];
  let header;
  try {
    const reader = await ctx.sessionPersistence.open(sessionId, 'read');
    const got = await reader.read();
    events = got.events ?? [];
    await reader.close();
    const row = (await ctx.sessionPersistence.list()).find(r => r.header.id === sessionId);
    header = row?.header;
  } catch (e) {
    check(tag + ' 读取会话', false, String(e?.message ?? e));
  }
  return { root, ctx, services, result, sessionId, events, header };
}

// 纯映射边界：缺状态按成功，FAILED 标错，结果总长封顶，未知类型不生成卡片。
const missingStatus = toolCallOf({ type: 'TOOL_SEARCH', queries: ['q'], results: [] });
check('缺状态按成功处理', missingStatus !== null && missingStatus.isError === false);
check('FAILED 带错误码', toolCallOf({ type: 'TOOL_OPEN', status: 'FAILED', url: 'https://x.example' })?.error?.code === 'FAILED');
const hugeCall = toolCallOf({ type: 'TOOL_SEARCH', status: 'FINISHED', queries: ['q'], results: Array.from({ length: 20 }, () => ({ title: 't', url: 'u', snippet: 'x'.repeat(2000) })) });
check('结果总长不超过 12000', hugeCall !== null && hugeCall.resultText.length <= 12000 && hugeCall.resultText.includes('结果过长'), 'len=' + hugeCall?.resultText.length);
check('未知工具类型不生成卡片', toolCallOf({ type: 'TOOL_WEIRD' }) === null);
const grouped = toolStagesOf([
  { type: 'REQUEST', content: 'q' },
  { type: 'TOOL_SEARCH', stage_id: 'a' },
  { type: 'TOOL_OPEN', stage_id: 'a' },
  { type: 'RESPONSE', content: 'a' },
]);
check('同 stage_id 合并为一组', grouped.stages.length === 2 && grouped.stages[0].toolCalls.length === 2 && grouped.stages[1].toolCalls.length === 0, JSON.stringify(grouped.stages.map(s => s.toolCalls.length)));

// 场景 1：默认开启工具调用导入，组内多调用共用一个步骤，组外调用独立成步。
const enabled = await loadScenario('enabled', undefined);
const r1 = enabled.result;
check('导入成功', r1.imported === 1 && r1.failed === 0, JSON.stringify(r1));
check('工具调用计数', r1.toolCalls === 5, String(r1.toolCalls));
check('工具失败计数', r1.toolFailures === 1, String(r1.toolFailures));
check('读取校验通过', (() => {
  try { restoreReleasedV4Artifact({ header: enabled.header, events: enabled.events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES); return true; }
  catch (e) { console.log('读取校验错误', e.message); return false; }
})());

const assistantEvents = enabled.events.filter(e => e.type === 'assistant/message');
const callEvents = enabled.events.filter(e => e.type === 'tool/call');
const resultEvents = enabled.events.filter(e => e.type === 'tool/result');
const callBlocks = assistantEvents.flatMap(e => (e.data?.message?.content ?? []).filter(b => b.type === 'tool-call'));
const toolNames = callBlocks.map(b => b.name);
check('助手消息按阶段拆分', assistantEvents.length === 6, String(assistantEvents.length));
check('工具调用事件数', callEvents.length === 5 && resultEvents.length === 5, callEvents.length + '/' + resultEvents.length);
check('工具卡内容块数', callBlocks.length === 5, String(callBlocks.length));
check('工具名映射', JSON.stringify(toolNames) === JSON.stringify(['deepseek_search', 'deepseek_open', 'deepseek_find', 'deepseek_image_search', 'deepseek_search']), JSON.stringify(toolNames));
check('参数是 JSON 对象', callBlocks.every(b => { try { return typeof JSON.parse(b.arguments) === 'object'; } catch { return false; } }));
check('第一组两个调用共用一个步骤', callEvents[0].data.step === callEvents[1].data.step && callEvents[0].data.step === 1, JSON.stringify(callEvents.slice(0, 2).map(e => e.data.step)));
check('三组工具使用三个步骤', new Set(callEvents.slice(0, 4).map(e => e.data.turn + ':' + e.data.step)).size === 3, JSON.stringify(callEvents.slice(0, 4).map(e => e.data.turn + ':' + e.data.step)));
check('第二轮的阶段编号重新开始', callEvents[4].data.turn === 2 && callEvents[4].data.step === 1, JSON.stringify(callEvents[4].data));
check('调用与内容块 id 对齐', JSON.stringify(callBlocks.map(b => b.id)) === JSON.stringify(callEvents.map(e => e.data.callId)));
check('调用与内容块参数对齐', callBlocks.every((b, i) => b.arguments === callEvents[i].data.arguments));
const resultByCall = new Map(resultEvents.map(e => [e.data.message.toolCallId, e]));
check('结果按 callId 对齐', callEvents.every(e => resultByCall.has(e.data.callId)));
check('结果关联调用事件 seq', resultEvents.every(e => {
  const call = callEvents.find(c => c.data.callId === e.data.message.toolCallId);
  return e.sourceEventSeqs?.length === 1 && e.sourceEventSeqs[0] === call.seq;
}));
check('工具结果都带 append', resultEvents.every(e => e.surfaceOp === 'append'));
check('来源关系正确', resultEvents.every(e => e.data.message.source?.kind === 'tool' && e.data.message.source.callId === e.data.message.toolCallId));

const searchResult = resultByCall.get(callEvents[0].data.callId);
const openResult = resultByCall.get(callEvents[1].data.callId);
const findResult = resultByCall.get(callEvents[2].data.callId);
const imageResult = resultByCall.get(callEvents[3].data.callId);
const searchText = searchResult?.data.message.content.map(b => b.text).join('\n') ?? '';
check('搜索结果只列前 20 条并提示剩余', searchText.includes('结果 20') && searchText.includes('还有 5 条结果未列出') && !searchText.includes('结果 21'), searchText.slice(-300));
check('长摘要被截断', searchText.includes('…') && searchText.length < 4000, 'len=' + searchText.length);
check('打开结果包含标题和链接', (openResult?.data.message.content[0]?.text ?? '').includes('打开页') && (openResult?.data.message.content[0]?.text ?? '').includes('https://example.com/open'));
check('NO_RESULT 不标成失败', findResult?.data.message.isError !== true && !findResult?.data.error, JSON.stringify(findResult?.data.message));
check('WIP 标成失败并带错误码', imageResult?.data.message.isError === true && imageResult?.data.error?.code === 'WIP', JSON.stringify(imageResult?.data));
check('失败结果数量', resultEvents.filter(e => e.data.message.isError === true).length === 1);

const rawAssistant = assistantEvents.filter(e => e.data?.dshImport?.raw);
const skipAssistants = assistantEvents.filter(e => e.data?.dshImport?.skipExport === true);
check('每条原始助手消息只挂一次 raw', rawAssistant.length === 2, String(rawAssistant.length));
check('拆分出的后续段标记 skipExport', skipAssistants.length === 4, String(skipAssistants.length));
check('第一段带 raw 后续段不带', assistantEvents.filter(e => e.data?.turn === 1).every((e, i) => (i === 0 ? Boolean(e.data?.dshImport?.raw) : e.data?.dshImport?.skipExport === true)), JSON.stringify(assistantEvents.filter(e => e.data?.turn === 1).map(e => Object.keys(e.data?.dshImport ?? {}))));

// 全部步骤必须闭合，数量与拆出的助手消息一致。
const stepsStarted = enabled.events.filter(e => e.type === 'step/start').map(e => e.data.turn + ':' + e.data.step);
const stepsEnded = enabled.events.filter(e => e.type === 'step/end').map(e => e.data.turn + ':' + e.data.step);
check('步骤开始与结束一一对应', JSON.stringify(stepsStarted) === JSON.stringify(stepsEnded), JSON.stringify({ stepsStarted, stepsEnded }));
check('第一轮四个步骤，第二轮两个步骤', stepsStarted.filter(s => s.startsWith('1:')).length === 4 && stepsStarted.filter(s => s.startsWith('2:')).length === 2, JSON.stringify(stepsStarted));

// 导出时跳过拆分出来的重复段，恢复原始 DeepSeek 消息。
const outPath = enabled.root + '/export.zip';
const exp = await runExport({
  sessionIds: [enabled.sessionId], outPath,
  services: {
    persistence: enabled.ctx.sessionPersistence, lock: new TaskLock(enabled.root + '/exp.lock'),
    progress: new TaskProgress(() => {}), isImported: () => true, originalOf: () => undefined,
  },
});
const z = await openZip(outPath);
const msgName = [...z.entries.keys()].find(n => /^chat_sessions\/[^/]+\.json$/.test(n));
const exported = JSON.parse(await z.read(msgName));
const exportedRaw = JSON.stringify(exported);
await z.close();
check('导出成功', exp.exported === 1 && exp.failed === 0, JSON.stringify(exp));
check('导出恢复原始消息数', exported.messages.length === 4, String(exported.messages.length));
check('导出片段与原始完全一致', JSON.stringify(exported.messages) === JSON.stringify(origin.messages));
check('导出不泄漏内部字段', !exportedRaw.includes('dshImport') && !exportedRaw.includes('skipExport'));

// 场景 2：关闭工具调用导入，保持旧的一行摘要行为，仍可原样导出。
const legacy = await loadScenario('legacy', false);
check('关闭后导入成功', legacy.result.imported === 1 && legacy.result.failed === 0, JSON.stringify(legacy.result));
check('关闭后没有工具事件', !legacy.events.some(e => e.type === 'tool/call' || e.type === 'tool/result'));
check('关闭后助手消息不拆分', legacy.events.filter(e => e.type === 'assistant/message').length === 2, String(legacy.events.filter(e => e.type === 'assistant/message').length));
const legacyText = legacy.events.filter(e => e.type === 'assistant/message').flatMap(e => e.data?.message?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
check('关闭后保留摘要', legacyText.includes(OLD_SEARCH), legacyText.slice(0, 500));
const legacyOut = legacy.root + '/export.zip';
const legacyExp = await runExport({
  sessionIds: [legacy.sessionId], outPath: legacyOut,
  services: {
    persistence: legacy.ctx.sessionPersistence, lock: new TaskLock(legacy.root + '/exp.lock'),
    progress: new TaskProgress(() => {}), isImported: () => true, originalOf: () => undefined,
  },
});
const lz = await openZip(legacyOut);
const lmsgName = [...lz.entries.keys()].find(n => /^chat_sessions\/[^/]+\.json$/.test(n));
const legacyExported = JSON.parse(await lz.read(lmsgName));
await lz.close();
check('关闭后导出仍为原始片段', legacyExp.exported === 1 && JSON.stringify(legacyExported.messages) === JSON.stringify(origin.messages));

// 场景 3：原包里的工具调用被关闭时无 raw 丢失，目录仍能识别。
const cat = await readCatalog(zipPath);
check('目录识别导入包', cat.length === 1 && cat[0].originId === ORIGIN, JSON.stringify(cat));

await enabled.ctx.fiber.dispose();
await legacy.ctx.fiber.dispose();
rmSync(TMP, { recursive: true, force: true });

if (fails.length > 0) {
  console.log('TOOL_IMPORT_FAIL', fails.length, fails.join('; '));
  process.exit(1);
}
console.log('TOOL_IMPORT_OK');
