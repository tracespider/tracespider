// Measures event ingest throughput through the HTTP route, in process, against a temporary SQLite database.
// Run `npm run build` first. Tune with BENCH_REQUESTS, BENCH_EVENTS_PER_REQUEST, BENCH_CONCURRENCY, BENCH_BREADCRUMBS.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const requests = Number(process.env.BENCH_REQUESTS ?? 500);
const perRequest = Number(process.env.BENCH_EVENTS_PER_REQUEST ?? 20);
const concurrency = Number(process.env.BENCH_CONCURRENCY ?? 20);
const breadcrumbCount = Number(process.env.BENCH_BREADCRUMBS ?? 30);

const { buildApp } = await import('../apps/server/dist/app.js');
const dir = mkdtempSync(join(tmpdir(), 'tracespider-bench-'));
const app = await buildApp({
  databaseUrl: join(dir, 'bench.db'), secretKey: 'bench-secret-key-that-is-at-least-32-chars', logger: false, mailer: null, oidc: null,
  bootstrapAdmin: {}, ingestPerMinute: Number.MAX_SAFE_INTEGER, artifactStore: { put: async () => {}, get: async () => null },
});
const project = await app.store.createProject('bench');
const breadcrumbs = Array.from({ length: breadcrumbCount }, (_, index) => ({ timestamp: new Date().toISOString(), category: 'ui.click', message: `Click button#step-${index}`, data: { path: '/checkout' } }));
const letters = (number) => String(number).replace(/\d/g, (digit) => 'abcdefghij'[digit]);
const event = (message) => ({
  exception: { values: [{ type: 'TypeError', value: message, stacktrace: { frames: [{ filename: 'src/checkout.ts', function: 'submitOrder', lineno: 42, colno: 7, in_app: true }] } }] },
  breadcrumbs, contexts: { browser: { name: 'Mozilla/5.0 (Macintosh) Chrome/130.0' } }, user: { id: String(Math.random()) },
});

async function run(label, message) {
  let next = 0;
  const latencies = [];
  const started = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < requests) {
      const index = next++;
      const sent = performance.now();
      const response = await app.inject({
        method: 'POST', url: `/api/v1/${project.id}/events`,
        headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key },
        payload: JSON.stringify({ events: Array.from({ length: perRequest }, (_, item) => event(message(index, item))) }),
      });
      latencies.push(performance.now() - sent);
      if (response.statusCode !== 202) throw new Error(`Unexpected ${response.statusCode}: ${response.body}`);
    }
  }));
  const seconds = (performance.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  const p = (q) => latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))].toFixed(1);
  console.log(`${label.padEnd(18)} ${Math.round((requests * perRequest) / seconds).toString().padStart(7)} events/s   request p50 ${p(0.5)} ms   p99 ${p(0.99)} ms`);
}

console.log(`${requests} requests × ${perRequest} events, concurrency ${concurrency}, ${breadcrumbCount} breadcrumbs per event`);
try {
  await run('hot issue', () => 'Cannot read order total');
  await run('distinct issues', (index, item) => `Unique failure ${letters(index)} ${letters(item)}`);
} finally {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
}
