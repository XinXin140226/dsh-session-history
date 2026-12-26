// 0.5.3 自测：导入会话必须带受保护的 system 头，旧版本映射可以重新导入。
import { Context } from '@deepseek-ai/cordis';
import { apply as jsonlPlugin } from '@deepseek-ai/dsh-session-persistence-jsonl';
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4';
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session';
import { mkdirSync, rmSync } from 'node:fs';
import { readCatalog, runImport } from '../lib/plan/importer.mjs';
import { IdMap } from '../lib/store/idmap.mjs';
import { TaskLock } from '../lib/store/lock.mjs';
import { TaskProgress } from '../lib/store/progress.mjs';
import { ensureFixtures } from './fixtures.mjs';

const FIX = ensureFixtures();
const ZIP = FIX.official;
const ROOT = '/tmp/test-continue-root';
const DATA = '/tmp/test-continue-data';
rmSync(ROOT, { recursive: true, force: true });
rmSync(DATA, { recursive: true, force: true });
mkdirSync(DATA, { recursive: true });

const ctx = new Context();
await ctx.plugin(jsonlPlugin, { root: ROOT, compression: 'zstd' });
const persistence = ctx.sessionPersistence;
const idmap = new IdMap(`${DATA}/idmap.ndjson`);
const lock = new TaskLock(`${DATA}/task.lock`);
const progress = new TaskProgress(() => {}, 50);
const services = {
  persistence, idmap, lock, progress,
  params: { batchSize: 120 },
  resolveCwd: () => ROOT,
  presetIdFor: () => 'minimal',
  timeStrategy: 'original',
  includeToolLine: true,
  provenance: true,
};

const fails = [];
const check = (name, cond, extra) => {
  if (!cond) {
    fails.push(name + (extra === undefined ? '' : ' ' + extra));
    console.log('FAIL', name, extra ?? '');
  } else {
    console.log('OK', name);
  }
};

const catalog = await readCatalog(ZIP);
const [firstOrigin, secondOrigin, thirdOrigin] = catalog.map(c => c.originId);
const s1 = await runImport({ zipPath: ZIP, selectedIds: [firstOrigin], services });
check('首轮导入成功', s1.imported === 1 && s1.failed === 0, JSON.stringify(s1));

const sessionId = idmap.get(firstOrigin);
const reader = await persistence.open(sessionId, 'read');
const { events } = await reader.read();
await reader.close();
const row = (await persistence.list()).find(s => s.header.id === sessionId);
const header = row?.header;

const SURFACE = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result']);
const head = events.find(e => SURFACE.has(e.type));
const firstUser = events.find(e => e.type === 'user/message');
const systemCount = events.filter(e => e.type === 'system/message').length;
check('第一条 surface 是 system/message', head?.type === 'system/message', head?.type);
check('system 头带 append', head?.surfaceOp === 'append', JSON.stringify(head?.surfaceOp));
check('system 在第一个用户消息之前', head !== undefined && firstUser !== undefined && head.seq < firstUser.seq, String(head?.seq) + '/' + String(firstUser?.seq));
check('system 头落在 turn 1 step 1 的已打开 step', events[0]?.type === 'turn/start' && events[0]?.data?.turn === 1
  && events[1]?.type === 'step/start' && events[1]?.data?.turn === 1 && events[1]?.data?.step === 1
  && events[2]?.type === 'system/message' && events[2]?.data?.turn === 1 && events[2]?.data?.step === 1);
check('system 头字段正确', head?.data?.message?.role === 'system'
  && head?.data?.message?.source?.kind === 'system-prompt'
  && Array.isArray(head?.data?.message?.content), JSON.stringify(head?.data?.message));
check('只有一条 system 头', systemCount === 1, String(systemCount));

