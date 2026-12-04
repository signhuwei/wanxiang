import { readFileSync } from 'node:fs';
import { hash } from '../credentials';
import manifest from './plugin/plugin.json';
import legacy from './legacy-skill.json';
import progressRelease from './progress-release.json';
import templates from './plugin/skills/onex-dongtian/templates.json';

export const caveTemplates = templates;
export const legacyCaveTool = { name: legacy.name, version: '1.0.0', kind: legacy.kind,
  agents: legacy.releases['1.0.0'], delivery: 'selected' } as const;
export const caveTool = { name: manifest.name, ...manifest.extensions['com.onec-ai.onex'].release };
export const issuedCaveSkillSha = legacy.sha256;
// Tooth v1 installs one skill. Preserve its original wire paths, byte order and digest.
const skillRoot = new URL('./plugin/skills/' + manifest.name + '/', import.meta.url);
const files = ['SKILL.md', 'templates.json'].map(path => ({
  path, data: readFileSync(new URL(path, skillRoot)).toString('base64'),
}));
export const caveArtifact = JSON.stringify({ files });
export const caveArtifactSha = hash(caveArtifact);
export const { sha256: issuedProgressSha, ...progressTool } = progressRelease;
const progressPath = 'cave-progress.json';
export const progressArtifact = JSON.stringify({ files: [...files, {
  path: progressPath, data: readFileSync(new URL(progressPath, skillRoot)).toString('base64'),
}] });
export const progressArtifactSha = hash(progressArtifact);
if (progressArtifactSha !== issuedProgressSha) throw new Error('Dongtian 1.1.0 artifact digest changed');

if (import.meta.main) {
  const args = process.argv.slice(2);
  const progress = args[0] === '--with-progress';
  if (progress) args.shift();
  if (!args.length) process.stdout.write(progress ? progressArtifact : caveArtifact);
  else if (args.length === 1 && args[0] === '--release-metadata') process.stdout.write(JSON.stringify(progress ? progressTool : caveTool));
  else throw new Error('Usage: bun server/src/dongtian/tooth.ts [--with-progress] [--release-metadata]');
}
