import { readFileSync } from 'node:fs';
import { hash } from '../credentials';

// This is the exact Tooth v1 artifact uploaded by the platform publisher.
const skill = readFileSync(new URL('./SKILL.md', import.meta.url));
const templates = readFileSync(new URL('./templates.json', import.meta.url));
export const caveTool = { name: 'onex-dongtian', version: '1.0.0', kind: 'skill',
  agents: ['claude-code', 'codex'], delivery: 'selected' } as const;
export const caveArtifact = JSON.stringify({ files: [
  { path: 'SKILL.md', data: skill.toString('base64') },
  { path: 'templates.json', data: templates.toString('base64') },
] });
export const caveArtifactSha = hash(caveArtifact);

if (import.meta.main) process.stdout.write(caveArtifact);
