import { S3Client } from 'bun';
import { readFileSync } from 'node:fs';

const publicInstaller = /^\/v1\/(?:desktop-releases\/[A-Za-z0-9_-]{1,128}|cli-releases\/[A-Za-z0-9_-]{1,128}\/(?:linux|windows)-x64)\/download$/;
const downloadPath = [
  publicInstaller,
  /^\/v1\/desktop-releases\/[A-Za-z0-9_-]{1,128}\/update-download$/,
  /^\/v1\/edge\/agent-artifacts\/[A-Za-z0-9_-]{1,128}(?:\/runtime)?$/,
  /^\/v1\/edge\/tool-artifacts\/[A-Za-z0-9_-]{1,128}$/,
  /^\/v1\/agent-artifacts\/[a-f0-9]{64}$/,
  /^\/v1\/platform\/agent-releases\/[A-Za-z0-9_-]{1,128}\/runtime$/,
];
const authorizationTimeoutMs = 15_000;
const responseHeaders = [
  'accept-ranges', 'cache-control', 'content-disposition', 'content-encoding', 'content-length',
  'content-range', 'content-type', 'etag', 'www-authenticate', 'x-content-type-options',
] as const;

type Method = 'GET' | 'HEAD';
type Range = { start: number; end: number };
type Descriptor = {
  mode: 'local' | 'cloud' | 'redirect';
  sha256: string;
  size: number;
  content_type: string;
  filename?: string;
};

export type GatewayOptions = {
  macOrigin: string;
  sharedSecret: string;
  endpoint: string;
  publicEndpoint?: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
};

function validOrigin(value: string, allowedProtocols: readonly string[]) {
  const url = URL.parse(value);
  if (!url || !allowedProtocols.includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Expected an origin with no path, credentials, or query');
  }
  return url.origin;
}

function descriptor(value: unknown): Descriptor | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Partial<Descriptor>;
  if ((row.mode !== 'local' && row.mode !== 'cloud' && row.mode !== 'redirect') ||
      typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) ||
      typeof row.size !== 'number' || !Number.isSafeInteger(row.size) || row.size <= 0 ||
      typeof row.content_type !== 'string' || !/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(row.content_type) ||
      (row.filename !== undefined && (typeof row.filename !== 'string' || !/^[A-Za-z0-9._+-]{1,255}$/.test(row.filename)))) {
    return null;
  }
  return row as Descriptor;
}

// Match the OneX agent download contract for a single range. Undefined means
// an unsupported header, while null means a valid but unsatisfiable range.
function byteRange(header: string | null, size: number): Range | null | undefined {
  const range = /^bytes=(\d*)-(\d*)$/i.exec(header ?? '');
  if (!range || (!range[1] && !range[2])) return undefined;
  if (!range[1]) {
    const length = Number(range[2]);
    return length ? { start: Math.max(0, size - length), end: size - 1 } : null;
  }
  const start = Number(range[1]);
  const end = range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
  return start <= end ? { start, end } : null;
}

function requestError(status: number, code: string, head = false, more?: Record<string, string>) {
  const headers = new Headers(more);
  headers.set('cache-control', 'no-store');
  headers.set('content-type', 'application/json');
  headers.set('x-content-type-options', 'nosniff');
  return new Response(head ? null : JSON.stringify({ error: { code } }), { status, headers });
}

function relay(response: Response, method: Method) {
  const headers = new Headers();
  for (const name of responseHeaders) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set('cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');
  return new Response(method === 'HEAD' ? null : response.body, { status: response.status, headers });
}

function discard(response: Response) {
  if (response.body) void response.body.cancel().catch(() => {});
}

async function openDownload(request: Request, url: string | URL, method: Method, headers: Headers) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 10_000);
  try {
    return await fetch(url, {
      method, headers, redirect: 'error', decompress: false,
      signal: AbortSignal.any([request.signal, timeout.signal]),
    });
  } finally {
    clearTimeout(timer);
  }
}

