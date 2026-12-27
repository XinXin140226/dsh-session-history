// DeepSeek 工具片段到 DSH 工具调用描述的纯映射。
// 只把有明确调用语义的四类片段做成工具调用卡片，不冒充 DSH 内置工具。
export const TOOL_CARD_TYPES = new Set([
  'TOOL_SEARCH',
  'TOOL_OPEN',
  'TOOL_FIND',
  'TOOL_IMAGE_SEARCH',
]);

const MAX_SNIPPET = 1000;
const MAX_ITEMS = 20;
const MAX_RESULT_CHARS = 12000;
const MAX_DESCRIPTION = 160;

function asText(value) {
  return typeof value === 'string' ? value : '';
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function clip(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - 1)) + '…';
}

function appendBlock(list, block) {
  const last = list[list.length - 1];
  if (last && last.kind === block.kind && block.kind !== 'tool-call') {
    last.text += '\n\n' + block.text;
    return;
  }
  list.push(block);
}

function capResult(text) {
  if (text.length <= MAX_RESULT_CHARS) return text;
  const marker = '\n（结果过长，只显示前 ' + MAX_RESULT_CHARS + ' 字符，完整内容在原始导出片段里）';
  return text.slice(0, Math.max(0, MAX_RESULT_CHARS - marker.length)) + marker;
}

function resultTitle(item) {
  return asText(item?.title) || '未命名';
}

function resultSnippet(item) {
  const text = asText(item?.snippet);
  return text === '' ? '' : clip(text, MAX_SNIPPET);
}

function linesOfResults(fragment, urlKey) {
  const results = asList(fragment.results);
  const lines = [];
  results.slice(0, MAX_ITEMS).forEach((item, index) => {
    lines.push((index + 1) + '. ' + resultTitle(item));
    const url = asText(item?.[urlKey]);
    if (url !== '') lines.push(url);
    const site = asText(item?.site_name);
    if (site !== '') lines.push('站点：' + site);
    const snippet = resultSnippet(item);
    if (snippet !== '') lines.push('摘要：' + snippet);
  });
  if (results.length > MAX_ITEMS) {
    lines.push('还有 ' + (results.length - MAX_ITEMS) + ' 条结果未列出。');
  }
  return lines;
}

function searchText(fragment, status) {
  const lines = [];
  const queries = asList(fragment.queries).filter(q => typeof q === 'string' && q !== '');
  if (queries.length > 0) lines.push('检索词：' + queries.join('、'));
  if (status !== '') lines.push('状态：' + status);
  const resultLines = linesOfResults(fragment, 'url');
  if (resultLines.length > 0) lines.push('', ...resultLines);
  else lines.push('没有检索结果。');
  return lines.join('\n');
}

function openText(fragment, status) {
  const lines = [];
  const title = asText(fragment.title);
  const url = asText(fragment.url);
  const site = asText(fragment.site_name);
  if (title !== '') lines.push('标题：' + title);
  if (url !== '') lines.push('链接：' + url);
  if (site !== '') lines.push('站点：' + site);
  if (status !== '') lines.push('状态：' + status);
  const snippet = resultSnippet(fragment);
  if (snippet !== '') lines.push('', '摘要：' + snippet);
  if (lines.length === 0) lines.push('没有页面内容。');
  return lines.join('\n');
}

function findText(fragment, status) {
  const lines = [];
  const pattern = asText(fragment.pattern);
  if (pattern !== '') lines.push('查找：' + pattern);
  if (status !== '') lines.push('状态：' + status);
  if (status === 'NO_RESULT') lines.push('页面里没有找到这个内容。');
  if (lines.length === 0) lines.push('没有查找结果。');
  return lines.join('\n');
}

function imageSearchText(fragment, status) {
  const lines = [];
  if (status !== '') lines.push('状态：' + status);
  const resultLines = linesOfResults(fragment, 'source_page_url');
  if (resultLines.length > 0) lines.push('', ...resultLines);
  else lines.push('没有图片搜索结果。');
  return lines.join('\n');
}

function callTextOf(fragment, status) {
  switch (fragment.type) {
    case 'TOOL_SEARCH': return searchText(fragment, status);
    case 'TOOL_OPEN': return openText(fragment, status);
    case 'TOOL_FIND': return findText(fragment, status);
    case 'TOOL_IMAGE_SEARCH': return imageSearchText(fragment, status);
    default: return '';
  }
}

