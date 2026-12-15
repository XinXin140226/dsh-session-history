// 单任务锁：同一时间只允许一个导入或导出任务。
// 判定陈旧：持有进程已经不在，或长任务的心跳超过 20 分钟没刷新（防 PID 复用和卡死）。
import { readFileSync, existsSync, unlinkSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const HEARTBEAT_MS = 10_000;
const STALE_MS = 20 * 60_000;

export class TaskLock {
  constructor(file) {
    this.file = file;
    this.held = false;
    this.timer = undefined;
  }

  acquire() {
    mkdirSync(dirname(this.file), { recursive: true });
    if (existsSync(this.file)) {
      let stale = false;
      try {
        const info = JSON.parse(readFileSync(this.file, 'utf8'));
        if (typeof info.pid === 'number' && Number.isFinite(info.pid)) {
          let alive = true;
          try { process.kill(info.pid, 0); } catch { alive = false; }
          const at = Number(info.at);
          const expired = !Number.isFinite(at) || Date.now() - at > STALE_MS;
          stale = !alive || expired;
        } else stale = true;
      } catch { stale = true; }
      if (!stale) throw new Error('已有导入或导出任务在跑，等它结束或取消后再试');
      try { unlinkSync(this.file); } catch { /* 已被清掉 */ }
    }
    this.write();
    this.held = true;
    this.timer = setInterval(() => {
      if (!this.held) return;
      try { this.write(); } catch { /* 心跳写失败不打断任务 */ }
    }, HEARTBEAT_MS);
    this.timer.unref?.();
  }

  write() {
    // 先写临时文件再改名，别的进程不会读到半截 JSON 而误判陈旧
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now() }));
    renameSync(tmp, this.file);
  }

  release() {
    if (!this.held) return;
    this.held = false;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    try { unlinkSync(this.file); } catch { /* 已不存在 */ }
  }
}
