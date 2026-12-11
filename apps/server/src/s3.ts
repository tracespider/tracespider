import { createHash, createHmac } from 'node:crypto';

/** Binary objects by key: source maps and replay segments. */
export interface ObjectStore {
  put(key: string, body: Buffer, contentType?: string): Promise<void>;
  /** null when the object does not exist. */
  get(key: string): Promise<Buffer | null>;
  /** Deletes objects; keys that don't exist are ignored. */
  delete(keys: string[]): Promise<void>;
  /** Where objects go, for logs; never includes credentials. */
  describe?(): string;
}

export interface S3Config {
  bucket: string;
  region: string;
  /** Service URL without the bucket, such as https://s3.us-east-1.amazonaws.com or http://localhost:9000. */
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Address the bucket as https://endpoint/bucket/key instead of https://bucket.endpoint/key. MinIO needs this. */
  forcePathStyle: boolean;
  /** Prepended to every key; empty or ending with a slash. */
  prefix: string;
}

const BUCKET = /^[a-z\d][a-z\d.\-_]{1,62}$/i;

/** S3 settings from TRACESPIDER_S3_* (standard AWS_* credentials and region are accepted too); null when no bucket is set. */
export function s3ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): S3Config | null {
  const bucket = env.TRACESPIDER_S3_BUCKET?.trim();
  if (!bucket) return null;
  if (!BUCKET.test(bucket)) throw new Error('TRACESPIDER_S3_BUCKET must be a bucket name, without a scheme, host, or slashes');
  const region = env.TRACESPIDER_S3_REGION?.trim() || env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1';
  const ownKeys = Boolean(env.TRACESPIDER_S3_ACCESS_KEY_ID);
  const accessKeyId = ownKeys ? env.TRACESPIDER_S3_ACCESS_KEY_ID : env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = ownKeys ? env.TRACESPIDER_S3_SECRET_ACCESS_KEY : env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('TRACESPIDER_S3_BUCKET is set but credentials are missing: set TRACESPIDER_S3_ACCESS_KEY_ID and TRACESPIDER_S3_SECRET_ACCESS_KEY');
  }
  const endpoint = (env.TRACESPIDER_S3_ENDPOINT?.trim() || `https://s3.${region}.amazonaws.com`).replace(/\/+$/, '');
  let url: URL;
  try { url = new URL(endpoint); } catch { throw new Error('TRACESPIDER_S3_ENDPOINT must be an http:// or https:// URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('TRACESPIDER_S3_ENDPOINT must be an http:// or https:// URL');
  if (url.username || url.password || url.search || url.hash) throw new Error('TRACESPIDER_S3_ENDPOINT must not contain credentials, a query, or a fragment');
  const prefix = (env.TRACESPIDER_S3_PREFIX ?? '').trim().replace(/^\/+/, '').replace(/\/*$/, (tail) => tail ? '/' : '');
  return {
    bucket, region, endpoint, accessKeyId, secretAccessKey,
    sessionToken: (ownKeys ? env.TRACESPIDER_S3_SESSION_TOKEN : env.AWS_SESSION_TOKEN) || undefined,
    forcePathStyle: env.TRACESPIDER_S3_FORCE_PATH_STYLE === 'true',
    prefix: prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix,
  };
}

/**
 * A minimal S3 client: signed (AWS Signature Version 4) PUT, GET, and DELETE requests over fetch. Works with AWS S3 and
 * S3-compatible services such as Cloudflare R2, MinIO, Backblaze B2, and Alibaba Cloud OSS.
 */
export class S3ObjectStore implements ObjectStore {
  private base: URL;
  private signingKeys = new Map<string, Buffer>();
  /** Some services (Google Cloud Storage) lack multi-object delete; the first refusal switches to one request per key. */
  private batchDelete = true;

  constructor(private config: S3Config, private fetchImpl: typeof fetch = fetch) {
    const endpoint = new URL(config.endpoint);
    const basePath = endpoint.pathname.replace(/\/+$/, '');
    this.base = config.forcePathStyle
      ? new URL(`${endpoint.protocol}//${endpoint.host}${basePath}/${encode(config.bucket)}`)
      : new URL(`${endpoint.protocol}//${config.bucket}.${endpoint.host}${basePath}`);
  }

  describe(): string { return `s3://${this.config.bucket}/${this.config.prefix} at ${this.config.endpoint}`; }

  async put(key: string, body: Buffer, contentType = 'application/octet-stream'): Promise<void> {
    const response = await this.send('PUT', key, { body, headers: { 'content-type': contentType } });
    if (!response.ok) throw await s3Error('PUT', key, response);
    await response.arrayBuffer();
  }

  async get(key: string): Promise<Buffer | null> {
    const response = await this.send('GET', key);
    if (response.status === 404) { await response.arrayBuffer(); return null; }
    if (!response.ok) throw await s3Error('GET', key, response);
    return Buffer.from(await response.arrayBuffer());
  }

  async delete(keys: string[]): Promise<void> {
    for (let start = 0; start < keys.length; start += 1000) {
      const batch = keys.slice(start, start + 1000);
      if (this.batchDelete && await this.deleteBatch(batch)) continue;
      for (let index = 0; index < batch.length; index += 8) {
        await Promise.all(batch.slice(index, index + 8).map(async (key) => {
          const response = await this.send('DELETE', key);
          if (!response.ok && response.status !== 404) throw await s3Error('DELETE', key, response);
          await response.arrayBuffer();
        }));
      }
    }
  }

  /** Multi-object delete; false when the service does not support it. */
  private async deleteBatch(keys: string[]): Promise<boolean> {
    const body = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${keys.map((key) => `<Object><Key>${xml(this.config.prefix + key)}</Key></Object>`).join('')}</Delete>`);
    const response = await this.send('POST', '', {
      body, query: { delete: '' }, rawKey: true,
      headers: { 'content-type': 'application/xml', 'content-md5': createHash('md5').update(body).digest('base64') },
    });
    if (response.status === 501 || response.status === 405 || (response.status === 400 && (await peekCode(response)) === 'NotImplemented')) {
      this.batchDelete = false;
      return false;
    }
    if (!response.ok) throw await s3Error('DELETE', `${keys.length} objects`, response);
    const text = await response.text();
    const failed = [...text.matchAll(/<Error>([\s\S]*?)<\/Error>/g)].map((match) => tag(match[1], 'Code')).filter((code) => code && code !== 'NoSuchKey');
    if (failed.length) throw new Error(`S3 DELETE of ${keys.length} objects failed for ${failed.length} of them: ${failed[0]}`);
    return true;
  }

  private async send(method: string, key: string, options: { body?: Buffer; query?: Record<string, string>; headers?: Record<string, string>; rawKey?: boolean } = {}): Promise<Response> {
    const bucketPath = this.base.pathname.replace(/\/$/, '');
    const path = options.rawKey ? bucketPath || '/' : `${bucketPath}/${(this.config.prefix + key).split('/').map(encode).join('/')}`;
    const query = Object.entries(options.query ?? {}).map(([name, value]) => [encode(name), encode(value)]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`).join('&');
    const url = `${this.base.protocol}//${this.base.host}${path}${query ? `?${query}` : ''}`;
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.fetchImpl(url, {
          method, body: options.body as Uint8Array<ArrayBuffer> | undefined, headers: this.sign(method, path, query, options.body, options.headers ?? {}), signal: AbortSignal.timeout(30_000),
        });
        // Throttling and server errors are retried; every request here is idempotent.
        if (((response.status >= 500 && response.status !== 501) || response.status === 429) && attempt < 2) { await response.arrayBuffer().catch(() => undefined); await pause(attempt); continue; }
        return response;
      } catch (error) {
        if (attempt >= 2) throw new Error(`S3 ${method} request failed: ${error instanceof Error ? error.message : String(error)}`);
        await pause(attempt);
      }
    }
  }

  private sign(method: string, path: string, query: string, body: Buffer | undefined, extra: Record<string, string>): Record<string, string> {
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const day = amzDate.slice(0, 8);
    const payloadHash = createHash('sha256').update(body ?? Buffer.alloc(0)).digest('hex');
    const headers: Record<string, string> = { ...extra, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    if (this.config.sessionToken) headers['x-amz-security-token'] = this.config.sessionToken;
    // Host is signed but set by fetch from the URL, which uses the same host:port form.
    const signed: Record<string, string> = { host: this.base.host, ...headers };
    const names = Object.keys(signed).map((name) => name.toLowerCase()).sort();
    const canonical = [method, path, query, names.map((name) => `${name}:${signed[name].trim().replace(/\s+/g, ' ')}\n`).join(''), names.join(';'), payloadHash].join('\n');
    const scope = `${day}/${this.config.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
    const signature = createHmac('sha256', this.signingKey(day)).update(stringToSign).digest('hex');
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
    return headers;
  }

  private signingKey(day: string): Buffer {
    let key = this.signingKeys.get(day);
    if (!key) {
      key = [day, this.config.region, 's3', 'aws4_request'].reduce<Buffer>((previous, part) => createHmac('sha256', previous).update(part).digest(), Buffer.from(`AWS4${this.config.secretAccessKey}`));
      this.signingKeys.clear();
      this.signingKeys.set(day, key);
    }
    return key;
  }
}

/** RFC 3986 encoding, as Signature Version 4 requires. */
function encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}
function xml(value: string): string {
  return value.replace(/[<>&'"]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char]!);
}
function tag(body: string, name: string): string | undefined { return new RegExp(`<${name}>([^<]*)</${name}>`).exec(body)?.[1]; }
async function peekCode(response: Response): Promise<string | undefined> { return tag(await response.clone().text(), 'Code'); }
async function s3Error(method: string, key: string, response: Response): Promise<Error> {
  const body = (await response.text().catch(() => '')).slice(0, 2000);
  const code = tag(body, 'Code'); const message = tag(body, 'Message');
  return new Error(`S3 ${method} ${key} failed with HTTP ${response.status}${code ? ` ${code}` : ''}${message ? `: ${message}` : ''}`);
}
function pause(attempt: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, 100 * 4 ** attempt)); }
