// 原图以附件 id 命名。保留 0.5.5 的 index.json 格式；任务中只追加增量，
// 结束时合并一次。若进程中断，下一次打开时重放已写入的记录。
import { appendFile, mkdir, writeFile, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

async function readOptional(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }
}

export class OriginalStore {
  constructor(dir) {
    this.dir = dir;
    this.indexFile = join(dir, 'index.json');
    this.journal = join(dir, 'index.pending.ndjson');
    this.writes = Promise.resolve();
    this.dirty = false;
  }

  // 同时导出多条会话时共享一次读取；失败允许重试。
  load() {
    return this.loading ??= this.readIndex().catch(error => {
      this.loading = undefined;
      throw error;
    });
  }

  async readIndex() {
    const raw = await readOptional(this.indexFile);
    const index = Object.assign(Object.create(null), raw ? JSON.parse(raw) : {});
    const pending = await readOptional(this.journal);
    if (pending) {
      for (const line of pending.split('\n')) {
        if (!line) continue;
        try {
          const [id, meta] = JSON.parse(line);
          if (typeof id === 'string' && meta) index[id] = meta;
        } catch { /* 末行截断不影响已写好的原图 */ }
      }
      this.dirty = true;
    }
    return index;
  }

  // 写入、合并与清空互斥。上一次写入失败不阻塞下一张。
  enqueue(work) {
    const result = this.writes.then(work);
    this.writes = result.catch(() => {});
    return result;
  }

  put(id, bytes, mediaType, name) {
    return this.enqueue(async () => {
      if (typeof id !== 'string' || !id || /[\\/]/.test(id)) throw new Error('附件 id 不正确');
      const index = await this.load();
      if (index[id]) return index[id];
      this.ready ??= mkdir(this.dir, { recursive: true }).catch(error => {
        this.ready = undefined;
        throw error;
      });
      await this.ready;
      const meta = { mediaType, name, size: bytes.length, at: Date.now() };
      await writeFile(join(this.dir, id + '.bin'), bytes);
      await appendFile(this.journal, '\n' + JSON.stringify([id, meta]) + '\n');
      this.dirty = true;
      index[id] = meta;
      return meta;
    });
  }

  flush() {
    return this.enqueue(async () => {
      if (!this.dirty) return;
      const tmp = this.indexFile + '.tmp';
      await writeFile(tmp, JSON.stringify(await this.load()));
      await rename(tmp, this.indexFile);
      await unlink(this.journal);
      this.dirty = false;
    });
  }

  async get(id) {
    const meta = (await this.load())[id];
    if (!meta) return undefined;
    try {
      const bytes = await readFile(join(this.dir, id + '.bin'));
      return { bytes, ...meta };
    } catch { return undefined; }
  }

  async has(id) { return Boolean((await this.load())[id]); }

  async usage() {
    const index = await this.load();
    let bytes = 0;
    let files = 0;
    for (const meta of Object.values(index)) {
      bytes += Number(meta?.size ?? 0);
      files += 1;
    }
    return { bytes, files };
  }

  clear() {
    return this.enqueue(async () => {
      const before = await this.usage();
      await mkdir(this.dir, { recursive: true });
      for (const name of await readdir(this.dir)) {
        await unlink(join(this.dir, name));
      }
      this.loading = Promise.resolve(Object.create(null));
      this.dirty = false;
      return before;
    });
  }
}
