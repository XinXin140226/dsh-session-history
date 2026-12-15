// 零依赖 zip 写入，和 reader.mjs 配对。
// 支持 ZIP64（条目数或体积超过 32 位上限），并提供流式写盘，避免把整包拼进内存。
import { deflateRawSync } from 'node:zlib';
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

function prepare(f) {
  const nameBuf = Buffer.from(f.name, 'utf8');
  const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
  const deflated = deflateRawSync(raw, { level: 6 });
  const useDeflate = deflated.length < raw.length;
  const payload = useDeflate ? deflated : raw;
  return { nameBuf, rawSize: raw.length, payload, method: useDeflate ? 8 : 0, crc: crc32(raw) };
}

function zip64Extra(values) {
  if (values.length === 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(4 + values.length * 8);
  buf.writeUInt16LE(0x0001, 0);
  buf.writeUInt16LE(values.length * 8, 2);
  values.forEach((value, i) => putU64(buf, 4 + i * 8, value));
  return buf;
}

function localHeader(f, r, needSize, needZip64) {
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

function writeArchive(files, sink, { forceZip64 = false } = {}) {
  // 1) 依次写本地文件条目（LFH + 文件名 + 可选 ZIP64 扩展 + 数据）
  const records = [];
  for (const f of files) {
    const r = prepare(f);
    const offset = sink.position;
    const needSize = forceZip64 || r.rawSize > U32_MAX || r.payload.length > U32_MAX;
    const needOffset = forceZip64 || offset > U32_MAX;
    const needZip64 = needSize || needOffset;
    const { lfh, extra } = localHeader(f, r, needSize, needZip64);
    sink.write(lfh);
    sink.write(r.nameBuf);
    if (extra.length > 0) sink.write(extra);
    sink.write(r.payload);
    records.push({ nameBuf: r.nameBuf, r, offset, needSize, needOffset, needZip64 });
  }

  // 2) 中央目录起始偏移（就是此刻的位置），然后写全部 CDH
  const cdOffset = sink.position;
  let cdSize = 0;
  for (const rec of records) {
    const { cdh, cdExtra } = centralHeader(rec.offset, rec.nameBuf, rec.r, rec.needSize, rec.needOffset, rec.needZip64);
    sink.write(cdh);
    sink.write(rec.nameBuf);
    if (cdExtra.length > 0) sink.write(cdExtra);
    cdSize += cdh.length + rec.nameBuf.length + cdExtra.length;
  }

  // 3) 结束记录（必要时 ZIP64）
  const count = records.length;
  const needZip64 = forceZip64 || count >= U16_MAX || cdOffset > U32_MAX || cdSize > U32_MAX;
  if (needZip64) {
    const z64Offset = sink.position;
    const eocd64 = Buffer.alloc(56);
    eocd64.writeUInt32LE(SIG_EOCD64, 0);
    putU64(eocd64, 4, 44);
    eocd64.writeUInt16LE(45, 12);
    eocd64.writeUInt16LE(45, 14);
    putU64(eocd64, 24, count);
    putU64(eocd64, 32, count);
    putU64(eocd64, 40, cdSize);
    putU64(eocd64, 48, cdOffset);
    sink.write(eocd64);

    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(SIG_LOC64, 0);
    putU64(loc, 8, z64Offset);
    loc.writeUInt32LE(1, 16);
    sink.write(loc);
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
  sink.write(eocd);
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

// CRC32 表
let crcTable;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}
