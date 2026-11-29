import { afterEach, expect, test } from 'bun:test';
import { createArtifactGateway } from './gateway';

const payload = '0123456789';
const sha256 = 'a'.repeat(64);
const secret = 'fixture-shared-secret';
const token = 'Bearer fixture-device';
const edgePath = '/v1/edge/agent-artifacts/agrel_test/runtime';
const installerPath = '/v1/desktop-releases/rel_test/download';
const servers: ReturnType<typeof Bun.serve>[] = [];

type Descriptor = {
  mode: 'local' | 'cloud' | 'redirect';
  sha256: string;
  size: number;
  filename?: string;
  content_type: string;
};

function fixture(
  reply: (path: string, method: string) => number | Descriptor,
  { publicEndpoint, missing }: { publicEndpoint?: string; missing?: boolean } = {},
) {
  const auth: { path: string; method: string; authorization: string | null; shared: string | null }[] = [];
  const storage: { path: string; method: string; range: string | null; authorization: string | null; signed: boolean }[] = [];
  const local: { path: string; method: string; authorization: string | null; range: string | null; shared: string | null }[] = [];
  const mac = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname !== '/v1/internal/artifact-delivery/authorize') {
        local.push({ path: pathname, method: request.method, authorization: request.headers.get('authorization'),
          range: request.headers.get('range'), shared: request.headers.get('x-onex-artifact-gateway') });
        return new Response(payload.slice(3), { status: 206, headers: { 'content-type': 'application/octet-stream',
          'content-range': 'bytes 3-9/10', 'etag': '"' + sha256 + '"' } });
      }
      const { path, method } = await request.json() as { path: string; method: string };
      auth.push({ path, method, authorization: request.headers.get('authorization'), shared: request.headers.get('x-onex-artifact-gateway') });
      const result = reply(path, method);
      return typeof result === 'number'
        ? Response.json({ error: { code: 'denied' } }, { status: result, headers: { 'www-authenticate': 'Bearer' } })
        : Response.json(result);
    },
  });
  servers.push(mac);
  const s3 = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const range = request.headers.get('range');
      storage.push({ path: url.pathname, method: request.method, range, authorization: request.headers.get('authorization'),
        signed: url.searchParams.has('X-Amz-Signature') });
      if (missing) return new Response('NoSuchKey', { status: 404 });
      const headers = new Headers({ etag: '"storage-etag"', 'content-length': String(payload.length) });
      if (request.method === 'HEAD') return new Response(null, { headers });
      if (!range) return new Response(payload, { headers });
      const [start, end] = range.slice(6).split('-').map(Number);
      const body = payload.slice(start, end + 1);
      headers.set('content-length', String(body.length));
      headers.set('content-range', 'bytes ' + start + '-' + end + '/' + payload.length);
      return new Response(body, { status: 206, headers });
    },
  });
  servers.push(s3);
  const gateway = createArtifactGateway({
    macOrigin: mac.url.origin, sharedSecret: secret, endpoint: s3.url.origin, publicEndpoint, bucket: 'artifacts',
    region: 'us-east-1', accessKeyId: 'fixture', secretAccessKey: 'fixture',
  });
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: gateway });
  servers.push(server);
  const request = (path: string, headers?: Record<string, string>, method = 'GET') =>
    fetch(new URL(path, server.url), { method, headers, redirect: 'manual' });
  return { request, auth, storage, local };
}

const descriptor = (mode: Descriptor['mode'] = 'cloud'): Descriptor => ({
  mode, sha256, size: 10, filename: 'onex-agent-runtime.tar.zst', content_type: 'application/octet-stream',
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.stop(true)));
});

