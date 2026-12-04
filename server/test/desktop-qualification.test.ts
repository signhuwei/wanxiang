import { expect, test } from 'bun:test';
import { allDesktopCapabilities, hasDesktopRuntime, isDesktopBuildQualified, qualifiedDesktopRelease } from '../src/agent-catalog';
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

test('only the accepted Apple Silicon WorkBuddy 5.3.8 image is eligible', () => {
  const build = {
    agent: 'workbuddy', version: '5.3.8', os: 'darwin', arch: 'arm64', size: 437358016,
    sha256: '583ee29d9f037523200eb0d6b59f199119922b9a11101e8174ae1963a4ce4974',
  };
  expect(qualifiedDesktopRelease(build)).toBeTrue();
  expect(qualifiedDesktopRelease({ ...build, arch: 'x64' })).toBeFalse();
  expect(qualifiedDesktopRelease({ ...build, version: '5.3.9' })).toBeFalse();
  expect(qualifiedDesktopRelease({ ...build, sha256: 'f'.repeat(64) })).toBeFalse();
});

test('WorkBuddy requires both model policy checks even when the release is marked qualified', () => {
  const candidate = builds.find(row => row.sha256 === 'f3b99997b0aebfe22af4f8c0070b37946b9f839b51cf9510eb6a97c9e45aa639')!;
  expect(qualifiedDesktopRelease(candidate)).toBeFalse();
  expect(isDesktopBuildQualified({ ...candidate, qualified: true })).toBeFalse();
  for (const workbuddy_model_policy of [undefined, {}, { automatic_mode_disabled: true },
    { builtin_models_disabled: true }, { builtin_models_disabled: false, automatic_mode_disabled: true },
    { builtin_models_disabled: true, automatic_mode_disabled: false }]) {
    expect(isDesktopBuildQualified({ ...candidate, qualified: true, workbuddy_model_policy })).toBeFalse();
  }
  const policy = { builtin_models_disabled: true, automatic_mode_disabled: true };
  expect(isDesktopBuildQualified({ ...candidate, qualified: false, workbuddy_model_policy: policy })).toBeFalse();
  expect(isDesktopBuildQualified({ ...candidate, qualified: true, workbuddy_model_policy: policy })).toBeTrue();
  expect(hasDesktopRuntime('workbuddy', 'win32', 'x64')).toBeFalse();
  const windows = builds.find(row => row.agent === 'workbuddy' && row.os === 'win32')!;
  for (const pending of [candidate, windows]) {
    expect(qualifiedDesktopRelease(pending)).toBeFalse();
    expect(allDesktopCapabilities.desktopReleaseSha256).not.toContain(pending.sha256);
  }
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
