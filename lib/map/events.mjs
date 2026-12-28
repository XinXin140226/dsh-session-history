// 归一化会话到 DSH 会话事件的纯映射。
// 校验规则来源（0.2.2-rc.1 实测）：
// - 头部必须 version=4, isSeeded 布尔, cwd 绝对路径, createdAt 非负安全整数
// - surface 事件必须带 surfaceOp:'append'
// - user/message: data 即消息，须有 id、role='user'、source.kind、content 数组
// - assistant/message: data.message 须有 id、role='assistant'、source={kind:'model',provider,model}、content 数组
// - tool/call 是日志事件，tool/result 是 surface append 事件，message.source 必须指向同一个 callId
// - seq 从 0 起连续
import { randomUUID } from 'node:crypto';

export const PROVIDER_TAG = 'imported';
export const MODEL_TAG = 'deepseek-history';

function contentBlock(kind, text) {
  return kind === 'reasoning'
    ? { type: 'reasoning', text }
    : { type: 'text', text };
}

// 原始 DeepSeek 消息原样挂在 DSH 消息事件的 dshImport 字段里。
// DSH 会忽略未知字段并原样读回，导出时优先用它还原工具检索、内容提示等。
function annotateRaw(raw, imageRefs) {
  if (raw === undefined || raw === null || typeof raw !== 'object') return undefined;
  const clone = structuredClone(raw);
  if (Array.isArray(clone.fragments)) {
    for (const frag of clone.fragments) {
      if (frag?.type !== 'FILE' || !Array.isArray(frag.files)) continue;
      for (const file of frag.files) {
        if (!file || typeof file !== 'object') continue;
        // 外部 ZIP 中的同名字段不是宿主附件引用，只认本次 saveImage 的结果。
        delete file.dsh_attachment_id;
        const ref = typeof file.export_path === 'string' ? imageRefs?.get(file.export_path) : undefined;
        if (ref !== undefined) {
          const id = String(ref.attachmentId ?? ref.id ?? '').replace(/^sha256:/, '');
          if (id !== '') file.dsh_attachment_id = id;
        }
      }
    }
  }
  return clone;
}

// 事件工厂：surface 事件带 append 标记
function makeEmitter() {
  let seq = 0;
  return (type, data, surface) => {
    const event = { type, seq: seq++, time: 0, data };
    if (surface) event.surfaceOp = 'append';
    return event;
  };
}

// 模型来源必须是两个非空字符串。缺失时退回旧版标记，避免旧调用方直接失效。
function sourceOf(value) {
  if (value && typeof value.provider === 'string' && value.provider !== ''
    && typeof value.model === 'string' && value.model !== '') {
    return { provider: value.provider, model: value.model };
  }
  return { provider: PROVIDER_TAG, model: MODEL_TAG };
}

