import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { after, before, describe, it, mock } from 'node:test';
import type { ReplayEvent } from '@tracespider/core';
import { FallbackArtifactStore, type ArtifactStore } from '../src/artifacts.js';
import { S3ObjectStore, s3ConfigFromEnv, type ObjectStore } from '../src/s3.js';
import type { Store } from '../src/store.js';
import { newApp, setupOwner, type App, type Client } from './helpers.js';

/** Objects in memory; `failPuts` makes uploads fail like an unreachable bucket. */
class MemoryObjects implements ObjectStore {
  items = new Map<string, Buffer>();
  failPuts = false;
  failDeletes = false;
  async put(key: string, body: Buffer) {
    if (this.failPuts) throw new Error('S3 PUT failed with HTTP 503 SlowDown');
    this.items.set(key, body);
  }
  async get(key: string) { return this.items.get(key) ?? null; }
  async delete(keys: string[]) {
    if (this.failDeletes) throw new Error('S3 DELETE of 1 objects failed with HTTP 503');
    for (const key of keys) this.items.delete(key);
  }
}

class MemoryArtifacts implements ArtifactStore {
  items = new Map<string, string>();
  async put(projectId: string, release: string, name: string, content: string, debugId?: string) {
    this.items.set(`${projectId}|${release}|${name}`, content);
    if (debugId) this.items.set(`${projectId}|debug|${debugId}`, content);
  }
  async get(projectId: string, release: string, name: string) { return this.items.get(`${projectId}|${release}|${name}`) ?? null; }
  async getByDebugId(projectId: string, debugId: string) { return this.items.get(`${projectId}|debug|${debugId}`) ?? null; }
}

