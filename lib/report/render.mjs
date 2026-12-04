// 单会话 Markdown 渲染。
import { turnsFromEvents } from './turns.mjs';

function fmtTime(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 单会话 Markdown。思考收进折叠块，正文保持原样。
export function renderMarkdown({ id, title, createdAt, events, imported }) {
  const turns = turnsFromEvents(events);
  const lines = [];
  lines.push(`# ${title}`, '');
  const meta = [`会话 ID: \`${id}\``];
  if (Number.isFinite(createdAt)) meta.push(`创建时间: ${fmtTime(createdAt)}`);
  if (imported) meta.push('来源: DeepSeek 导出包');
  lines.push(`> ${meta.join(' · ')}`, '');

  for (const turn of turns) {
    const at = fmtTime(turn.at);
    if (turn.user.length) {
      lines.push(`## 第 ${turn.index} 轮${at ? ` · ${at}` : ''}`, '');
      for (const b of turn.user) {
        if (b.kind === 'text') lines.push(...b.text.split('\n').map(l => `> ${l}`));
        else if (b.kind === 'image') lines.push(`> [图片: ${b.name ?? '未命名'}]`);
      }
      lines.push('');
    }
    const reasoning = turn.assistant.filter(b => b.kind === 'reasoning');
    const text = turn.assistant.filter(b => b.kind === 'text');
    const images = turn.assistant.filter(b => b.kind === 'image');

    if (reasoning.length) {
      lines.push('<details>', '<summary>思考过程</summary>', '');
      for (const b of reasoning) lines.push(b.text, '');
      lines.push('</details>', '');
    }
    for (const b of text) lines.push(b.text, '');
    for (const b of images) lines.push(`[图片: ${b.name ?? '未命名'}]`, '');
  }
  return lines.join('\n');
}

// 极简 zip 写入：deflateRaw 加中央目录。边写边返回 Buffer，不落内存副本。
