// 交换格式：本插件自有的结构化数据，老版本导入端读它。
import { turnsFromEvents } from './turns.mjs';

// 导出的结构化数据：只保留能再导回来的最低限度，事件原样存最好，但体积大。
// 折中做法：存归一化后的轮次，字段固定，导入端不需要认识 DSH 事件格式。
export function toExchangeSession({ id, title, createdAt, events, imported }) {
  const turns = turnsFromEvents(events);
  return {
    schema: 'dsh-session-history/exchange',
    version: 1,
    origin: { sessionId: id, imported: Boolean(imported) },
    title,
    createdAt: Number.isFinite(createdAt) ? createdAt : undefined,
    turns: turns.map((turn) => ({
      index: turn.index,
      at: turn.at,
      model: turn.model,
      user: turn.user.map(b => (b.kind === 'text' ? { kind: 'text', text: b.text } : { kind: 'image', name: b.name })),
      assistant: turn.assistant.map(b => (b.kind === 'text' ? { kind: 'text', text: b.text }
        : b.kind === 'reasoning' ? { kind: 'reasoning', text: b.text }
          : { kind: 'image', name: b.name })),
    })),
  };
}

/** 导出 zip 的文件名：单个跟标题，多个用固定名加数量。 */