// times：为每条事件定时间戳。基准取轮次的用户消息时间，逐条递增 1 毫秒保证单调。
export function mapSession(parsed, options = {}) {
  const {
    sessionId = 'session-' + randomUUID(),
    cwd = '/tmp',
    createdAtMs = parsed.insertedAtMs ?? Date.now(),
    presetId,
    includeToolLine = true,
    provenance = true,
    provenanceText,
    // 图片引用由调用方注入：Map<exportPath, ImageAttachmentRef>
    imageRefs = new Map(),
    // 把 DeepSeek 工具片段拆成 DSH 的工具调用步骤
    importToolCalls = false,
    // 助手消息的模型来源。不给时保留旧版标记，兼容旧测试和旧调用方。
    modelSource,
  } = options;

  const emit = makeEmitter();
  const events = [];
  const messageSeqs = []; // user/message 事件 seq，供 session/title 引用
  const stats = {
    turns: 0, userMessages: 0, assistantMessages: 0,
    reasoningBlocks: 0, textBlocks: 0, toolLines: 0,
    toolCalls: 0, toolFailures: 0, toolResults: 0,
    images: 0, placeholderFiles: 0,
  };

  // 会话级原始信息挂在第一条消息事件上（头部不允许额外字段）
  const importSession = {
    originId: parsed.originId,
    title: parsed.title,
    pinned: parsed.pinned === true,
    inserted_at: parsed.rawInsertedAt,
    updated_at: parsed.rawUpdatedAt,
    current_message_id: parsed.currentMessageId,
  };
  let sessionMetaWritten = false;
  const dshImportOf = (raw, opts = {}) => {
    const out = {};
    if (opts.skipExport === true) {
      out.skipExport = true;
      return out;
    }
    const annotated = annotateRaw(raw, imageRefs);
    if (annotated !== undefined) out.raw = annotated;
    if (!sessionMetaWritten) {
      out.session = importSession;
      sessionMetaWritten = true;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  // 来源说明的文案。它必须落在已打开的 turn 与 step 内，所以在第一轮 step/start 之后写入。
  const provenanceBody = provenanceText ?? '本会话由 DeepSeek 导出的聊天记录转换而来，共 ' + parsed.turns.length + ' 轮。原始标题：' + (parsed.title ?? '未命名') + '。历史消息按原文保留，回复请接着对话往下说。';
  let provenanceWritten = false;

  const fileBlocksOf = (files) => {
    const blocks = [];
    for (const f of files) {
      const ref = f.exportPath ? imageRefs.get(f.exportPath) : undefined;
      if (ref) {
        blocks.push({ type: 'image', attachment: ref });
        stats.images += 1;
      } else {
        blocks.push({ type: 'text', text: '[附件：' + f.name + ']' });
        stats.placeholderFiles += 1;
      }
    }
    return blocks;
  };

  const flattenSteps = (step) => {
    const stages = importToolCalls && Array.isArray(step.toolStages)
      && step.toolStages.some(stage => Array.isArray(stage.toolCalls) && stage.toolCalls.length > 0)
      ? step.toolStages
      : null;
    if (stages === null) {
      return [{
        blocks: step.blocks,
        files: step.files,
        raw: step.raw,
        skipExport: false,
        legacy: true,
        toolLine: step.toolLine,
        atMs: step.atMs,
      }];
    }
    return stages.map((stage, index) => ({
      blocks: stage.blocks,
      files: index === stages.length - 1 ? step.files : [],
      raw: index === 0 ? step.raw : undefined,
      skipExport: index > 0,
      legacy: false,
      toolLine: undefined,
      atMs: step.atMs,
    }));
  };

  for (const turn of parsed.turns) {
    if (turn.steps.length === 0 && turn.userText === '' && turn.userFiles.length === 0) continue;
    stats.turns += 1;
    const turnNo = stats.turns;
    const baseTime = turn.userAtMs ?? createdAtMs;
    let t = baseTime;

    events.push(emit('turn/start', { turn: turnNo }, false));
    events[events.length - 1].time = t;

    // 每个 turn 先打开 step 1，用户消息要落在已打开的 step 内。
    let stepNo = 1;
    events.push(emit('step/start', { turn: turnNo, step: 1 }, false));
    events[events.length - 1].time = t;

    // DSH 要求第一条 surface 是受保护的 system/message。后续发消息时
    // agent-loop 会替换这个头；缺了它，追加 system/message 会被格式校验拒绝。
    if (turnNo === 1) {
      const systemEvent = emit('system/message', {
        turn: 1,
        step: 1,
        message: {
          id: randomUUID(),
          role: 'system',
          content: [],
          source: { kind: 'system-prompt' },
        },
      }, true);
      systemEvent.time = t;
      events.push(systemEvent);
    }

    // 用户消息
    if (turn.userText !== '' || turn.userFiles.length > 0) {
      const content = [];
      if (turn.userText !== '') content.push({ type: 'text', text: turn.userText });
      content.push(...fileBlocksOf(turn.userFiles));
      const userData = {
        content,
        source: { kind: 'user', rpcId: randomUUID(), clientTimeZone: options.clientTimeZone },
        role: 'user',
        id: randomUUID(),
      };
      const userImport = dshImportOf(turn.userRaw);
      if (userImport !== undefined) userData.dshImport = userImport;
      const userEvent = emit('user/message', userData, true);
      userEvent.time = t;
      messageSeqs.push(userEvent.seq);
      events.push(userEvent);
      stats.userMessages += 1;
    }

    const dshSteps = [];
    for (const step of turn.steps) dshSteps.push(...flattenSteps(step));

    // 第一条助手消息沿用已经打开的 step 1，后面的消息依次开 step 2、3。
    for (let i = 0; i < dshSteps.length; i += 1) {
      const step = dshSteps[i];
      if (i > 0) {
        stepNo += 1;
        events.push(emit('step/start', { turn: turnNo, step: stepNo }, false));
        events[events.length - 1].time = step.atMs ?? t;
      }

      // 来源说明插在第一个已打开的 step 内，用 developer 身份承载，不覆盖系统提示
      if (provenance && !provenanceWritten) {
        provenanceWritten = true;
        const provEvent = emit('developer/message', {
          turn: turnNo,
          step: stepNo,
          message: {
            id: randomUUID(),
            role: 'developer',
            source: { kind: 'developer' },
            content: [{ type: 'text', text: provenanceBody }],
          },
        }, true);
        provEvent.time = step.atMs ?? t;
        events.push(provEvent);
      }

      const blocks = [];
      const toolEvents = [];
      if (step.legacy) {
        for (const b of step.blocks) {
          blocks.push(contentBlock(b.kind, b.text));
          if (b.kind === 'reasoning') stats.reasoningBlocks += 1; else stats.textBlocks += 1;
        }
        if (includeToolLine && step.toolLine) {
          blocks.push({ type: 'text', text: step.toolLine });
          stats.toolLines += 1;
        }
      } else {
        for (const b of step.blocks) {
          if (b.kind === 'tool-call' && b.call) {
            const call = b.call;
            call.callId = 'call_' + randomUUID();
            blocks.push({ type: 'tool-call', id: call.callId, name: call.name, arguments: call.arguments });
            stats.toolCalls += 1;
            if (call.isError) stats.toolFailures += 1;
            toolEvents.push(call);
          } else {
            blocks.push(contentBlock(b.kind, b.text));
            if (b.kind === 'reasoning') stats.reasoningBlocks += 1; else stats.textBlocks += 1;
          }
        }
      }
      blocks.push(...fileBlocksOf(step.files));

      const assistantData = {
        turn: turnNo,
        step: stepNo,
        // DSH 还原会话时要求 assistant/message 带 settlement 字段 stream（数组）；
        // 导入的是完整消息、没有增量流，故给空数组表示“无流式增量”。
        stream: [],
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: blocks,
          source: { kind: 'model', ...sourceOf(modelSource) },
        },
      };
      const assistantImport = step.skipExport
        ? dshImportOf(undefined, { skipExport: true })
        : dshImportOf(step.raw);
      if (assistantImport !== undefined) assistantData.dshImport = assistantImport;
      const assistantEvent = emit('assistant/message', assistantData, true);
      assistantEvent.time = step.atMs ?? t;
      events.push(assistantEvent);
      stats.assistantMessages += 1;

      // 工具调用和工具结果紧跟所属助手消息，落在同一个 step 内
      for (const call of toolEvents) {
        const callEvent = emit('tool/call', {
          turn: turnNo,
          step: stepNo,
          callId: call.callId,
          name: call.name,
          arguments: call.arguments,
        }, false);
        callEvent.time = step.atMs ?? t;
        events.push(callEvent);

        const toolMessage = {
          id: randomUUID(),
          role: 'tool',
          source: { kind: 'tool', callId: call.callId },
          toolCallId: call.callId,
          content: [{ type: 'text', text: call.resultText === '' ? '没有结果。' : call.resultText }],
        };
        if (call.isError) toolMessage.isError = true;
        const resultData = { turn: turnNo, step: stepNo, message: toolMessage };
        if (call.isError && call.error !== undefined) resultData.error = call.error;
        const resultEvent = emit('tool/result', resultData, true);
        resultEvent.time = step.atMs ?? t;
        resultEvent.sourceEventSeqs = [callEvent.seq];
        events.push(resultEvent);
        stats.toolResults += 1;
      }

      if (i < dshSteps.length - 1) {
        events.push(emit('step/end', { turn: turnNo, step: stepNo }, false));
        events[events.length - 1].time = step.atMs ?? t;
      }
    }

    // 没有助手消息或最后一条助手消息之后，关闭当前 step 再结束 turn。
    events.push(emit('step/end', { turn: turnNo, step: stepNo }, false));
    events[events.length - 1].time = dshSteps.at(-1)?.atMs ?? t;

    events.push(emit('turn/end', { turn: turnNo, reason: { kind: 'completed' } }, false));
    events[events.length - 1].time = dshSteps.at(-1)?.atMs ?? t;
  }

  // 标题事件
  const title = parsed.title ?? parsed.turns.find(t => t.userText)?.userText.slice(0, 30) ?? '导入的会话';
  const titleEvent = emit('session/title', {
    title,
    messageSeqs,
    source: { kind: 'fallback' },
  }, false);
  titleEvent.time = parsed.updatedAtMs ?? createdAtMs;
  events.push(titleEvent);

  // 时间单调化：逐条检查，非递减则推进 1 毫秒
  let last = events[0]?.time ?? createdAtMs;
  for (const e of events) {
    if (e.time < last) e.time = last;
    last = e.time;
  }

  // 无损 JSON 保险：递归剔除 undefined 属性，杜绝序列化丢字段
  const compact = (value) => {
    if (Array.isArray(value)) return value.map(compact).filter(v => v !== undefined);
    if (value !== null && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        out[k] = compact(v);
      }
      return out;
    }
    return value;
  };
  for (const e of events) {
    const c = compact(e);
    e.data = c.data;
    if (c.surfaceOp !== undefined) e.surfaceOp = c.surfaceOp;
    if (c.sourceEventSeqs !== undefined) e.sourceEventSeqs = c.sourceEventSeqs;
  }

  const header = {
    version: 4,
    id: sessionId,
    createdAt: createdAtMs,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
  };
  // 只有拿到真实存在的预设 id 才写：省略这个键，DSH 会按默认预设跑
  if (typeof presetId === 'string' && presetId !== '') header.agentPreset = presetId;

  return { header, events, title, stats };
}