// 当前读取路径必须能还原，并且下一轮替换 system 头后能继续写用户和助手消息。
try {
  restoreReleasedV4Artifact({ header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES);
  check('导入后读取校验通过', true);
} catch (e) {
  check('导入后读取校验通过', false, e.message);
}

const lastTurn = Math.max(...events.filter(e => e.type === 'turn/start').map(e => e.data.turn));
const nextTurn = lastTurn + 1;
let nextSeq = events.length;
let now = events.at(-1).time + 1000;
const continued = [
  { type: 'turn/start', seq: nextSeq++, time: now, data: { turn: nextTurn } },
  { type: 'step/start', seq: nextSeq++, time: now + 1, data: { turn: nextTurn, step: 1 } },
  {
    type: 'system/message', seq: nextSeq++, time: now + 2,
    surfaceOp: { op: 'replace', startSeq: head.seq, endSeq: head.seq },
    sourceEventSeqs: [head.seq],
    data: {
      turn: nextTurn, step: 1,
      message: { id: 'sys-continue', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: '测试系统提示' }] },
    },
  },
  {
    type: 'user/message', seq: nextSeq++, time: now + 3, surfaceOp: 'append',
    data: { id: 'user-continue', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
  },
  {
    type: 'assistant/message', seq: nextSeq++, time: now + 4, surfaceOp: 'append',
    data: {
      turn: nextTurn, step: 1, stream: [],
      message: { id: 'assistant-continue', role: 'assistant', source: { kind: 'model', provider: 'test', model: 'test' }, content: [{ type: 'text', text: '收到' }] },
    },
  },
  { type: 'step/end', seq: nextSeq++, time: now + 5, data: { turn: nextTurn, step: 1 } },
  { type: 'turn/end', seq: nextSeq++, time: now + 6, data: { turn: nextTurn, reason: { kind: 'completed' } } },
];
try {
  restoreReleasedV4Artifact({ header, events: [...events, ...continued], inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES);
  check('替换 system 头后继续对话校验通过', true);
} catch (e) {
  check('替换 system 头后继续对话校验通过', false, e.message);
}

// 反向用例：缺 system 头时，后续追加 system/message 必须报原来的错误。
const badEvents = [
  { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: 1000, data: { turn: 1, step: 1 } },
  {
    type: 'user/message', seq: 2, time: 1001, surfaceOp: 'append',
    data: { id: 'u-bad', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '坏会话' }] },
  },
  { type: 'step/end', seq: 3, time: 1002, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: 4, time: 1003, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'turn/start', seq: 5, time: 1004, data: { turn: 2 } },
  { type: 'step/start', seq: 6, time: 1004, data: { turn: 2, step: 1 } },
  {
    type: 'system/message', seq: 7, time: 1005, surfaceOp: 'append',
    data: { turn: 2, step: 1, message: { id: 'sys-bad', role: 'system', source: { kind: 'system-prompt' }, content: [] } },
  },
];
let badReason = '';
try {
  restoreReleasedV4Artifact({ header, events: badEvents, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES);
} catch (e) {
  badReason = String(e?.message ?? e);
}
check('缺 system 头时会报原错误', badReason.includes('system/message requires a protected first surface head'), badReason);

// 旧版映射没有 systemHead 标记，即使旧会话还在，也必须允许重新导入。
const oldMappedSession = idmap.get(firstOrigin);
idmap.record(secondOrigin, oldMappedSession, { title: '旧版本导入', kind: 'deepseek' });
const s2 = await runImport({ zipPath: ZIP, selectedIds: [secondOrigin], services });
check('旧版本映射可以重新导入', s2.imported === 1 && idmap.get(secondOrigin) !== oldMappedSession,
  JSON.stringify({ s2, mapped: idmap.get(secondOrigin) }));
check('重新导入后写入新标记', idmap.recordOf(secondOrigin)?.systemHead === true,
  JSON.stringify(idmap.recordOf(secondOrigin)));

// 带新标记但旧会话已被删掉的映射，也不能挡住重新导入。
idmap.record(thirdOrigin, 'session-deleted-old', { title: '已删除', kind: 'deepseek', systemHead: true });
const s3 = await runImport({ zipPath: ZIP, selectedIds: [thirdOrigin], services });
check('映射指向已删除会话时可以重新导入', s3.imported === 1 && idmap.get(thirdOrigin) !== 'session-deleted-old',
  JSON.stringify({ s3, mapped: idmap.get(thirdOrigin) }));

if (fails.length > 0) {
  console.log('CONTINUE_FAIL', fails.length, fails.join('; '));
  process.exit(1);
}
console.log('CONTINUE_OK');
