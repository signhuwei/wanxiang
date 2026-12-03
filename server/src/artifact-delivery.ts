import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono, type Context } from 'hono';
import { ulid } from 'ulid';
import { ApiError, invalid, json, operation } from './api';
import { iso } from './credentials';
import { enumField, expectRevision, int, platformActor, type ManagementOptions } from './management';
import type { Store, Transaction } from './store';

export const artifactDeliveryKinds = ['agent', 'agent_runtime', 'tool', 'desktop', 'desktop_update'] as const;
export const artifactDeliveryModes = ['local', 'cloud', 'redirect'] as const;
export type ArtifactDeliveryKind = typeof artifactDeliveryKinds[number];
export type ArtifactDeliveryMode = typeof artifactDeliveryModes[number];
type Identity = { sha256: string; size: number };
export type ArtifactDeliveryTarget = Identity & { kind: ArtifactDeliveryKind; path: string | null; filename?: string; content_type: string };
type Location = Identity & Pick<ArtifactDeliveryTarget, 'kind' | 'path'>;
type Defaults = { kind: ArtifactDeliveryKind; mode: ArtifactDeliveryMode; revision: number };
type Override = { kind: ArtifactDeliveryKind; sha256: string; mode: ArtifactDeliveryMode | null; revision: number };
type Reader = Pick<Transaction, 'get'>;
type Resolve = (c: Context) => ArtifactDeliveryTarget | Promise<ArtifactDeliveryTarget>;

const digestPattern = /^[a-f0-9]{64}$/;
const secretPattern = /^[A-Za-z0-9._~-]{32,256}$/;
const secretHash = (secret: string) => createHash('sha256').update(secret).digest();
const internal = '/v1/internal/artifact-delivery';
const platform = '/v1/platform/artifact-delivery';

export function artifactGatewaySecret(dataDir: string, configuredPath?: string) {
  const path = configuredPath ?? join(dataDir, '.artifact-gateway-secret');
  if (configuredPath === undefined && !lstatSync(path, { throwIfNoEntry: false })) return undefined;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 258) throw new Error('Invalid artifact gateway secret file');
  const secret = readFileSync(path, 'utf8').trim();
  if (!secretPattern.test(secret)) throw new Error('Invalid artifact gateway secret');
  return secret;
}

function validIdentity({ sha256, size }: Identity) {
  return digestPattern.test(sha256) && Number.isSafeInteger(size) && size > 0;
}

export function hasLocalArtifact(target: Pick<Location, 'path' | 'size'>) {
  const stat = target.path && lstatSync(target.path, { throwIfNoEntry: false });
  return !!stat && stat.isFile() && stat.size === target.size;
}

export function hasCloudArtifact(sql: Reader, target: Identity) {
  return validIdentity(target) && !!sql.get('SELECT 1 FROM artifact_cloud_objects WHERE sha256=? AND size=?', [target.sha256, target.size]);
}

export function artifactDeliveryMode(sql: Reader, target: Pick<Location, 'kind' | 'sha256'>): ArtifactDeliveryMode {
  return sql.get<{ mode: ArtifactDeliveryMode }>(`SELECT coalesce(o.mode,d.mode) mode FROM artifact_delivery_defaults d
    LEFT JOIN artifact_delivery_overrides o ON o.kind=d.kind AND o.sha256=? WHERE d.kind=?`, [target.sha256, target.kind])?.mode ?? 'local';
}

export function hasDeliveryArtifact(store: Store, target: Location) {
  return validIdentity(target) && (hasLocalArtifact(target) || (store.artifactGatewayEnabled
    && artifactDeliveryMode(store.system, target) !== 'local' && hasCloudArtifact(store.system, target)));
}

function deliveryMode(store: Store, target: ArtifactDeliveryTarget): ArtifactDeliveryMode {
  if (!validIdentity(target)) throw new ApiError('not_found');
  const mode = artifactDeliveryMode(store.system, target);
  if (mode !== 'local' && hasCloudArtifact(store.system, target)) return mode;
  if (hasLocalArtifact(target)) return 'local';
  throw new ApiError('not_found');
}