// 本地不变量自检，映射后立即调用，任何一条失败说明映射层有 bug
export function assertInvariants(header, events) {
  const known = new Set([
    'user/message', 'assistant/message', 'system/message', 'turn/start', 'turn/end',
    'step/start', 'step/end', 'session/title', 'developer/message', 'tool/call', 'tool/result',
  ]);
  const surfaceTypes = new Set(['user/message', 'assistant/message', 'developer/message', 'system/message', 'tool/result']);
  events.forEach((e, i) => {
    if (e.seq !== i) throw new Error('seq 不连续：位置 ' + i + ' 的 seq 是 ' + e.seq);
    if (!known.has(e.type)) throw new Error('白名单外的事件类型：' + e.type);
    if (!Number.isSafeInteger(e.time)) throw new Error('时间不是安全整数：seq ' + e.seq);
    if (e.surfaceOp !== undefined && !surfaceTypes.has(e.type)) {
      throw new Error('surface 标记出现在非消息事件上：' + e.type);
    }
    if (e.type === 'user/message') {
      const d = e.data;
      if (typeof d.id !== 'string' || d.id === '') throw new Error('user/message 缺 id：seq ' + e.seq);
      if (d.role !== 'user') throw new Error('user/message 角色不对：seq ' + e.seq);
      if (!Array.isArray(d.content)) throw new Error('user/message 缺 content：seq ' + e.seq);
      if (typeof d.source?.kind !== 'string' || d.source.kind === '') throw new Error('user/message 缺 source：seq ' + e.seq);
    }
    if (e.type === 'developer/message') {
      const m = e.data.message;
      if (typeof m?.id !== 'string' || m.id === '') throw new Error('developer/message 缺消息 id：seq ' + e.seq);
      if (m.role !== 'developer') throw new Error('developer/message 角色必须是 developer：seq ' + e.seq);
      if (!Array.isArray(m.content)) throw new Error('developer/message 缺 content：seq ' + e.seq);
      if (typeof m.source?.kind !== 'string' || m.source.kind === '') throw new Error('developer/message 缺 source：seq ' + e.seq);
    }
    if (e.type === 'system/message') {
      const m = e.data.message;
      if (typeof m?.id !== 'string' || m.id === '') throw new Error('system/message 缺消息 id：seq ' + e.seq);
      if (m.role !== 'system') throw new Error('system/message 角色必须是 system：seq ' + e.seq);
      if (!Array.isArray(m.content)) throw new Error('system/message 缺 content：seq ' + e.seq);
      if (m.source?.kind !== 'system-prompt') throw new Error('system/message 来源必须是 system-prompt：seq ' + e.seq);
    }
    if (e.type === 'assistant/message') {
      const m = e.data.message;
      if (typeof m.id !== 'string' || m.id === '') throw new Error('assistant/message 缺消息 id：seq ' + e.seq);
      if (m.role !== 'assistant') throw new Error('assistant/message 角色不对：seq ' + e.seq);
      if (!Array.isArray(m.content)) throw new Error('assistant/message 缺 content：seq ' + e.seq);
      for (const block of m.content) {
        if (block?.type !== 'tool-call') continue;
        if (typeof block.id !== 'string' || block.id === '') throw new Error('assistant/message 的 tool-call 缺 id：seq ' + e.seq);
        if (typeof block.name !== 'string' || block.name === '') throw new Error('assistant/message 的 tool-call 缺 name：seq ' + e.seq);
        if (typeof block.arguments !== 'string') throw new Error('assistant/message 的 tool-call 缺 arguments：seq ' + e.seq);
      }
      const s = m.source;
      if (s?.kind !== 'model' || typeof s.provider !== 'string' || s.provider === '' || typeof s.model !== 'string' || s.model === '') {
        throw new Error('assistant/message 缺模型来源：seq ' + e.seq);
      }
      // settlement 字段：DSH 0.2.2 起 Session 还原会校验这三个字段，缺 stream 会让整段历史打不开
      if (!Number.isSafeInteger(e.data.turn) || e.data.turn < 0 || !Number.isSafeInteger(e.data.step) || e.data.step < 0) {
        throw new Error('assistant/message 的 turn/step 必须是非负安全整数：seq ' + e.seq);
      }
      if (!Array.isArray(e.data.stream)) throw new Error('assistant/message 缺 stream 数组：seq ' + e.seq);
    }
    if (e.type === 'tool/call') {
      if (typeof e.data.callId !== 'string' || e.data.callId === '') throw new Error('tool/call 缺 callId：seq ' + e.seq);
      if (typeof e.data.name !== 'string' || e.data.name === '') throw new Error('tool/call 缺 name：seq ' + e.seq);
      if (typeof e.data.arguments !== 'string') throw new Error('tool/call 缺 arguments：seq ' + e.seq);
      if (e.surfaceOp !== undefined) throw new Error('tool/call 不能是 surface 事件：seq ' + e.seq);
    }
    if (e.type === 'tool/result') {
      const m = e.data.message;
      if (e.surfaceOp !== 'append') throw new Error('tool/result 缺 append 标记：seq ' + e.seq);
      if (typeof m?.id !== 'string' || m.id === '') throw new Error('tool/result 缺消息 id：seq ' + e.seq);
      if (m.role !== 'tool') throw new Error('tool/result 角色必须是 tool：seq ' + e.seq);
      if (typeof m.toolCallId !== 'string' || m.toolCallId === '') throw new Error('tool/result 缺 toolCallId：seq ' + e.seq);
      if (m.source?.kind !== 'tool' || m.source.callId !== m.toolCallId) {
        throw new Error('tool/result 的 source 没有对齐 toolCallId：seq ' + e.seq);
      }
      if (!Array.isArray(m.content)) throw new Error('tool/result 缺 content：seq ' + e.seq);
      if (e.data.error !== undefined && m.isError !== true) throw new Error('tool/result 带 error 但 isError 不是 true：seq ' + e.seq);
    }
  });
  for (const e of events) {
    if (surfaceTypes.has(e.type) && e.surfaceOp !== 'append') {
      throw new Error('surface 事件缺 append 标记：seq ' + e.seq);
    }
  }
  const surfaceEvents = events.filter(e => surfaceTypes.has(e.type));
  if (surfaceEvents.length > 0) {
    if (surfaceEvents[0].type !== 'system/message' || surfaceEvents[0].surfaceOp !== 'append') {
      throw new Error('导入事件的第一条 surface 必须是 system/message append');
    }
    if (surfaceEvents.filter(e => e.type === 'system/message').length !== 1) {
      throw new Error('导入事件必须且只能有一条 system/message 头');
    }
  }
  if (header.version !== 4) throw new Error('头部版本必须是 4');
  if (typeof header.isSeeded !== 'boolean') throw new Error('头部缺 isSeeded');
  // 只要求"绝对路径"，POSIX 的 / 与 Windows 的 C:\ / UNC 都要放行（跨平台导入）
  if (typeof header.cwd !== 'string' || !(header.cwd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(header.cwd) || header.cwd.startsWith('\\\\'))) {
    throw new Error('cwd 必须是绝对路径');
  }
  if (!Number.isSafeInteger(header.createdAt) || header.createdAt < 0) throw new Error('createdAt 非法');
  return true;
}
