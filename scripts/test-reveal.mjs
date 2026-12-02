// 0.4.3：按应用名搜文件管理器的纯函数回归（不碰网络、不启动任何应用）
import { parseAppsListing, rankFileManagerCandidates, desktopRevealCommands, DESKTOP_FILE_MANAGERS } from '../lib/host/routes.mjs';

let bad = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad += 1;
  console.log((ok ? 'OK   ' : 'FAIL ') + label + ' -> ' + JSON.stringify(got) + (ok ? '' : '（期望 ' + JSON.stringify(want) + '）'));
};

// 真实桥输出的原文（OnePlus PMS110 实测）
const REAL = [
  '[用户应用]',
  'com.coloros.filemanager\t文件管理 uid=10360',
  '[系统应用]',
  'com.android.documentsui\t文件 uid=10085',
  'com.oplus.dfs\t跨设备文件管理 uid=10258',
  '显示 3 个；Android 返回 529 个可见应用。系统可能限制可见范围；结束应用前会另行核对完整清单。',
].join('\n');

const parsed = parseAppsListing(REAL);
check('解析条数', parsed.length, 3);
check('解析首条', parsed[0], { pkg: 'com.coloros.filemanager', label: '文件管理' });
check('解析尾行被跳过', parsed.some(r => r.pkg.includes('显示')), false);

check('空串', parseAppsListing(''), []);
check('只有尾行', parseAppsListing('显示 1 个'), []);
check('没有 uid=', parseAppsListing('com.example.files\t文件'), [{ pkg: 'com.example.files', label: '文件' }]);

const ranked = rankFileManagerCandidates(parsed);
check('排序后条数', ranked.length, 2);
check('第一名是文件管理', ranked[0].pkg, 'com.coloros.filemanager');
check('跨设备被排除', ranked.some(r => r.label.includes('跨设备')), false);

const noisy = rankFileManagerCandidates([
  { pkg: 'com.android.statementservice', label: 'Intent Filter Verification Service' },
  { pkg: 'com.dsh.webview', label: '文件管理' },
  { pkg: 'com.example.docs', label: '文档' },
  { pkg: 'com.example.files', label: 'Files' },
  { pkg: 'com.example.tool', label: '同步助手' },
]);
check('过滤后只剩文档与 Files', noisy.map(r => r.pkg), ['com.example.files', 'com.example.docs']);

// 同一包名两个标签：留高分
const dup = rankFileManagerCandidates([
  { pkg: 'com.a', label: '文件' },
  { pkg: 'com.a', label: '文件管理' },
]);
check('同包去重留高分', dup, [{ pkg: 'com.a', label: '文件管理', score: 100 }]);

// 桌面兜底链：不依赖第三方软件
const win = desktopRevealCommands('win32', 'C:\\Users\\me\\报告.zip');
check('Windows 命令数', win.length, 3);
check('Windows 首选', win[0].cmd, 'explorer.exe');
check('Windows /select 带引号', win[0].args[0], '/select,"C:\\Users\\me\\报告.zip"');
check('Windows 目录兜底', win[1].args[0], 'C:\\Users\\me');

const mac = desktopRevealCommands('darwin', '/Users/me/报告.zip');
check('macOS 首选', mac[0], { cmd: 'open', args: ['-R', '/Users/me/报告.zip'] });

const lin = desktopRevealCommands('linux', '/home/me/我的 导出/报告.zip');
check('Linux 首选', lin[0], { cmd: 'xdg-open', args: ['/home/me/我的 导出'] });
check('Linux 链尾是文件管理器', lin[lin.length - 1].cmd, 'pcmanfm');
check('Linux 有 gio 兜底', lin.some(c => c.cmd === 'gio'), true);
check('带空格中文不丢字符', lin[0].args[0].endsWith('我的 导出'), true);
check('平台表', DESKTOP_FILE_MANAGERS.linux, 'xdg-open');

console.log(bad === 0 ? 'REVEAL_TEST_OK' : 'REVEAL_TEST_FAIL ' + bad);
process.exit(bad === 0 ? 0 : 1);
