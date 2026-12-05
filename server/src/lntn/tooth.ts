import { readFileSync } from 'node:fs';
import { hash } from '../credentials';
import release from './release.json';
import draftRelease from './releases/1.1.0/release.json';
import workflowRelease from './releases/1.2.0/release.json';

export const { sha256: lntnArtifactSha, ...lntnTool } = release;

// Tooth v1 installs the files under the release name in the host skill directory.
const skill = new URL('./skills/lntn/SKILL.md', import.meta.url);
const caveResources = new URL('../dongtian/plugin/skills/onex-dongtian/', import.meta.url);
function bundle(skill: URL, extras: URL[] = []) {
  const files = [skill, new URL('templates.json', caveResources), new URL('cave-progress.json', caveResources), ...extras]
    .map(url => ({ path: url.pathname.split('/').pop()!, data: readFileSync(url).toString('base64') }));
  return JSON.stringify({ files });
}
export const lntnArtifact = bundle(skill);
if (hash(lntnArtifact) !== lntnArtifactSha) throw new Error('lntn release artifact digest changed');

export const { sha256: lntnDraftArtifactSha, ...lntnDraftTool } = draftRelease;
const draftFiles = new URL('./releases/1.1.0/', import.meta.url);
export const lntnDraftArtifact = bundle(new URL('SKILL.md', draftFiles), [new URL('draft-inspect.json', draftFiles)]);
if (hash(lntnDraftArtifact) !== lntnDraftArtifactSha) throw new Error('lntn draft release artifact digest changed');

export const { sha256: lntnWorkflowArtifactSha, ...lntnWorkflowTool } = workflowRelease;
export const lntnWorkflowArtifact = bundle(new URL('./releases/1.2.0/SKILL.md', import.meta.url), [new URL('draft-inspect.json', draftFiles)]);
if (hash(lntnWorkflowArtifact) !== lntnWorkflowArtifactSha) throw new Error('lntn workflow release artifact digest changed');

if (import.meta.main) {
  const args = process.argv.slice(2);
  let tool = lntnTool, artifact = lntnArtifact;
  if (args[0] === '--with-workflows') {
    args.shift();
    tool = lntnWorkflowTool;
    artifact = lntnWorkflowArtifact;
  } else if (args[0] === '--with-draft-inspect') {
    args.shift();
    tool = lntnDraftTool;
    artifact = lntnDraftArtifact;
  }
  if (!args.length) process.stdout.write(artifact);
  else if (args.length === 1 && args[0] === '--release-metadata') process.stdout.write(JSON.stringify(tool));
  else throw new Error('Usage: bun server/src/lntn/tooth.ts [--with-draft-inspect | --with-workflows] [--release-metadata]');
}