// An unsupported Range header gets the full object. A valid range with no overlap gets 416.
function byteRange(header: string | null, size: number) {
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

function localDownload(target: ArtifactDeliveryTarget, request?: Request) {
  const { path, sha256, size, filename, content_type } = target;
  if (!path || !validIdentity(target) || !hasLocalArtifact(target)) throw new ApiError('not_found');
  const file = Bun.file(path);
  const headers = new Headers({ 'cache-control': 'no-store', 'content-type': content_type,
    'content-length': String(size), 'x-content-type-options': 'nosniff' });
  if (filename) headers.set('content-disposition', `attachment; filename="${filename}"`);
  if (!request) return new Response(file, { headers });
  const etag = `"${sha256}"`;
  headers.set('accept-ranges', 'bytes');
  headers.set('etag', etag);
  const validator = request.headers.get('if-range');
  const range = validator === null || validator === etag ? byteRange(request.headers.get('range'), size) : undefined;
  if (range === null) {
    headers.set('content-range', `bytes */${size}`);
    headers.set('content-length', '0');
    return new Response(null, { status: 416, headers });
  }
  if (!range) return new Response(file, { headers });
  const { start, end } = range;
  headers.set('content-range', `bytes ${start}-${end}/${size}`);
  headers.set('content-length', String(end - start + 1));
  return new Response(file.slice(start, end + 1), { status: 206, headers });
}

export function artifactDownloadRoute(app: Hono, store: Store, opts: ManagementOptions, path: string, resolve: Resolve, ranged = false) {
  app.get(path, async c => localDownload(await resolve(c), ranged ? c.req.raw : undefined));
  opts.artifactAuthorizer?.get(path, async c => {
    const target = await resolve(c);
    const { sha256, size, filename, content_type } = target;
    return c.json({ mode: deliveryMode(store, target), sha256, size, filename, content_type });
  });
}

export function artifactDeliveryRoutes(app: Hono, store: Store, opts: ManagementOptions, secret?: string) {
  if (secret !== undefined && !secretPattern.test(secret)) throw new Error('Invalid artifact gateway secret');
  const expected = secret && secretHash(secret);
  const authorizer = new Hono();
  authorizer.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: error.body() }, error.status);
    throw error;
  });
  authorizer.notFound(c => c.json({ error: new ApiError('not_found').body() }, 404));

  function requireGateway(c: Context) {
    if (!expected) throw new ApiError('not_found');
    const presented = c.req.header('X-OneX-Artifact-Gateway');
    if (!presented || !secretPattern.test(presented) || !timingSafeEqual(expected, secretHash(presented))) {
      throw new ApiError('unauthenticated');
    }
  }

  app.post(`${internal}/authorize`, async c => {
    requireGateway(c);
    const { path, method } = await json(c);
    enumField(method, 'method', ['GET', 'HEAD']);
    // Disallow alternate encodings and all URL syntax except canonical route segments.
    // Only registered downloads exist in this router, with no admin or write endpoints.
    if (typeof path !== 'string' || !/^\/v1(?:\/[A-Za-z0-9_-]{1,128}){2,5}$/.test(path)) throw new ApiError('not_found');
    const headers = new Headers();
    const auth = c.req.header('Authorization');
    if (auth !== undefined) headers.set('Authorization', auth);
    return authorizer.request(`http://artifact-delivery.internal${path}`, { headers });
  });

  app.post(`${internal}/objects`, async c => {
    requireGateway(c);
    const body = await json(c);
    if (Object.keys(body).some(key => key !== 'sha256' && key !== 'size')) invalid('body');
    const sha256 = parseDigest(body.sha256);
    const size = int(body.size, 'size', 1, 768 * 1024 * 1024);
    const verified_at = iso(opts.now());
    const result = await store.system.write(sql => {
      const previous = sql.get<Identity & { verified_at: string }>('SELECT * FROM artifact_cloud_objects WHERE sha256=?', [sha256]);
      if (previous) {
        if (previous.size !== size) throw new ApiError('conflict');
        return { object: previous, changed: false };
      }
      sql.run('INSERT INTO artifact_cloud_objects (sha256,size,verified_at) VALUES (?,?,?)', [sha256, size, verified_at]);
      return { object: { sha256, size, verified_at }, changed: true };
    });
    if (result.changed) opts.onConfigChange?.();
    return c.json(result.object);
  });

  app.get(platform, c => {
    platformActor(store, c, opts.now());
    return c.json({ defaults: store.system.all<Defaults>('SELECT kind,mode,revision FROM artifact_delivery_defaults ORDER BY kind'), actions: ['update'] });
  });
  app.get(`${platform}/:kind/:sha256`, c => {
    platformActor(store, c, opts.now());
    const kind = enumField(c.req.param('kind'), 'kind', artifactDeliveryKinds);
    const sha256 = parseDigest(c.req.param('sha256'));
    return c.json(readOverride(store.system, kind, sha256));
  });
  app.put(`${platform}/:kind`, updateDelivery(store, opts, false));
  app.put(`${platform}/:kind/:sha256`, updateDelivery(store, opts, true));
  return authorizer;
}

