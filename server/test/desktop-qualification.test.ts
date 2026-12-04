import { expect, test } from 'bun:test';
import { allDesktopCapabilities, hasDesktopRuntime, qualifiedDesktopRelease } from '../src/agent-catalog';
import builds from '../src/desktop-qualifications.json';

test('native runtime qualification follows the exact approved build', () => {
  const official = builds.find(row => row.agent === 'deepseek-desktop' && row.os === 'darwin' && row.qualified)!;
  expect(qualifiedDesktopRelease(official)).toBeTrue();
  expect(hasDesktopRuntime(official.agent, official.os, official.arch)).toBeTrue();
  for (const replacement of [
    { agent: 'workbuddy' }, { version: 'other-build' }, { os: 'win32' }, { arch: 'x64' },
    { sha256: 'a'.repeat(64) }, { size: official.size - 1 },
  ]) {
    expect(qualifiedDesktopRelease({ ...official, ...replacement })).toBeFalse();
  }
});

test('DeepSeek Harness rc5 is qualified for the exact Apple Silicon DMG', () => {
  const release = {
    agent: 'deepseek-desktop', version: '0.2.2-rc.5', os: 'darwin', arch: 'arm64', size: 276235917,
    sha256: 'a257ded3fbcb9211d5ea0329cec68a07bbd05a5caaa73fd46693c02aa02c52e9',
  };
  expect(qualifiedDesktopRelease(release)).toBeTrue();
  expect(qualifiedDesktopRelease({ ...release, os: 'win32', arch: 'x64' })).toBeFalse();
});

test('Codex Desktop GUI qualification and the Claude policy gate follow their respective Mac receipts', () => {
  const codex = { agent: 'codex-desktop', version: '26.1123.101703', os: 'darwin', arch: 'arm64',
    size: 524750111, sha256: '6b159b596ff98a90674a7e3e321347c93f136cd14eb61837236c636131a15649' };
  const claude = { agent: 'claude-desktop', version: '18.35363.0', os: 'darwin', arch: 'arm64',
    size: 409713491, sha256: 'c2591d682810a0ed41a62b3cdb7d9c1390864a3a9ff96d831066b8e53885fe6a' };
  expect(qualifiedDesktopRelease(codex)).toBeTrue();
  expect(qualifiedDesktopRelease({ ...codex, sha256: claude.sha256 })).toBeFalse();
  expect(qualifiedDesktopRelease(claude)).toBeFalse();
});

test('the accepted Apple Silicon WorkBuddy 5.3.8 image retains its qualification', () => {
  const build = {
    agent: 'workbuddy', version: '5.3.8', os: 'darwin', arch: 'arm64', size: 437358016,
    sha256: '583ee29d9f037523200eb0d6b59f199119922b9a11101e8174ae1963a4ce4974',
  };
  expect(qualifiedDesktopRelease(build)).toBeTrue();
  expect(qualifiedDesktopRelease({ ...build, arch: 'x64' })).toBeFalse();
  expect(qualifiedDesktopRelease({ ...build, version: '5.3.9' })).toBeFalse();
  expect(qualifiedDesktopRelease({ ...build, sha256: 'f'.repeat(64) })).toBeFalse();
});

test('the metered WorkBuddy 5.11.3 Mac build requires an Edge advertising its digest', () => {
  const release = { agent: 'workbuddy', version: '5.11.3', os: 'darwin', arch: 'arm64', size: 375366665,
    sha256: 'f3b99997b0aebfe22af4f8c0070b37946b9f839b51cf9510eb6a97c9e45aa639' };
  expect(qualifiedDesktopRelease(release)).toBeTrue();
  expect(allDesktopCapabilities.desktopReleaseSha256).toContain(release.sha256);
  expect(builds.find(row => row.sha256 === release.sha256)?.legacy_hello).not.toBe(true);
  expect(qualifiedDesktopRelease({ ...release, sha256: '0'.repeat(64) })).toBeFalse();
  expect(qualifiedDesktopRelease({ ...release, os: 'win32', arch: 'x64' })).toBeFalse();
  expect(qualifiedDesktopRelease({ agent: 'workbuddy', version: '5.3.8', os: 'win32', arch: 'x64', size: 407285928,
    sha256: 'c111bc3f54a0e53fa04924313ae660125eebffafcd5ac7722da7c3c03402cb7a' })).toBeTrue();
});

test('staged native builds retain their exact vendor identity without granting runtime access', () => {
  for (const candidate of builds.filter(row => !row.qualified)) {
    expect(candidate.sha256).toMatch(/^[a-f0-9]{64}$/);
    if (candidate.os === 'win32') {
      expect(candidate.windows?.executable).toMatch(/\.exe$/);
      expect(candidate.windows?.executable_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(candidate.windows?.asar_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(candidate.windows?.payload_sha256).toMatch(/^[a-f0-9]{64}$/);
    } else {
      expect(candidate.cdhash).toMatch(/^[a-f0-9]{40}$/);
    }
    expect(qualifiedDesktopRelease(candidate)).toBeFalse();
  }
});
