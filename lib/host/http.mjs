// HTTP 小工具：JSON 响应、错误、内容处置头、请求体解析。
// Host 路由：清单扫描、导入、进度、取消、会话列表、导出与下载。
// 客户端同源 fetch 调用，路径与官方导出路由一个风格。
import { readdir, stat, unlink } from 'node:fs/promises';
import { join, basename, resolve, relative, isAbsolute } from 'node:path';
import { mkdir, readFile, open, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { exportFileName } from '../report/names.mjs';
import { homedir } from 'node:os';

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}


// 中文文件名不能直接放进响应头，按 RFC 5987 编码，同时给一个 ASCII 回退名
export function disposition(name) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function fail(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

export async function readJsonBody(request) {
  const text = await request.text();
  if (text === '') return {};
  return JSON.parse(text);
}

// 绝对路径判定：POSIX 的 / 和 Windows 的 C:\\ 都要认（插件要跨平台）

