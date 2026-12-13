// 自适应并发传输池与百度网盘限频退避辅助模块

// 仅对百度限频码与网关瞬时拥塞自动重试，普通断网交由外层重试机制快速上报
const retryableCodes = new Set([
  "429",
  "500",
  "502",
  "503",
  "504",
  "31034",
  "31326",
  "31360",
]);

export function isRateLimitError(error) {
  const message = String(error?.message || "");
  const match = /(?:百度返回|HTTP)\s+([a-z0-9_-]+)/i.exec(message);
  if (match && retryableCodes.has(match[1])) return true;
  return false;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AdaptivePool {
  constructor({ max = 4, min = 1, maxRetries = 3, baseDelay = 250 } = {}) {
    this.max = Math.max(1, max);
    this.min = Math.max(1, Math.min(min, this.max));
    this.limit = this.max;
    this.maxRetries = maxRetries;
    this.baseDelay = baseDelay;
    this.active = 0;
    this.streak = 0;
    this.waiters = [];
  }

  async acquire() {
    while (this.active >= this.limit) {
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    this.active++;
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    while (this.active < this.limit && this.waiters.length) {
      const next = this.waiters.shift();
      next();
    }
  }

  onSuccess() {
    this.streak++;
    if (this.limit < this.max && this.streak >= 4) {
      this.limit++;
      this.streak = 0;
      while (this.active < this.limit && this.waiters.length) {
        const next = this.waiters.shift();
        next();
      }
    }
  }

  onThrottle() {
    this.streak = 0;
    if (this.limit > this.min) {
      this.limit = Math.max(this.min, Math.floor(this.limit / 2));
    }
  }

  async run(task, shouldAbort = () => false) {
    let attempt = 0;
    while (true) {
      if (shouldAbort()) throw new Error("同步已停止");
      await this.acquire();
      try {
        if (shouldAbort()) throw new Error("同步已停止");
        const result = await task();
        this.onSuccess();
        return result;
      } catch (error) {
        if (!isRateLimitError(error) || attempt >= this.maxRetries || shouldAbort()) {
          throw error;
        }
        this.onThrottle();
        attempt++;
      } finally {
        this.release();
      }
      const jitter = Math.floor(Math.random() * 120);
      await wait(this.baseDelay * 2 ** (attempt - 1) + jitter);
    }
  }

  async map(items, worker, shouldAbort = () => false) {
    if (!items.length) return [];
    const results = new Array(items.length);
    let firstError = null;
    let cursor = 0;
    const aborted = () => Boolean(firstError) || shouldAbort();

    const loop = async () => {
      while (true) {
        if (aborted()) return;
        const index = cursor++;
        if (index >= items.length) return;
        try {
          results[index] = await this.run(() => worker(items[index], index), aborted);
        } catch (error) {
          if (!firstError) firstError = error;
          return;
        }
      }
    };

    const workerCount = Math.min(this.max, items.length);
    await Promise.all(Array.from({ length: workerCount }, () => loop()));
    if (firstError) throw firstError;
    return results;
  }
}

export function chunkArray(items, size) {
  const batches = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}
