// 导出文件名净化：zip 名与包内文件名共用一套规则。
// 文件名净化：去掉路径分隔符与非法字符
export function safeFileName(title, id, used = new Set()) {
  let base = String(title ?? '未命名').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  if (base === '') base = '未命名';
  if (base.length > 80) base = base.slice(0, 80);
  let name = `${base}.md`;
  if (used.has(name)) name = `${base}-${id.slice(-8)}.md`;
  let n = 2;
  while (used.has(name)) { name = `${base}-${id.slice(-8)}-${n}.md`; n += 1; }
  used.add(name);
  return name;
}

export function exportFileName({ titles = [], count, idFallback = '' }) {
  if (count === 1) {
    return fileBase(titles[0] ?? '', '对话-' + String(idFallback).slice(-8)) + '.zip';
  }
  return '多个对话聊天记录（' + count + '个）.zip';
}

// CON/PRN/AUX/NUL/COM1-9/LPT1-9：Windows 上不能作为主名
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 把标题变成安全的文件名主干，用于 zip 与会话文件命名。 */
export function fileBase(title, fallback = '对话') {
  let base = String(title ?? '').trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, '-').trim();
  if (base === '') base = fallback;
  base = base.replace(/\.+$/, '');
  // Windows 保留设备名不能当文件名，加下划线后缀
  if (WINDOWS_RESERVED.test(base)) base = base + '_';
  return base.length > 80 ? base.slice(0, 80) : base;
}
