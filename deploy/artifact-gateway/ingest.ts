import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { S3Client } from 'bun';

function setting(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

export async function digest(stream: ReadableStream<Uint8Array>) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), size };
}

async function stage(source: ReadableStream<Uint8Array>, target: string, sha256: string, size: number) {
  let bytes = 0;
  const hash = createHash('sha256');
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.byteLength;
      if (bytes > size) return done(new Error('Source exceeds the declared size'));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(source as never), verify, createWriteStream(target, { flags: 'wx', mode: 0o600 }));
  if (bytes !== size || hash.digest('hex') !== sha256) throw new Error('Source size or SHA-256 does not match the release');
}

async function ingest() {
  const [sha256, declared, command, source] = process.argv.slice(2);
  const size = Number(declared);
  if (!/^[a-f0-9]{64}$/.test(sha256 ?? '') || !Number.isSafeInteger(size) || size < 1 || size > 768 * 1024 * 1024 ||
      !['stage', 'register', 'migrate'].includes(command ?? '') || (command !== 'register' && !source)) {
    throw new Error('Usage: ingest.ts SHA256 SIZE stage|migrate FILE|-   or   ingest.ts SHA256 SIZE register');
  }
  const storage = new S3Client({
    endpoint: process.env.ONEX_ARTIFACT_S3_ENDPOINT ?? 'http://127.0.0.1:19000',
    region: process.env.ONEX_ARTIFACT_S3_REGION ?? 'us-east-1',
    bucket: process.env.ONEX_ARTIFACT_S3_BUCKET ?? 'onex-artifacts',
    accessKeyId: setting('ONEX_ARTIFACT_S3_ACCESS_KEY'),
    secretAccessKey: (await readFile(setting('ONEX_ARTIFACT_S3_SECRET_FILE'), 'utf8')).trim(),
  });
  const object = storage.file(`sha256/${sha256}`);
  if (!await object.exists()) {
    if (command === 'register') throw new Error('Cloud object is missing');
    const folder = await mkdtemp(join(tmpdir(), 'onex-artifact-ingest-'));
    try {
      const staged = join(folder, 'artifact');
      const input = source === '-' ? Bun.stdin.stream() : Bun.file(source!).stream();
      await stage(input, staged, sha256!, size);
      await object.write(Bun.file(staged), { type: 'application/octet-stream' });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
  const actual = await digest(object.stream());
  if (actual.size !== size || actual.sha256 !== sha256) throw new Error('Cloud read-back size or SHA-256 does not match the release');
  if (command !== 'stage') {
    const origin = new URL(setting('ONEX_ARTIFACT_MAC_ORIGIN'));
    if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.pathname !== '/' ||
        origin.username || origin.password || origin.search || origin.hash) throw new Error('Use the private OneX HTTP loopback origin');
    const secret = (await readFile(setting('ONEX_ARTIFACT_GATEWAY_SECRET_FILE'), 'utf8')).trim();
    const response = await fetch(new URL('/v1/internal/artifact-delivery/objects', origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', 'X-OneX-Artifact-Gateway': secret }, body: JSON.stringify(actual),
    });
    if (!response.ok) throw new Error(`Object registration returned HTTP ${response.status}`);
    const registered = await response.json() as { sha256?: string; size?: number; verified_at?: string };
    if (registered.sha256 !== sha256 || registered.size !== size || !registered.verified_at) throw new Error('Object registration verification failed');
  }
  console.log(JSON.stringify({ ...actual, registered: command !== 'stage' }));
}

if (import.meta.main) {
  try { await ingest(); } catch (error) {
    console.error(error instanceof Error ? error.message : 'Artifact ingestion failed');
    process.exitCode = 1;
  }
}
