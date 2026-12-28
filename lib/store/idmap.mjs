// 幂等映射表：追加写 NDJSON，启动时读进内存。记录原始会话 id 到 DSH 会话 id。
// 末行残缺时丢弃，不会把表读坏。
import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class IdMap {
  constructor(file) {
    this.file = file;
    this.map = new Map(); // originId -> sessionId（保持这个形状：测试与导出直接用 values()）
    this.rows = new Map(); // originId -> 完整记录（sessionId、标题、时间、类型）
    this.bySession = new Map(); // DSH 会话 id -> 导入记录，供列表和标题兜底
    mkdirSync(dirname(file), { recursive: true });
    this.needsNewline = false;
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8');
      this.needsNewline = raw.length > 0 && !raw.endsWith('\n');
      for (const line of raw.split('\n')) {
        if (line.trim() === '') continue;
        try {
          const rec = JSON.parse(line);
          if (typeof rec.originId === 'string' && typeof rec.sessionId === 'string') {
            this.remember(rec);
          }
        } catch { /* 末行残缺，跳过 */ }
      }
    }
  }

  get(originId) { return this.map.get(originId); }
  recordOf(originId) { return this.rows.get(originId); }
  has(originId) { return this.map.has(originId); }
  size() { return this.map.size; }

  /** 全部记录（同一 originId 以最后一次为准），供标题兜底等场景使用。 */
  records() { return [...this.rows.values()]; }

  remember(rec) {
    const previous = this.map.get(rec.originId);
    if (previous !== undefined) this.bySession.delete(previous);
    this.map.set(rec.originId, rec.sessionId);
    this.rows.set(rec.originId, rec);
    this.bySession.set(rec.sessionId, rec);
  }

  record(originId, sessionId, meta = {}) {
    const rec = { originId, sessionId, at: Date.now(), ...meta };
    appendFileSync(this.file, (this.needsNewline ? '\n' : '') + JSON.stringify(rec) + '\n');
    this.needsNewline = false;
    this.remember(rec);
  }
}
