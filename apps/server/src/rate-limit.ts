export class RateLimiter {
  private windows = new Map<string, { started: number; count: number }>();
  constructor(private limit = 600) {}
  allow(projectId: string, count: number): boolean {
    const now = Date.now();
    const current = this.windows.get(projectId);
    if (!current || now - current.started >= 60_000) {
      this.windows.set(projectId, { started: now, count });
      return count <= this.limit;
    }
    current.count += count;
    if (this.windows.size > 10_000) {
      for (const [key, value] of this.windows) if (now - value.started > 120_000) this.windows.delete(key);
    }
    return current.count <= this.limit;
  }
}

/** Counts failed attempts per key in a fixed window; used for login, 2FA and credential brute-force protection. */
export class FailureLimiter {
  private entries = new Map<string, { started: number; count: number }>();
  constructor(private limit: number, private windowMs: number) {}

  blocked(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (Date.now() - entry.started >= this.windowMs) { this.entries.delete(key); return false; }
    return entry.count >= this.limit;
  }

  retryAfterSeconds(key: string): number {
    const entry = this.entries.get(key);
    return entry ? Math.max(1, Math.ceil((entry.started + this.windowMs - Date.now()) / 1000)) : 1;
  }

  hit(key: string): void {
    const now = Date.now();
    const entry = this.entries.get(key);
    if (!entry || now - entry.started >= this.windowMs) this.entries.set(key, { started: now, count: 1 });
    else entry.count++;
    if (this.entries.size > 50_000) {
      for (const [item, value] of this.entries) if (now - value.started >= this.windowMs) this.entries.delete(item);
    }
  }

  reset(key: string): void { this.entries.delete(key); }
}