/** Example credentials from the AWS Signature Version 4 documentation. */
const AWS_EXAMPLE = {
  TRACESPIDER_S3_BUCKET: 'examplebucket', TRACESPIDER_S3_REGION: 'us-east-1', TRACESPIDER_S3_ENDPOINT: 'https://s3.amazonaws.com',
  TRACESPIDER_S3_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE', TRACESPIDER_S3_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};

describe('S3 client', () => {
  it('reads its settings from the environment and rejects incomplete ones', () => {
    assert.equal(s3ConfigFromEnv({}), null);
    const config = s3ConfigFromEnv({ TRACESPIDER_S3_BUCKET: 'traces', TRACESPIDER_S3_ACCESS_KEY_ID: 'id', TRACESPIDER_S3_SECRET_ACCESS_KEY: 'secret', TRACESPIDER_S3_PREFIX: '/prod', AWS_REGION: 'eu-west-1' });
    assert.deepEqual(config, { bucket: 'traces', region: 'eu-west-1', endpoint: 'https://s3.eu-west-1.amazonaws.com', accessKeyId: 'id', secretAccessKey: 'secret', sessionToken: undefined, forcePathStyle: false, prefix: 'prod/' });
    assert.equal(s3ConfigFromEnv({ TRACESPIDER_S3_BUCKET: 'traces', AWS_ACCESS_KEY_ID: 'aws-id', AWS_SECRET_ACCESS_KEY: 'aws-secret', AWS_SESSION_TOKEN: 'session' })?.sessionToken, 'session');
    assert.throws(() => s3ConfigFromEnv({ TRACESPIDER_S3_BUCKET: 'traces' }), /credentials are missing/);
    assert.throws(() => s3ConfigFromEnv({ ...AWS_EXAMPLE, TRACESPIDER_S3_BUCKET: 's3://traces' }), /bucket name/);
    assert.throws(() => s3ConfigFromEnv({ ...AWS_EXAMPLE, TRACESPIDER_S3_ENDPOINT: 'https://key:secret@minio.internal' }), /must not contain credentials/);
  });

  describe('Signature Version 4', () => {
    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, headers: init.headers as Record<string, string> });
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    before(() => { mock.timers.enable({ apis: ['Date'], now: Date.parse('2013-05-24T00:00:00Z') }); });
    after(() => { mock.timers.reset(); });
    const send = (store: S3ObjectStore, method: string, key: string, options: object) => (store as unknown as { send(method: string, key: string, options: object): Promise<Response> }).send(method, key, options);

    it('matches the GET Object example of the AWS documentation', async () => {
      const store = new S3ObjectStore(s3ConfigFromEnv(AWS_EXAMPLE)!, fakeFetch);
      await send(store, 'GET', 'test.txt', { headers: { range: 'bytes=0-9' } });
      const { url, headers } = requests.at(-1)!;
      assert.equal(url, 'https://examplebucket.s3.amazonaws.com/test.txt');
      assert.equal(headers.authorization, 'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
    });

    it('matches the PUT Object example, including an escaped key', async () => {
      const store = new S3ObjectStore(s3ConfigFromEnv(AWS_EXAMPLE)!, fakeFetch);
      await send(store, 'PUT', 'test$file.text', { body: Buffer.from('Welcome to Amazon S3.'), headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' } });
      const { url, headers } = requests.at(-1)!;
      assert.equal(url, 'https://examplebucket.s3.amazonaws.com/test%24file.text');
      assert.match(headers.authorization, /SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/);
    });

    it('addresses buckets by path for MinIO-style endpoints and applies the key prefix', async () => {
      const store = new S3ObjectStore(s3ConfigFromEnv({ ...AWS_EXAMPLE, TRACESPIDER_S3_ENDPOINT: 'http://minio.internal:9000/', TRACESPIDER_S3_FORCE_PATH_STYLE: 'true', TRACESPIDER_S3_PREFIX: 'prod' })!, fakeFetch);
      await store.put('replays/a b.json.gz', Buffer.from('x'));
      assert.equal(requests.at(-1)!.url, 'http://minio.internal:9000/examplebucket/prod/replays/a%20b.json.gz');
      await store.delete(['one', 'two']);
      assert.equal(requests.at(-1)!.url, 'http://minio.internal:9000/examplebucket?delete=');
      assert.match(requests.at(-1)!.headers['content-md5'], /^[A-Za-z\d+/]{22}==$/);
    });
  });

  it('treats a missing object as null, retries server errors, and reports failures without credentials', async () => {
    const statuses = [503, 200, 404, 403];
    const fakeFetch = (async () => {
      const status = statuses.shift()!;
      return new Response(status === 403 ? '<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>' : status === 200 ? 'body' : '', { status });
    }) as unknown as typeof fetch;
    const store = new S3ObjectStore(s3ConfigFromEnv(AWS_EXAMPLE)!, fakeFetch);
    assert.equal((await store.get('a'))?.toString(), 'body', 'a 503 is retried');
    assert.equal(await store.get('b'), null);
    await assert.rejects(store.get('c'), (error: Error) => error.message === 'S3 GET c failed with HTTP 403 AccessDenied: Access Denied' && !error.message.includes(AWS_EXAMPLE.TRACESPIDER_S3_SECRET_ACCESS_KEY));
  });

  it('falls back to one DELETE per key when multi-object delete is not supported', async () => {
    const methods: string[] = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      methods.push(init.method!);
      return init.method === 'POST' ? new Response('<Error><Code>NotImplemented</Code></Error>', { status: 501 }) : new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const store = new S3ObjectStore(s3ConfigFromEnv(AWS_EXAMPLE)!, fakeFetch);
    await store.delete(['a', 'b']);
    await store.delete(['c']);
    assert.deepEqual(methods, ['POST', 'DELETE', 'DELETE', 'DELETE']);
  });
});

describe('artifact fallback', () => {
  it('writes to the new store and still reads artifacts uploaded before the change', async () => {
    const previous = new MemoryArtifacts(); const current = new MemoryArtifacts();
    await previous.put('p', '1.0.0', 'app.js.map', 'old', 'debug-old');
    const artifacts = new FallbackArtifactStore(current, previous);
    await artifacts.put('p', '1.1.0', 'app.js.map', 'new', 'debug-new');
    assert.equal(current.items.size, 2);
    assert.equal(previous.items.size, 2);
    assert.equal(await artifacts.get('p', '1.0.0', 'app.js.map'), 'old');
    assert.equal(await artifacts.get('p', '1.1.0', 'app.js.map'), 'new');
    assert.equal(await artifacts.getByDebugId('p', 'debug-old'), 'old');
    assert.equal(await artifacts.get('p', '2.0.0', 'app.js.map'), null);
  });
});

/** The same flows against memory, and against a real bucket when TRACESPIDER_TEST_S3_BUCKET (and the other TRACESPIDER_TEST_S3_* values) are set. */
const live = process.env.TRACESPIDER_TEST_S3_BUCKET ? s3ConfigFromEnv(Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('TRACESPIDER_TEST_S3_')).map(([name, value]) => [name.replace('TEST_', ''), value]))) : null;
const backends: Array<{ name: string; create: () => ObjectStore; skip?: string }> = [
  { name: 'memory', create: () => new MemoryObjects() },
  { name: 'S3', create: () => new S3ObjectStore({ ...live!, prefix: `${live!.prefix}test-${Date.now()}/` }), skip: live ? undefined : 'set TRACESPIDER_TEST_S3_BUCKET to run against a real bucket' },
];