export function createArtifactGateway(options: GatewayOptions) {
  const macOrigin = validOrigin(options.macOrigin, ['http:', 'https:']);
  const callback = new URL('/v1/internal/artifact-delivery/authorize', macOrigin);
  if (new URL(macOrigin).protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(new URL(macOrigin).hostname)) {
    throw new Error('Use a loopback tunnel for an HTTP authorization origin');
  }
  const storage = {
    bucket: options.bucket, region: options.region, accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey, virtualHostedStyle: false,
  };
  const s3 = new S3Client({ ...storage, endpoint: validOrigin(options.endpoint, ['http:', 'https:']) });
  const publicS3 = options.publicEndpoint
    ? new S3Client({ ...storage, endpoint: validOrigin(options.publicEndpoint, ['https:']) })
    : null;

  async function authorize(request: Request, path: string, method: Method): Promise<Response> {
    const headers = new Headers({ 'content-type': 'application/json', 'X-OneX-Artifact-Gateway': options.sharedSecret });
    const authorization = request.headers.get('authorization');
    if (authorization) headers.set('authorization', authorization);
    return fetch(callback, {
      method: 'POST', headers, body: JSON.stringify({ path, method }), redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(authorizationTimeoutMs)]),
    });
  }

  async function fromLocal(request: Request, path: string, method: Method) {
    // The original OneX handler checks authorization again and owns the local
    // response. Use the private origin so the fallback cannot re-enter NPS.
    const headers = new Headers({ 'accept-encoding': 'identity' });
    for (const name of ['authorization', 'range', 'if-range']) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return relay(await openDownload(request, new URL(path, macOrigin), method, headers), method);
  }

  async function fromCloud(request: Request, method: Method, artifact: Descriptor, allowRedirect: boolean) {
    const key = 'sha256/' + artifact.sha256;
    const etag = '"' + artifact.sha256 + '"';
    const headers = new Headers({
      'content-type': artifact.content_type, 'content-length': String(artifact.size),
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'accept-ranges': 'bytes', etag,
    });
    const disposition = artifact.filename ? 'attachment; filename="' + artifact.filename + '"' : undefined;
    if (disposition) headers.set('content-disposition', disposition);

    const ifRange = request.headers.get('if-range');
    const range = ifRange === null || ifRange === etag
      ? byteRange(request.headers.get('range'), artifact.size)
      : undefined;
    const ranged = range ? 'bytes ' + range.start + '-' + range.end + '/' + artifact.size : null;
    const redirect = allowRedirect && publicS3 && !request.headers.has('range') ? publicS3 : null;
    const head = method === 'HEAD' || range === null || redirect !== null;
    const upstreamHeaders = new Headers({ 'accept-encoding': 'identity' });
    if (!head && range) upstreamHeaders.set('range', 'bytes=' + range.start + '-' + range.end);
    const upstreamMethod = head ? 'HEAD' : 'GET';
    const upstream = await openDownload(request, s3.presign(key, { method: upstreamMethod, expiresIn: 120 }), upstreamMethod, upstreamHeaders);
    const partial = !head && range;
    const expectedSize = partial ? partial.end - partial.start + 1 : artifact.size;
    const encoding = upstream.headers.get('content-encoding');
    if (upstream.status !== (partial ? 206 : 200) || upstream.headers.get('content-length') !== String(expectedSize) ||
        (partial && upstream.headers.get('content-range') !== ranged) ||
        (encoding && encoding.toLowerCase() !== 'identity') || (!head && !upstream.body)) {
      discard(upstream);
      return requestError(503, 'artifact_unavailable', method === 'HEAD');
    }
    if (redirect) {
      const location = redirect.presign(key, { method: 'GET', expiresIn: 300, type: artifact.content_type, contentDisposition: disposition });
      return new Response(null, { status: 307, headers: { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
    }
    if (range === null) {
      headers.set('content-range', 'bytes */' + artifact.size);
      headers.set('content-length', '0');
      return new Response(null, { status: 416, headers });
    }
    if (range) {
      headers.set('content-range', ranged!);
      headers.set('content-length', String(range.end - range.start + 1));
    }
    return new Response(head ? null : upstream.body, { status: range ? 206 : 200, headers });
  }

  return async function handle(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const method = request.method;
    if (pathname === '/healthz' && method === 'GET') return Response.json({ status: 'ok' });
    if (!downloadPath.some(pattern => pattern.test(pathname))) return requestError(404, 'not_found', method === 'HEAD');
    if (method !== 'GET' && method !== 'HEAD') {
      return requestError(405, 'method_not_allowed', false, { allow: 'GET, HEAD' });
    }
    try {
      const response = await authorize(request, pathname, method);
      if ([401, 403, 404, 503].includes(response.status)) {
        const denial = relay(response, method);
        if (method === 'HEAD') discard(response);
        return denial;
      }
      if (response.status !== 200) {
        discard(response);
        return requestError(503, 'artifact_unavailable', method === 'HEAD');
      }
      const artifact = descriptor(await response.json());
      if (!artifact || (artifact.mode === 'redirect' && !publicInstaller.test(pathname))) {
        return requestError(503, 'artifact_unavailable', method === 'HEAD');
      }
      if (artifact.mode === 'local') return await fromLocal(request, pathname, method);
      return await fromCloud(request, method, artifact, artifact.mode === 'redirect' && method === 'GET');
    } catch {
      return requestError(503, 'artifact_unavailable', method === 'HEAD');
    }
  };
}

function setting(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('Set ' + name);
  return value;
}

function secret(name: string) {
  const value = readFileSync(setting(name), 'utf8').trim();
  if (!value) throw new Error('Empty secret from ' + name);
  return value;
}

if (import.meta.main) {
  const fetch = createArtifactGateway({
    macOrigin: setting('ONEX_ARTIFACT_MAC_ORIGIN'),
    sharedSecret: secret('ONEX_ARTIFACT_GATEWAY_SECRET_FILE'),
    endpoint: setting('ONEX_ARTIFACT_S3_ENDPOINT'),
    publicEndpoint: process.env.ONEX_ARTIFACT_PUBLIC_S3_ENDPOINT?.trim(),
    bucket: setting('ONEX_ARTIFACT_S3_BUCKET'),
    region: process.env.ONEX_ARTIFACT_S3_REGION?.trim() || 'us-east-1',
    accessKeyId: setting('ONEX_ARTIFACT_S3_ACCESS_KEY'),
    secretAccessKey: secret('ONEX_ARTIFACT_S3_SECRET_FILE'),
  });
  Bun.serve({ hostname: '127.0.0.1', port: 18080, idleTimeout: 60, development: false, fetch });
}
