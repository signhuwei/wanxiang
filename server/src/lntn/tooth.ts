import { readFileSync } from 'node:fs';
import { hash } from '../credentials';
import release from './release.json';

export const { sha256: lntnArtifactSha, ...lntnTool } = release;

// Tooth v1 installs the files under the release name in the host skill directory.
const skill = new URL('./skills/lntn/SKILL.md', import.meta.url);
const caveResources = new URL('../dongtian/plugin/skills/onex-dongtian/', import.meta.url);
const files = [skill, new URL('templates.json', caveResources), new URL('cave-progress.json', caveResources)]
  .map(url => ({ path: url.pathname.split('/').pop()!, data: readFileSync(url).toString('base64') }));
export const lntnArtifact = JSON.stringify({ files });
if (hash(lntnArtifact) !== lntnArtifactSha) throw new Error('lntn release artifact digest changed');

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (!args.length) process.stdout.write(lntnArtifact);
  else if (args.length === 1 && args[0] === '--release-metadata') process.stdout.write(JSON.stringify(lntnTool));
  else throw new Error('Usage: bun server/src/lntn/tooth.ts [--release-metadata]');
}