function argsOf(fragment, status) {
  if (fragment.type === 'TOOL_SEARCH') {
    const queries = asList(fragment.queries).filter(q => typeof q === 'string' && q !== '');
    return {
      description: queries.length > 0 ? '检索：' + clip(queries.slice(0, 3).join(' / '), MAX_DESCRIPTION) : '检索',
      queries,
      ...(status !== '' ? { status } : {}),
    };
  }
  if (fragment.type === 'TOOL_OPEN') {
    const url = asText(fragment.url);
    return {
      description: '打开：' + clip(url !== '' ? url : (asText(fragment.title) || '链接'), MAX_DESCRIPTION),
      ...(url !== '' ? { url } : {}),
      ...(asText(fragment.title) !== '' ? { title: asText(fragment.title) } : {}),
      ...(asText(fragment.site_name) !== '' ? { site_name: asText(fragment.site_name) } : {}),
      ...(status !== '' ? { status } : {}),
    };
  }
  if (fragment.type === 'TOOL_FIND') {
    return {
      description: '查找：' + clip(asText(fragment.pattern) || '页面内容', MAX_DESCRIPTION),
      ...(asText(fragment.pattern) !== '' ? { pattern: asText(fragment.pattern) } : {}),
      ...(status !== '' ? { status } : {}),
    };
  }
  return {
    description: '图片搜索',
    ...(status !== '' ? { status } : {}),
  };
}

/** 把一条工具片段转成调用描述，无法识别时返回 null。 */
export function toolCallOf(fragment) {
  if (fragment === null || typeof fragment !== 'object' || !TOOL_CARD_TYPES.has(fragment.type)) return null;
  const status = asText(fragment.status);
  const args = argsOf(fragment, status);
  const isError = status === 'FAILED' || status === 'WIP';
  const call = {
    type: fragment.type,
    name: 'deepseek_' + fragment.type.slice('TOOL_'.length).toLowerCase(),
    arguments: JSON.stringify(args),
    resultText: capResult(callTextOf(fragment, status)),
    isError,
  };
  if (isError) {
    call.error = {
      name: 'DeepSeekToolError',
      code: status,
      reason: status === 'FAILED' ? '工具调用失败' : '导出时工具调用尚未完成',
    };
  }
  return call;
}

/**
 * 把一条助手消息拆成工具阶段。
 * stage_id 相同的调用归为一组，缺 stage_id 的调用单独成组。
 * 工具前的思考/正文放进该组，最后一个工具之后的文字成为收尾组。
 */
export function toolStagesOf(fragments) {
  const list = Array.isArray(fragments) ? fragments : [];
  const stages = [];
  let current = null;
  let pending = [];
  let autoNo = 0;

  for (const fragment of list) {
    const type = fragment?.type;
    if (type === 'THINK' || type === 'REQUEST' || type === 'RESPONSE') {
      const text = asText(fragment.content);
      if (text !== '') appendBlock(pending, { kind: type === 'THINK' ? 'reasoning' : 'text', text });
      continue;
    }
    const call = toolCallOf(fragment);
    if (call === null) continue;
    const key = fragment.stage_id !== undefined && fragment.stage_id !== null
      ? 'stage:' + String(fragment.stage_id)
      : 'auto:' + (autoNo++);
    if (current !== null && current.key === key) {
      for (const block of pending) appendBlock(current.blocks, block);
      pending = [];
      current.blocks.push({ kind: 'tool-call', call });
      current.toolCalls.push(call);
      continue;
    }
    const blocks = [];
    for (const block of pending) appendBlock(blocks, block);
    pending = [];
    blocks.push({ kind: 'tool-call', call });
    current = { key, blocks, toolCalls: [call] };
    stages.push(current);
  }

  if (pending.length > 0) {
    const blocks = [];
    for (const block of pending) appendBlock(blocks, block);
    stages.push({ key: 'final', blocks, toolCalls: [] });
  }

  return {
    stages: stages.map(stage => ({ blocks: stage.blocks, toolCalls: stage.toolCalls })),
    hasToolCalls: stages.some(stage => stage.toolCalls.length > 0),
  };
}