for (const backend of backends) {
  describe(`object storage (${backend.name})`, { skip: backend.skip }, () => {
    let app: App;
    let owner: Client;
    let store: Store;
    let objects: ObjectStore;
    let project: { id: string; public_key: string };
    const replayId = 'c'.repeat(32);
    const start = Date.parse('2026-12-01T10:00:00.000Z');
    const page: ReplayEvent[] = [
      { t: start, k: 'full', url: 'https://shop.example/cart', w: 1280, h: 720, x: 0, y: 0, node: { id: 1, d: 1, c: [{ id: 2, t: 'html', c: [] }] } },
      { t: start + 1000, k: 'click', id: 2, x: 10, y: 10, l: 'html' },
    ];
    const upload = (segment: number, events: ReplayEvent[]) => app.inject({
      method: 'POST', url: `/api/v1/${project.id}/replays/${replayId}/segments/${segment}`,
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-tracespider-key': project.public_key },
      payload: gzipSync(JSON.stringify({ events })),
    });
    const segmentRows = async () => store.db.query<{ segment: number; content: string }>('SELECT segment,content FROM replay_segments WHERE replay_id=? ORDER BY segment', [replayId]);

    before(async () => {
      objects = backend.create();
      app = await newApp({ objectStore: objects });
      store = app.store as Store;
      owner = await setupOwner(app);
      project = (await owner.request('POST', '/api/v1/projects', { name: 'Shop' })).body.project;
    });
    after(async () => { await app.close(); });

    it('keeps source maps in the object store and symbolicates with them', async () => {
      const map = JSON.stringify({ version: 3, sources: ['src/cart.ts'], names: [], mappings: 'AAAA', sourcesContent: ['export const total = 1;'] });
      const uploaded = await owner.request('PUT', `/api/v1/artifacts/${project.id}/1.0.0/assets/app.js.map`, { content: map });
      assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
      if (objects instanceof MemoryObjects) {
        const [key] = [...objects.items.keys()];
        assert.match(key, /^artifacts\/[\da-f]{64}\/[\da-f]{64}\/[\da-f]{64}\.json\.gz$/);
        assert.equal(gunzipSync(objects.items.get(key)!).toString(), map);
      }
      const frame = { filename: 'https://shop.example/assets/app.js', abs_path: 'https://shop.example/assets/app.js', function: 'x', lineno: 1, colno: 1, in_app: true };
      const response = await app.inject({
        method: 'POST', url: `/api/v1/${project.id}/events`, headers: { 'content-type': 'application/json', 'x-tracespider-key': project.public_key },
        payload: JSON.stringify({ release: '1.0.0', exception: { values: [{ type: 'TypeError', value: 'total is undefined', stacktrace: { frames: [frame] } }] } }),
      });
      const { eventId, issueId } = response.json().results[0];
      const event = await store.getEvent(project.id, issueId, eventId);
      assert.deepEqual(event?.exception?.values[0].stacktrace?.frames.map((item) => [item.filename, item.context_line]), [['src/cart.ts', 'export const total = 1;']]);
    });

    it('stores replay segments as objects and keeps only their metadata in the database', async () => {
      assert.deepEqual((await upload(0, page)).json(), { stored: true });
      assert.deepEqual((await upload(0, page)).json(), { stored: false }, 'a retried segment is stored once');
      assert.deepEqual((await segmentRows()).map((row) => [Number(row.segment), row.content]), [[0, '']]);
      const object = await objects.get(`replays/${project.id}/${replayId}/0.json.gz`);
      assert.deepEqual(JSON.parse(gunzipSync(object!).toString()), page);
      const replay = await owner.request('GET', `/api/v1/projects/${project.id}/replays/${replayId}`);
      assert.equal(replay.status, 200);
      assert.deepEqual(replay.body.events.map((event: ReplayEvent) => event.k), ['full', 'click']);
    });

    it('undoes a segment whose upload failed, so the retry stores it', { skip: backend.name !== 'memory' }, async () => {
      (objects as MemoryObjects).failPuts = true;
      const failed = await upload(1, [{ t: start + 2000, k: 'nav', url: 'https://shop.example/pay' }]);
      assert.equal(failed.statusCode, 503);
      assert.equal((await segmentRows()).length, 1, 'the failed segment left no row');
      (objects as MemoryObjects).failPuts = false;
      assert.deepEqual((await upload(1, [{ t: start + 2000, k: 'nav', url: 'https://shop.example/pay' }])).json(), { stored: true });
      const [info] = await store.db.query<{ segments: number }>('SELECT segments FROM replays WHERE id=?', [replayId]);
      assert.equal(Number(info.segments), 2);
      (objects as MemoryObjects).failPuts = true;
      const refused = await owner.request('PUT', `/api/v1/artifacts/${project.id}/1.0.0/other.js.map`, { content: '{"version":3,"sources":[],"names":[],"mappings":""}' });
      assert.equal(refused.status, 503);
      assert.equal(refused.body.error, 'Artifact storage is unavailable. Try the upload again.');
      (objects as MemoryObjects).failPuts = false;
    });

    it('keeps expired replay rows while the bucket is unreachable, and still cleans up everything else', { skip: backend.name !== 'memory' }, async () => {
      (objects as MemoryObjects).failDeletes = true;
      await store.db.query("INSERT INTO sessions (project_id,session_id,release,environment,started_at,status) VALUES (?,'old-session','1.0.0','production','2000-01-01T00:00:00.000Z','ok')", [project.id]);
      await assert.rejects(store.prune(new Date(Date.now() + 86_400_000).toISOString()), /Retention cleanup finished without some raw events or replay recordings: S3 DELETE/);
      assert.equal((await segmentRows()).length, 2, 'rows stay so the next run deletes their objects');
      assert.equal((await store.db.query('SELECT session_id FROM sessions WHERE project_id=?', [project.id])).length, 0, 'other data is still cleaned up');
      (objects as MemoryObjects).failDeletes = false;
    });

    it('deletes the objects of expired replays', async () => {
      const removed = await store.prune(new Date(Date.now() + 86_400_000).toISOString());
      assert.equal(removed.replays, 1);
      assert.equal(await objects.get(`replays/${project.id}/${replayId}/0.json.gz`), null);
      assert.equal((await segmentRows()).length, 0);
      if (objects instanceof MemoryObjects) assert.deepEqual([...objects.items.keys()].filter((key) => key.startsWith('replays/')), []);
    });
  });
}

