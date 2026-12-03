import { readFileSync } from 'node:fs';
import { hash } from '../credentials';
import manifest from './plugin/plugin.json';
import templates from './plugin/skills/onex-dongtian/templates.json';

export const caveTemplates = templates;
export const legacyCaveTool = { name: 'onex-dongtian', version: '1.0.0', kind: 'skill',
  agents: ['claude-code', 'codex'], delivery: 'selected' } as const;
export const caveTool = { name: manifest.name, ...manifest.extensions['com.onec-ai.onex'].release };
export const issuedCaveSkillSha = '8651153d70d8d3c1f0e94c50abc2b08f0245c9da8079ca2ff5c5ee45293e7072';
// Tooth v1 installs one skill. Preserve its original wire paths, byte order and digest.
const skillRoot = new URL('./plugin/skills/' + manifest.name + '/', import.meta.url);
const files = ['SKILL.md', 'templates.json'].map(path => ({
  path, data: readFileSync(new URL(path, skillRoot)).toString('base64'),
}));
export const caveArtifact = JSON.stringify({ files });
export const caveArtifactSha = hash(caveArtifact);

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (!args.length) process.stdout.write(caveArtifact);
  else if (args.length === 1 && args[0] === '--release-metadata') process.stdout.write(JSON.stringify(caveTool));
  else throw new Error('Usage: bun server/src/dongtian/tooth.ts [--release-metadata]');
}
