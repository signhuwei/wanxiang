import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveImageId } from './pack';

test('sealing binds the containerd manifest ID, source revision and architecture to the release tag', () => {
  const dir = mkdtempSync(join(tmpdir(), 'onex-release-oci-'));
  const commit = '1'.repeat(40);
  const blobs = join(dir, 'blobs/sha256');
  const archive = join(dir, 'server.tar.gz');
  mkdirSync(blobs, { recursive: true });
  function blob(value: unknown) {
    const bytes = JSON.stringify(value);
    const hex = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(blobs, hex), bytes);
    return 'sha256:' + hex;
  }
  function pack(architecture = 'arm64', revision = commit) {
    const config = blob({ os: 'linux', architecture, config: { Labels: { 'org.opencontainers.image.revision': revision } } });
    const image = blob({ config: { digest: config } });
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ manifests: [{ digest: image, annotations: { 'org.opencontainers.image.ref.name': commit } }] }));
    execFileSync('tar', ['-czf', archive, '-C', dir, 'index.json', 'blobs']);
    return { config, image };
  }
  try {
    const { config, image } = pack();
    expect(archiveImageId(archive, commit)).toBe(image);
    expect(image).not.toBe(config);
    expect(() => archiveImageId(archive, '2'.repeat(40))).toThrow('release tag');
    writeFileSync(join(blobs, config.slice(7)), '{}');
    execFileSync('tar', ['-czf', archive, '-C', dir, 'index.json', 'blobs']);
    expect(() => archiveImageId(archive, commit)).toThrow('checksum mismatch');
    pack('amd64');
    expect(() => archiveImageId(archive, commit)).toThrow('platform or source revision');
    pack('arm64', '2'.repeat(40));
    expect(() => archiveImageId(archive, commit)).toThrow('platform or source revision');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
