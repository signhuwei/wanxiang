import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
    '-c','user.name=Reviewer','-c','user.email=review@example.test', ...args], { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
}

export function reviewBundles(dir: string) {
  const source = join(dir, 'source');
  mkdirSync(source);
  git(source, 'init', '-q');
  // Exercise an upload larger than the normal member task JSON limit.
  writeFileSync(join(source, 'material.bin'), randomBytes(160 * 1024));
  return ['30', '12 + 18 = 30 毫橡皮'].map((content, i) => {
    writeFileSync(join(source, 'result.txt'), content);
    git(source, 'add', '--', 'result.txt', 'material.bin');
    git(source, 'commit', '-qm', 'version ' + (i + 1));
    const path = join(dir, 'result-' + (i + 1) + '.bundle');
    git(source, 'bundle', 'create', path, 'HEAD');
    const bytes = readFileSync(path);
    return { path, bytes, content, commit: git(source, 'rev-parse', 'HEAD'), sha256: createHash('sha256').update(bytes).digest('hex') };
  });
}

export function checkDownloadedBundle(dir: string, path: string, expected: ReturnType<typeof reviewBundles>[number]) {
  assert.deepEqual(readFileSync(path), expected.bytes);
  mkdirSync(dir);
  git(dir, 'init', '-q', '--bare');
  git(dir, 'bundle', 'verify', path);
  git(dir, 'fetch', '-q', path, 'HEAD');
  assert.equal(git(dir, 'rev-parse', 'FETCH_HEAD'), expected.commit);
  assert.equal(git(dir, 'show', 'FETCH_HEAD:result.txt'), expected.content);
}
