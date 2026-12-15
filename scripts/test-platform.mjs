// 平台相关回归：绝对路径判定 + header 校验必须同时认 POSIX 和 Windows
import { isAbsoluteAny } from '../lib/host/paths.mjs';
import { bridgeReason } from '../lib/host/bridge.mjs';
import { assertInvariants } from '../lib/map/events.mjs';
import { exportFileName } from '../lib/report/names.mjs';

let bad = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad += 1;
  console.log((ok ? 'OK   ' : 'FAIL ') + label + ' -> ' + JSON.stringify(got) + (ok ? '' : '（期望 ' + JSON.stringify(want) + '）'));
};

// 0) 桥返回的原始 JSON 必须翻成人话，不能把 {"result":"NOT_FOUND..."} 甩给用户
check('翻译 NOT_FOUND', bridgeReason('{"result":"NOT_FOUND: /root/x.zip"}'), '宿主找不到这个文件（导出目录和宿主可读的目录不是同一个）');
check('翻译 FORBIDDEN', bridgeReason('{"result":"FORBIDDEN: /root/.dsh"}'), '宿主不允许读取这个路径');
check('翻译 NO_CONTENT', bridgeReason('{"result":"NO_CONTENT"}'), '宿主没拿到文件内容');
check('翻译 OK', bridgeReason('{"result":"OK: content://media/external/downloads/9"}'), '已交给系统');
check('翻译未知原样保留', bridgeReason('{"result":"WHAT_IS_THIS"}'), 'WHAT_IS_THIS');
check('翻译空串', bridgeReason(''), '宿主没有说明原因');

// 1) 绝对路径判定
check('posix abs', isAbsoluteAny('/home/a.zip'), true);
check('win drive', isAbsoluteAny('C:\\Users\\a.zip'), true);
check('win drive 反斜杠混用', isAbsoluteAny('D:/data/a.zip'), true);
check('UNC', isAbsoluteAny('\\\\server\\share\\a.zip'), true);
check('相对名', isAbsoluteAny('a.zip'), false);
check('空串', isAbsoluteAny(''), false);
check('非字符串', isAbsoluteAny(undefined), false);

// 2) header 校验：Windows 来源的 cwd 不能把会话打死
const mk = (cwd) => ({ version: 4, isSeeded: false, cwd, createdAt: 0 });
let winOk = true;
try { assertInvariants(mk('C:\\Users\\me\\proj'), []); } catch (e) { winOk = false; console.log('  win cwd 被拒: ' + e.message); }
check('Windows cwd 通过', winOk, true);
let posixOk = true;
try { assertInvariants(mk('/root/proj'), []); } catch { posixOk = false; }
check('POSIX cwd 通过', posixOk, true);
let relRejected = false;
try { assertInvariants(mk('proj/rel'), []); } catch { relRejected = true; }
check('相对 cwd 被拒', relRejected, true);

// 3) 文件名：Windows 保留名与末尾点
check('保留名 CON', exportFileName({ titles: ['CON'], count: 1 }), 'CON_.zip');
check('末尾点', exportFileName({ titles: ['周报.'], count: 1 }), '周报.zip');
check('多会话名', exportFileName({ titles: [], count: 5 }), '多个对话聊天记录（5个）.zip');

console.log(bad === 0 ? 'PLATFORM_TEST_OK' : 'PLATFORM_TEST_FAIL');
process.exit(bad === 0 ? 0 : 1);