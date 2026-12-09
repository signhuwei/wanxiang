import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json } from './api';
import { day, iso } from './credentials';
import { deviceActor } from './device-actor';
import { canonical, digest, strictObject } from './routing-http';
import type { Store, Transaction } from './store';

const path = '/internal/result_submit';

type Submission = {
  submit_key: string;
  command_id: string;
  session_id: string;
  material_id: string;
  revision: number;
  content_hash: string;
  summary: string;
  attachments: unknown[];
  evidence: { kind: 'native_turn'; native_session_id: string; turn_id: string } | null;
};

type Receipt = { receipt_id: string; delivery_id: string };
type StoredSubmission = Receipt & {
  revision: number; material_id: string; content_hash: string; fingerprint: string; created_by: string;
};

function parseSubmission(raw: unknown): Submission {
  // CONTRACT-PENDING: §3.3 defines the IPC payload but not the HTTP material
  // resolver. This adapter explicitly names an existing, owned material.
  const body = strictObject(raw, 'body', ['submit_key', 'command_id', 'session_id', 'material_id',
    'deliverable_revision', 'content_hash', 'summary', 'attachments', 'evidence']);
  const revision = body.deliverable_revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) invalid('deliverable_revision');
  const content_hash = field(body.content_hash, 'content_hash', 64).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(content_hash)) invalid('content_hash');
  const attachments = body.attachments === undefined ? [] : body.attachments;
  if (!Array.isArray(attachments) || attachments.length > 100) invalid('attachments');
  let evidence: Submission['evidence'] = null;
  if (body.evidence !== undefined) {
    const claimed = strictObject(body.evidence, 'evidence', ['kind', 'native_session_id', 'turn_id']);
    if (claimed.kind !== 'native_turn') invalid('evidence.kind');
    evidence = { kind: 'native_turn', native_session_id: field(claimed.native_session_id, 'evidence.native_session_id'),
      turn_id: field(claimed.turn_id, 'evidence.turn_id') };
  }
  return {
    submit_key: field(body.submit_key, 'submit_key'), command_id: field(body.command_id, 'command_id'),
    session_id: field(body.session_id, 'session_id'), material_id: field(body.material_id, 'material_id'),
    revision, content_hash, summary: field(body.summary, 'summary', 16_384), attachments, evidence,
  };
}

function submit(sql: Transaction, actor: ReturnType<typeof deviceActor>, input: Submission, at: number): Receipt {
  const { submit_key, command_id, session_id, material_id, revision, content_hash, ...content } = input;
  if (!sql.get(`SELECT 1 FROM bus_commands c
    JOIN agent_sessions s ON s.id=? AND s.device_id=? AND s.user_id=?
    JOIN materials m ON m.id=? AND m.owner_id=s.user_id
    WHERE c.id=? AND c.tenant_id=? AND c.action='run.request'
      AND (c.workspace_id IS NULL OR c.workspace_id=s.workspace_id)
      AND (c.cave_id IS NULL OR c.cave_id=m.cave_id)
      AND EXISTS (SELECT 1 FROM bus_deliveries d WHERE d.command_id=c.id AND d.device_id=s.device_id
        AND d.stage NOT IN ('cancelled','expired','skipped','failed'))`,
    [session_id, actor.device, actor.user, material_id, command_id, actor.tenant])) throw new ApiError('not_found');

  const fingerprint = digest({ command_id, session_id, material_id, revision, content_hash, ...content });
  const prior = sql.get<StoredSubmission>('SELECT * FROM bus_result_submissions WHERE submit_key=?', [submit_key]);
  if (prior) {
    if (prior.created_by !== actor.user) throw new ApiError('not_found');
    if (prior.fingerprint !== fingerprint) throw new ApiError('conflict', { reason: 'duplicate_content' });
    return { receipt_id: prior.receipt_id, delivery_id: prior.delivery_id };
  }

  const existing = sql.get<StoredSubmission>(`SELECT * FROM bus_result_submissions
    WHERE command_id=? AND session_id=? AND revision=? LIMIT 1`, [command_id, session_id, revision]);
  const latest = sql.get<StoredSubmission>(`SELECT * FROM bus_result_submissions
    WHERE command_id=? AND session_id=? ORDER BY revision DESC LIMIT 1`, [command_id, session_id]);
  let receipt: Receipt;
  if (existing) {
    if (existing.content_hash !== content_hash || existing.fingerprint !== fingerprint) {
      throw new ApiError('conflict', { reason: 'already_submitted', revision: latest?.revision ?? revision });
    }
    receipt = { receipt_id: existing.receipt_id, delivery_id: existing.delivery_id };
  } else {
    if ((latest && (latest.revision > revision || latest.material_id !== material_id)) ||
      sql.get('SELECT 1 FROM material_deliveries WHERE material_id=? AND revision=?', [material_id, revision])) {
      throw new ApiError('conflict', { reason: 'already_submitted', ...(latest && { revision: latest.revision }) });
    }
    receipt = { receipt_id: 'rct_' + ulid(at), delivery_id: 'del_' + ulid(at) };
    // Native evidence is an unverified reference, not a bus receipt or acceptance.
    const manifest = { summary: content.summary, attachments: content.attachments };
    sql.run(`INSERT INTO material_deliveries(id,material_id,revision,manifest_json,sha256,available_until,created_by,created_at)
      VALUES(?,?,?,?,?,?,?,?)`, [receipt.delivery_id, material_id, revision, JSON.stringify(canonical(manifest)),
      digest(manifest), iso(at + 7 * day), actor.user, iso(at)]);
  }
  sql.run(`INSERT INTO bus_result_submissions(submit_key,command_id,session_id,material_id,revision,content_hash,fingerprint,
    receipt_id,delivery_id,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    [submit_key, command_id, session_id, material_id, revision, content_hash, fingerprint,
      receipt.receipt_id, receipt.delivery_id, actor.user, iso(at)]);
  return receipt;
}

export function resultSubmitRoutes(app: Hono, store: Store, opts: { now: () => number }) {
  app.post(path, bodyLimit({ maxSize: 64 * 1024,
    onError: c => c.json({ error: new ApiError('too_large').body() }, 413) }), async c => {
    const at = opts.now();
    const actor = deviceActor(store, c, at);
    const input = parseSubmission(await json(c));
    const receipt = await store.tenant(actor.tenant).write(sql => submit(sql, actor, input, at));
    return c.json({ ...receipt, accepted: true as const });
  });
}
