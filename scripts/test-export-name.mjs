// 导出文件名规则：单个跟标题，多个用固定名加数量。纯函数，不碰存储。
import { exportFileName } from '../lib/report/markdown.mjs';

const cases = [
  { arg: { titles: ['插件开发记录'], count: 1, idFallback: 'session-abcdef12' }, want: '插件开发记录.zip' },
  { arg: { titles: [], count: 1, idFallback: 'session-abcdef12' }, want: '对话-abcdef12.zip' },
  { arg: { titles: ['a/b:c'], count: 1, idFallback: 'x' }, want: 'a-b-c.zip' },
  { arg: { titles: ['一', '二', '三'], count: 3 }, want: '多个对话聊天记录（3个）.zip' },
  { arg: { titles: [], count: 12 }, want: '多个对话聊天记录（12个）.zip' },
  // Windows 保留设备名 + 末尾点：不能直接当文件名
  { arg: { titles: ['CON'], count: 1 }, want: 'CON_.zip' },
  { arg: { titles: ['aux'], count: 1 }, want: 'aux_.zip' },
  { arg: { titles: ['报告.'], count: 1 }, want: '报告.zip' },
  { arg: { titles: ['a*b?c'], count: 1 }, want: 'a-b-c.zip' },
];

let bad = 0;
for (const one of cases) {
  const got = exportFileName(one.arg);
  const ok = got === one.want;
  if (!ok) bad += 1;
  console.log((ok ? 'OK   ' : 'FAIL ') + JSON.stringify(one.arg) + ' -> ' + got + (ok ? '' : '（期望 ' + one.want + '）'));
}
console.log(bad === 0 ? 'EXPORT_NAME_TEST_OK' : 'EXPORT_NAME_TEST_FAIL');
process.exit(bad === 0 ? 0 : 1);