test('authorizes every request and streams cloud ranges with the contract ETag', async () => {
  const { request, auth, storage, local } = fixture(() => descriptor());
  const download = await request(edgePath, { Authorization: token, Range: 'bytes=3-', 'If-Range': '"' + sha256 + '"' });
  expect(download.status).toBe(206);
  expect(download.headers.get('etag')).toBe('"' + sha256 + '"');
  expect(download.headers.get('content-range')).toBe('bytes 3-9/10');
  expect(download.headers.get('content-length')).toBe('7');
  expect(download.headers.get('content-disposition')).toBe('attachment; filename="onex-agent-runtime.tar.zst"');
  expect(await download.text()).toBe('3456789');

  const changed = await request(edgePath, { Authorization: token, Range: 'bytes=3-', 'If-Range': '"old-digest"' });
  expect(changed.status).toBe(200);
  expect(await changed.text()).toBe(payload);

  const impossible = await request(edgePath, { Authorization: token, Range: 'bytes=10-' });
  expect(impossible.status).toBe(416);
  expect(impossible.headers.get('content-range')).toBe('bytes */10');
  expect(await impossible.text()).toBe('');
  const queried = await request(edgePath, { Authorization: token, Range: 'bytes=-2' }, 'HEAD');
  expect(queried.status).toBe(206);
  expect(queried.headers.get('content-range')).toBe('bytes 8-9/10');
  expect(await queried.text()).toBe('');

  expect(auth).toEqual([
    ...Array.from({ length: 3 }, () => ({ path: edgePath, method: 'GET', authorization: token, shared: secret })),
    { path: edgePath, method: 'HEAD', authorization: token, shared: secret },
  ]);
  expect(storage).toEqual(([['GET', 'bytes=3-9'], ['GET', null], ['HEAD', null], ['HEAD', null]] as const).map(([method, range]) => ({
    path: '/artifacts/sha256/' + sha256, method, range, authorization: null, signed: true,
  })));
  expect(local).toEqual([]);
});

test('preserves authorization denials and never falls back after a missing cloud object', async () => {
  for (const status of [401, 403, 404, 503]) {
    const { request, storage, local } = fixture(() => status);
    const response = await request(edgePath);
    expect(response.status).toBe(status);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
    expect(await response.json()).toEqual({ error: { code: 'denied' } });
    expect(storage).toEqual([]);
    expect(local).toEqual([]);
  }
  const { request, local } = fixture(() => descriptor(), { missing: true });
  expect((await request(edgePath, { Authorization: token })).status).toBe(503);
  expect(local).toEqual([]);
});

test('only forwards local bytes when OneX selects the private fallback', async () => {
  const { request, auth, storage, local } = fixture(() => descriptor('local'));
  expect((await request('/v1/platform/tenants', { Authorization: token })).status).toBe(404);
  expect((await request(edgePath, { Authorization: token }, 'PUT')).status).toBe(405);
  expect(auth).toEqual([]);
  const response = await request(edgePath, { Authorization: token, Range: 'bytes=3-' });
  expect(response.status).toBe(206);
  expect(await response.text()).toBe('3456789');
  expect(local).toEqual([{ path: edgePath, method: 'GET', authorization: token, range: 'bytes=3-', shared: null }]);
  expect(storage).toEqual([]);
});

test('redirects only public manual installers and keeps ranged requests on the gateway', async () => {
  const { request, storage } = fixture(() => descriptor('redirect'), { publicEndpoint: 'https://dl.example' });
  expect((await request(edgePath, { Authorization: token })).status).toBe(503);
  expect(storage).toEqual([]);
  const response = await request(installerPath);
  expect(response.status).toBe(307);
  const url = new URL(response.headers.get('location')!);
  expect(url.origin).toBe('https://dl.example');
  expect(url.pathname).toBe('/artifacts/sha256/' + sha256);
  expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
  expect(url.searchParams.get('response-content-disposition')).toBe('attachment; filename="onex-agent-runtime.tar.zst"');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const range = await request(installerPath, { Range: 'bytes=-2' });
  expect(range.status).toBe(206);
  expect(await range.text()).toBe('89');
  expect(storage.map(row => row.method)).toEqual(['HEAD', 'GET']);
});
