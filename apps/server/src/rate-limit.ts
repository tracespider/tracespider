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
