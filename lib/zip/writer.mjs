// 零依赖 zip 写入，和 reader.mjs 配对。
// 支持 ZIP64（条目数或体积超过 32 位上限），并提供流式写盘，避免把整包拼进内存。
import { crc32, deflateRaw, deflateRawSync } from 'node:zlib';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { openSync, writeSync, closeSync } from 'node:fs';

const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;
const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOC64 = 0x07064b50;

function putU64(buf, offset, value) {
  buf.writeUInt32LE(value % 0x100000000, offset);
  buf.writeUInt32LE(Math.floor(value / 0x100000000), offset + 4);
}

const deflate = promisify(deflateRaw);
const ASYNC_THRESHOLD = 64 * 1024;

function rawBytes(data) {
  return Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
}

function prepare(name, raw, compressed) {
  const useDeflate = compressed.length < raw.length;
  return {
    nameBuf: Buffer.from(name, 'utf8'), rawSize: raw.length, crc: crc32(raw),
    method: useDeflate ? 8 : 0, payload: useDeflate ? compressed : raw,
  };
}

function zip64Extra(values) {
  if (values.length === 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(4 + values.length * 8);
  buf.writeUInt16LE(0x0001, 0);
  buf.writeUInt16LE(values.length * 8, 2);
  values.forEach((value, i) => putU64(buf, 4 + i * 8, value));
  return buf;
}

function localHeader(r, needSize, needZip64) {
  const extra = needSize ? zip64Extra([r.rawSize, r.payload.length]) : Buffer.alloc(0);
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(SIG_LOCAL, 0);
  lfh.writeUInt16LE(needZip64 ? 45 : 20, 4);
  lfh.writeUInt16LE(0x0800, 6); // UTF-8 文件名
  lfh.writeUInt16LE(r.method, 8);
  lfh.writeUInt16LE(0, 10);
  lfh.writeUInt16LE(0x21, 12); // 1980-01-01
  lfh.writeUInt32LE(r.crc, 14);
  lfh.writeUInt32LE(needSize ? U32_MAX : r.payload.length, 18);
  lfh.writeUInt32LE(needSize ? U32_MAX : r.rawSize, 22);
  lfh.writeUInt16LE(r.nameBuf.length, 26);
  lfh.writeUInt16LE(extra.length, 28);
  return { lfh, extra };
}

function centralHeader(offset, nameBuf, r, needSize, needOffset, needZip64) {
  const fields = [];
  if (needSize) fields.push(r.rawSize, r.payload.length);
  if (needOffset) fields.push(offset);
  const cdExtra = zip64Extra(fields);
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(SIG_CENTRAL, 0);
  cdh.writeUInt16LE(needZip64 ? 45 : 20, 4);
  cdh.writeUInt16LE(needZip64 ? 45 : 20, 6);
  cdh.writeUInt16LE(0x0800, 8);
  cdh.writeUInt16LE(r.method, 10);
  cdh.writeUInt16LE(0, 12);
  cdh.writeUInt16LE(0x21, 14);
  cdh.writeUInt32LE(r.crc, 16);
  cdh.writeUInt32LE(needSize ? U32_MAX : r.payload.length, 20);
  cdh.writeUInt32LE(needSize ? U32_MAX : r.rawSize, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt16LE(cdExtra.length, 30);
  cdh.writeUInt16LE(0, 32);
  cdh.writeUInt16LE(0, 34);
  cdh.writeUInt16LE(0, 36);
  cdh.writeUInt32LE(0, 38);
  cdh.writeUInt32LE(needOffset ? U32_MAX : offset, 42);
  return { cdh, cdExtra };
}

// 中央目录只保存编码好的头，不引用原文和压缩后的 payload。
function addEntry(records, offset, r, forceZip64) {
  const needSize = forceZip64 || r.rawSize >= U32_MAX || r.payload.length >= U32_MAX;
  const needOffset = forceZip64 || offset >= U32_MAX;
  const needZip64 = needSize || needOffset;
  const { lfh, extra } = localHeader(r, needSize, needZip64);
  const { cdh, cdExtra } = centralHeader(offset, r.nameBuf, r, needSize, needOffset, needZip64);
  records.push(Buffer.concat([cdh, r.nameBuf, cdExtra]));
  return Buffer.concat([lfh, r.nameBuf, extra]);
}

function* directory(records, cdOffset, forceZip64) {
  let cdSize = 0;
  for (const record of records) {
    cdSize += record.length;
    yield record;
  }

  // 3) 结束记录（必要时 ZIP64）
  const count = records.length;
  const needZip64 = forceZip64 || count >= U16_MAX || cdOffset >= U32_MAX || cdSize >= U32_MAX;
  if (needZip64) {
    const z64Offset = cdOffset + cdSize;
    const eocd64 = Buffer.alloc(56);
    eocd64.writeUInt32LE(SIG_EOCD64, 0);
    putU64(eocd64, 4, 44);
    eocd64.writeUInt16LE(45, 12);
    eocd64.writeUInt16LE(45, 14);
    putU64(eocd64, 24, count);
    putU64(eocd64, 32, count);
    putU64(eocd64, 40, cdSize);
    putU64(eocd64, 48, cdOffset);
    yield eocd64;

    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(SIG_LOC64, 0);
    putU64(loc, 8, z64Offset);
    loc.writeUInt32LE(1, 16);
    yield loc;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(needZip64 ? U16_MAX : count, 8);
  eocd.writeUInt16LE(needZip64 ? U16_MAX : count, 10);
  eocd.writeUInt32LE(needZip64 ? U32_MAX : cdSize, 12);
  eocd.writeUInt32LE(needZip64 ? U32_MAX : cdOffset, 16);
  eocd.writeUInt16LE(0, 20);
  yield eocd;
}

function writeArchive(files, sink, { forceZip64 = false } = {}) {
  const records = [];
  for (const { name, data, store } of files) {
    const raw = rawBytes(data);
    const r = prepare(name, raw, store ? raw : deflateRawSync(raw));
    sink.write(addEntry(records, sink.position, r, forceZip64));
    sink.write(r.payload);
  }
  for (const chunk of directory(records, sink.position, forceZip64)) sink.write(chunk);
}

function bufferSink() {
  const chunks = [];
  const sink = {
    position: 0,
    write(buf) {
      if (buf.length === 0) return;
      chunks.push(buf);
      sink.position += buf.length;
    },
    done() { return Buffer.concat(chunks); },
  };
  return sink;
}

/** 把文件写成 zip（内存版）。files: [{name, data: Buffer|string}]。 */
export function buildZip(files, options = {}) {
  const sink = bufferSink();
  writeArchive(files, sink, options);
  return sink.done();
}

/**
 * 流式写 zip 到文件：逐条压缩、逐条写盘，峰值内存只保留一个条目的数据。
 * 返回写出的字节数。
 */
export function writeZipToFile(files, outPath, options = {}) {
  const fd = openSync(outPath, 'w');
  const sink = {
    position: 0,
    write(buf) {
      let off = 0;
      while (off < buf.length) {
        const n = writeSync(fd, buf, off, buf.length - off);
        if (!(n > 0)) throw new Error('写入 zip 失败：没有写出任何字节');
        off += n;
      }
      sink.position += buf.length;
    },
  };
  try {
    writeArchive(files, sink, options);
    return sink.position;
  } finally {
    closeSync(fd);
  }
}

/**
 * 异步逐条消费，写盘跟不上时不继续拉取会话。与同步版共用 ZIP64 编码。
 * 先写同目录临时文件；没有有效条目或中途出错时，目标文件保持原状。
 */
export async function writeZipStream(files, outPath, { forceZip64 = false } = {}) {
  const tmp = join(dirname(outPath), '.history-' + randomUUID() + '.part');
  const fd = await open(tmp, 'wx');
  const records = [];
  let position = 0;
  let published = false;
  // 合并小条目；大图直接交给 FileHandle，避免再复制一次。
  const buffer = Buffer.allocUnsafe(128 * 1024);
  let used = 0;
  async function flush() {
    if (used > 0) await fd.writeFile(buffer.subarray(0, used));
    used = 0;
  }
  async function write(chunk) {
    if (used + chunk.length > buffer.length) await flush();
    if (chunk.length >= buffer.length) await fd.writeFile(chunk);
    else used += chunk.copy(buffer, used);
    position += chunk.length;
  }
  try {
    try {
      for await (const { name, data, store } of files) {
        const raw = rawBytes(data);
        const compressed = store ? raw : raw.length < ASYNC_THRESHOLD ? deflateRawSync(raw) : await deflate(raw);
        const r = prepare(name, raw, compressed);
        await write(addEntry(records, position, r, forceZip64));
        await write(r.payload);
      }
      if (!records.length) return 0;
      for (const chunk of directory(records, position, forceZip64)) await write(chunk);
      await flush();
    } finally {
      await fd.close();
    }
    await rename(tmp, outPath);
    published = true;
    return position;
  } finally {
    if (!published) await unlink(tmp).catch(() => {});
  }
}
