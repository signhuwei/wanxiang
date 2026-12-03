import { createHash } from 'node:crypto';
import { invalid } from './api';

export const MAX_MEMBER_BUNDLE_BYTES = 4 * 1024 * 1024;

// Verify the transfer envelope and pack checksum. Imported Git objects are reviewed on the recipient's machine.
export function decodeMemberBundle(encoded: unknown) {
  if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(MAX_MEMBER_BUNDLE_BYTES / 3)) invalid('bundle_base64');
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > MAX_MEMBER_BUNDLE_BYTES || bytes.toString('base64') !== encoded) invalid('bundle_base64');
  const end = bytes.subarray(0, 64 * 1024).indexOf('\n\n');
  if (end < 0) invalid('bundle_base64');
  const [signature, ...lines] = bytes.subarray(0, end).toString('utf8').split('\n');
  if (signature !== '# v2 git bundle' && signature !== '# v3 git bundle') invalid('bundle_base64');
  let format: 'sha1' | 'sha256' = 'sha1';
  if (signature === '# v3 git bundle') {
    // Full and incremental bundles are supported. Filtered packs require an external promisor.
    if (lines[0] === '@object-format=sha256') { format = 'sha256'; lines.shift(); }
    else if (lines[0] === '@object-format=sha1') lines.shift();
  }
  const hashLength = format === 'sha256' ? 32 : 20;
  const ref = new RegExp('^[0-9a-f]{' + (2 * hashLength) + '} (?:HEAD|refs/[^\\s]+)$');
  const prerequisite = new RegExp('^-[0-9a-f]{' + (2 * hashLength) + '}(?: .*)?$');
  if (!lines.some(line => ref.test(line)) || !lines.every(line => ref.test(line) || prerequisite.test(line))) invalid('bundle_base64');
  const pack = bytes.subarray(end + 2);
  if (pack.length < 12 + hashLength || !pack.subarray(0, 4).equals(Buffer.from('PACK')) || ![2, 3].includes(pack.readUInt32BE(4))) invalid('bundle_base64');
  const checksum = createHash(format).update(pack.subarray(0, -hashLength)).digest();
  if (!checksum.equals(pack.subarray(-hashLength))) invalid('bundle_base64');
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}
