// 会话事件流提取：DSH 事件流变成可导出的轮次。
// 会话事件流提取成可导出的轮次结构
export function turnsFromEvents(events) {
  const turns = [];
  let current = null;
  let pendingUser = null;

  for (const e of events) {
    if (e.type === 'turn/start') {
      current = { index: e.data.turn, at: e.time, user: [], assistant: [], toolNotes: [] };
      turns.push(current);
      pendingUser = null;
    } else if (e.type === 'user/message') {
      const blocks = [];
      for (const block of e.data.content ?? []) {
        if (block.type === 'text') blocks.push({ kind: 'text', text: block.text });
        else if (block.type === 'image') blocks.push({ kind: 'image', name: block.attachment?.name, attachment: block.attachment });
      }
      if (current) current.user.push(...blocks);
      else { pendingUser = blocks; }
    } else if (e.type === 'assistant/message') {
      const target = current ?? (turns.push({ index: turns.length + 1, at: e.time, user: pendingUser ?? [], assistant: [], toolNotes: [] }), turns.at(-1));
      target.user = target.user.length ? target.user : (pendingUser ?? []);
      pendingUser = null;
      for (const block of e.data.message?.content ?? []) {
        if (block.type === 'reasoning') target.assistant.push({ kind: 'reasoning', text: block.text });
        else if (block.type === 'text') target.assistant.push({ kind: 'text', text: block.text });
        else if (block.type === 'image') target.assistant.push({ kind: 'image', name: block.attachment?.name, attachment: block.attachment });
      }
      if (e.time) target.assistantAt = e.time;
      target.model = e.data.message?.source?.model;
    } else if (e.type === 'session/title') {
      current = current; // 标题单独处理
    }
  }
  return turns;
}

export function titleFromEvents(events, fallback = '未命名会话') {
  let title = fallback;
  for (const e of events) {
    if (e.type === 'session/title' && typeof e.data?.title === 'string' && e.data.title !== '') title = e.data.title;
  }
  return title;
}