describe('replays stored before object storage was enabled', () => {
  it('stay readable from the database', async () => {
    const objects = new MemoryObjects();
    const app = await newApp({ objectStore: objects });
    try {
      const store = app.store as Store;
      const owner = await setupOwner(app);
      const project = (await owner.request('POST', '/api/v1/projects', { name: 'Old' })).body.project;
      const replayId = 'd'.repeat(32);
      const events = [{ t: Date.parse('2026-12-01T10:00:00Z'), k: 'nav', url: 'https://old.example/' }];
      await store.db.query("INSERT INTO replays (project_id,id,started_at,ended_at,updated_at,url,segments,bytes) VALUES (?,?,'2026-12-01T10:00:00Z','2026-12-01T10:00:00Z',?,NULL,1,10)", [project.id, replayId, new Date().toISOString()]);
      await store.db.query('INSERT INTO replay_segments (project_id,replay_id,segment,created_at,bytes,content) VALUES (?,?,0,?,10,?)', [project.id, replayId, new Date().toISOString(), gzipSync(JSON.stringify(events)).toString('base64')]);
      const replay = await owner.request('GET', `/api/v1/projects/${project.id}/replays/${replayId}`);
      assert.deepEqual(replay.body.events, events);
      assert.equal(objects.items.size, 0);
    } finally { await app.close(); }
  });
});