function parseDigest(input: unknown) {
  if (typeof input !== 'string' || !digestPattern.test(input)) invalid('sha256');
  return input;
}

function readOverride(sql: Reader, kind: ArtifactDeliveryKind, sha256: string): Override {
  return sql.get<Override>('SELECT * FROM artifact_delivery_overrides WHERE kind=? AND sha256=?', [kind, sha256])
    ?? { kind, sha256, mode: null, revision: 0 };
}

function updateDelivery(store: Store, opts: ManagementOptions, override: boolean) {
  return async (c: Context) => {
    const at = opts.now();
    const actor = platformActor(store, c, at);
    const kind = enumField(c.req.param('kind'), 'kind', artifactDeliveryKinds);
    const sha256 = override ? parseDigest(c.req.param('sha256')) : undefined;
    const body = await json(c);
    if (Object.keys(body).some(key => key !== 'mode' && key !== 'revision')) invalid('body');
    const mode = override && body.mode === null ? null : enumField(body.mode, 'mode', kind === 'desktop' ? artifactDeliveryModes : ['local', 'cloud']);
    const op = operation(c, opts.codeSecret, at, actor, body);
    const result = await store.system.write(sql => {
      if (!sql.get('SELECT 1 FROM platform_admins WHERE user_id=?', [actor])) throw new ApiError('forbidden');
      const cached = op.read(sql);
      if (cached) return { response: cached, changed: false };
      const previous = sha256 ? readOverride(sql, kind, sha256)
        : sql.get<Defaults>('SELECT * FROM artifact_delivery_defaults WHERE kind=?', [kind])!;
      expectRevision(body.revision, previous.revision, override ? 0 : 1);
      const next = { ...previous, mode, revision: previous.revision + 1 };
      if (sha256) {
        sql.run(`INSERT INTO artifact_delivery_overrides (kind,sha256,mode,revision) VALUES (?,?,?,?)
          ON CONFLICT (kind,sha256) DO UPDATE SET mode=excluded.mode, revision=excluded.revision`, [kind, sha256, mode, next.revision]);
      } else {
        sql.run('UPDATE artifact_delivery_defaults SET mode=?,revision=? WHERE kind=?', [mode, next.revision, kind]);
      }
      sql.run('INSERT INTO platform_audit (id,actor,action,target,detail_json,at) VALUES (?,?,?,?,?,?)',
        [`aud_${ulid()}`, actor, 'artifact_delivery.update', sha256 ? `${kind}/${sha256}` : kind, JSON.stringify(next), iso(at)]);
      return { response: op.complete(sql, { status: 200, payload: next }), changed: true };
    });
    if (result.changed) opts.onConfigChange?.();
    return result.response;
  };
}
