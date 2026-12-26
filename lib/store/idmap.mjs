// 幂等映射表：追加写 NDJSON，启动时读进内存。记录原始会话 id 到 DSH 会话 id。
// 末行残缺时丢弃，不会把表读坏。
import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class IdMap {
  constructor(file) {
    this.file = file;
    this.map = new Map(); // originId -> sessionId（保持这个形状：测试与导出直接用 values()）
    this.rows = new Map(); // originId -> 完整记录（sessionId、标题、时间、类型）
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8');
      for (const line of raw.split('\n')) {
        if (line.trim() === '') continue;
        try {
          const rec = JSON.parse(line);
          if (typeof rec.originId === 'string' && typeof rec.sessionId === 'string') {
            this.map.set(rec.originId, rec.sessionId);
            this.rows.set(rec.originId, rec);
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

  record(originId, sessionId, meta = {}) {
    const rec = { originId, sessionId, at: Date.now(), ...meta };
    this.map.set(originId, sessionId);
    this.rows.set(originId, rec);
    appendFileSync(this.file, JSON.stringify(rec) + '\n');
  }
}