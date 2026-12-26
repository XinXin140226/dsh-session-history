// 零依赖 zip 读取器。正常文件系统按需随机读，不整包入内存；
// 只有在带偏移读不可用的文件系统（部分安卓 proot 转运层）上，才退回整包读一次。
// 用法：const zip = await openZip(path); const bytes = await zip.read(name);
import { open } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOC64 = 0x07064b50;
const SIG_CEN = 0x02014b50;
const SIG_LFH = 0x04034b50;

const MAX_COMMENT = 65557; // 65535 + 22

function u16(b, o) { return b.readUInt16LE(o); }
function u32(b, o) { return b.readUInt32LE(o); }
function u64(b, o) {
  // ZIP64 八字节小端
  return b.readUInt32LE(o) + b.readUInt32LE(o + 4) * 0x100000000;
}

export async function openZip(path) {
  const fd = await open(path, 'r');
  // 解析失败也要关掉句柄，否则连续选坏文件会把文件描述符耗光
  const bail = async (message) => {
    try { await fd.close(); } catch { /* 已关 */ }
    throw new Error(message);
  };
  const { size: fileSize } = await fd.stat();

  // 带偏移读在部分文件系统（安卓 proot 转运层）上会在第二次读时返回 0。
  // 先按偏移读；一旦发现读不完整，就把整包读进内存一次兜底，之后都从内存切片。
  let whole;
  let positionedBroken = false;
  let readCalls = 0;

  const loadWhole = async () => {
    if (whole !== undefined) return;
    const buf = Buffer.alloc(fileSize);
    let got = 0;
    while (got < fileSize) {
      const { bytesRead } = await fd.read(buf, got, fileSize - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    if (got !== fileSize) await bail('文件没有读完，可能被截断或已损坏');
    whole = buf;
  };

  const readRange = async (position, length) => {
    if (position < 0 || length < 0 || position + length > fileSize) return { buf: Buffer.alloc(0), bytesRead: 0 };
    if (length === 0) return { buf: Buffer.alloc(0), bytesRead: 0 };
    if (whole !== undefined) {
      readCalls += 1;
      return { buf: Buffer.from(whole.subarray(position, position + length)), bytesRead: length };
    }
    if (!positionedBroken) {
      readCalls += 1;
      try {
        const buf = Buffer.alloc(length);
        let got = 0;
        while (got < length) {
          const { bytesRead } = await fd.read(buf, got, length - got, position + got);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
        if (got === length) return { buf, bytesRead: length };
      } catch { /* 退回整包读 */ }
      positionedBroken = true;
    }
    await loadWhole();
    readCalls += 1;
    return { buf: Buffer.from(whole.subarray(position, position + length)), bytesRead: length };
  };

  // 1) 定位 EOCD（扫描尾部 64KB+22 内最后一个匹配）
  const eocdScanStart = Math.max(0, fileSize - MAX_COMMENT);
  const tail = await readRange(eocdScanStart, fileSize - eocdScanStart);
  const buf = tail.buf;
  let eocdRel = -1;
  for (let i = tail.bytesRead - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) { eocdRel = i; break; }
  }
  if (eocdRel < 0) await bail('找不到 ZIP 结束记录，可能不是 zip 文件');
  const eocdPos = eocdScanStart + eocdRel;

  // 2) 读 EOCD 头部字段（从已读的尾部缓冲里取，不再单独读一次）
  const eocd = buf.subarray(eocdRel, eocdRel + 22);
  let entryCount = u16(eocd, 10);
  let cdSize = u32(eocd, 12);
  let cdOffset = u32(eocd, 16);

  // 3) ZIP64 探测：locator 在 EOCD 前 20 字节
  if (cdOffset === 0xffffffff || entryCount === 0xffff || cdSize === 0xffffffff) {
    const locPos = eocdPos - 20;
    if (locPos >= 0) {
      const loc = await readRange(locPos, 20);
      if (loc.bytesRead === 20 && u32(loc.buf, 0) === SIG_LOC64) {
        const eocd64Offset = u64(loc.buf, 8);
        const z = await readRange(eocd64Offset, 56);
        if (z.bytesRead !== 56 || u32(z.buf, 0) !== SIG_EOCD64) await bail('ZIP64 结束记录损坏');
        entryCount = u64(z.buf, 32);
        cdSize = u64(z.buf, 40);
        cdOffset = u64(z.buf, 48);
      }
    }
  }

  // 4) 读中央目录（其体积与条目数线性相关，1992 会话包约几百 KB，可一次读入）
  if (cdSize > 64 * 1024 * 1024) await bail('中央目录异常庞大，拒绝处理');
  const cdRead = await readRange(cdOffset, cdSize);
  if (cdRead.bytesRead !== cdSize) await bail('中央目录读取中断');
  const cd = cdRead.buf;

  // 5) 解析条目
  const entries = new Map(); // name -> {offset, compressedSize, size, method}
  let p = 0;
  while (p + 46 <= cdSize && u32(cd, p) === SIG_CEN) {
    const method = u16(cd, p + 10);
    let compressedSize = u32(cd, p + 20);
    let size = u32(cd, p + 24);
    const nameLen = u16(cd, p + 28);
    const extraLen = u16(cd, p + 30);
    const commentLen = u16(cd, p + 32);
    let lfhOffset = u32(cd, p + 42);
    const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
    // ZIP64 扩展字段
    if (extraLen > 0) {
      let q = p + 46 + nameLen;
      const extraEnd = q + extraLen;
      while (q + 4 <= extraEnd) {
        const id = u16(cd, q);
        const sz = u16(cd, q + 2);
        if (id === 0x0001) {
          let r = q + 4;
          if (size === 0xffffffff) { size = u64(cd, r); r += 8; }
          if (compressedSize === 0xffffffff) { compressedSize = u64(cd, r); r += 8; }
          if (lfhOffset === 0xffffffff) { lfhOffset = u64(cd, r); r += 8; }
        }
        q += 4 + sz;
      }
    }
    if (entries.has(name)) await bail(`zip 里有重复条目：${name}`);
    entries.set(name, { offset: lfhOffset, compressedSize, size, method });
    p += 46 + nameLen + extraLen + commentLen;
  }

  // 中央目录必须正好解析完（允许尾部带标准的数字签名记录），否则视为损坏
  if (p !== cdSize) {
    const tailOk = p + 6 <= cdSize && u32(cd, p) === 0x05054b50;
    if (!tailOk) await bail('中央目录损坏：条目长度与目录大小对不上');
  }
  // EOCD/ZIP64 记录的条目数必须与实际解析出的一致，防止把截断包当正常包读
  if (entries.size !== entryCount) {
    await bail(`压缩包条目数与结束记录不一致（记录 ${entryCount}，实际 ${entries.size}）`);
  }

  const stats = {
    get mode() { return positionedBroken ? 'whole' : 'random'; },
    get wholeLoaded() { return whole !== undefined; },
    get wholeBytes() { return whole === undefined ? 0 : whole.length; },
    get readCalls() { return readCalls; },
  };

  async function read(name) {
    const e = entries.get(name);
    if (!e) throw new Error(`zip 里没有这个条目: ${name}`);
    // 读 local file header 固定 30 字节，算出真实数据偏移
    const lfhRead = await readRange(e.offset, 30);
    const lfh = lfhRead.buf;
    if (lfhRead.bytesRead !== 30 || u32(lfh, 0) !== SIG_LFH) throw new Error(`条目 ${name} 的本地头损坏`);
    const nameLen = u16(lfh, 26);
    const extraLen = u16(lfh, 28);
    const dataStart = e.offset + 30 + nameLen + extraLen;
    const dataRead = await readRange(dataStart, e.compressedSize);
    if (dataRead.bytesRead !== e.compressedSize) throw new Error(`条目 ${name} 数据读取中断`);
    const compressed = dataRead.buf;
    let raw;
    if (e.method === 0) raw = compressed;
    else if (e.method === 8) raw = inflateRawSync(compressed);
    else throw new Error(`条目 ${name} 用了不支持的压缩方法 ${e.method}`);
    if (raw.length !== e.size) throw new Error(`条目 ${name} 的数据大小不符（应为 ${e.size}，实际 ${raw.length}）`);
    return raw;
  }

  async function close() { await fd.close(); }

  return { entries, read, close, fileSize, entryCount: entries.size, stats };
}
