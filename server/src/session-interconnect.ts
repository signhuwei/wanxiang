import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, operation } from './api';
import { pagination, tenantActor } from './management';
import { iso } from './credentials';
import { deviceActor } from './device-actor';
import { authorizeManagedSession, managedCommand } from './edge-managed-session';
import { purgeExpiredContent, sessionPermissions } from './session-governance';
import type { ManagementOptions } from './management';
import type { Store, Transaction } from './store';

type Session = { id: string; user_id: string; agent: string; model: string | null; workspace_id: string | null;
  started_at: string; ended_at: string | null; content_purged_at: string | null };
type Inbox = { id: string; from_session: string; from_user: string; content: string; mentions_json: string;
  read_at: string | null; created_at: string };

const columns = `s.id,s.user_id,s.agent,s.model,s.workspace_id,s.started_at,s.ended_at,s.content_purged_at`;
const lastEvent = `(SELECT coalesce(max(e.at),s.started_at) FROM session_events e WHERE e.session_id=s.id)`;
const uncovered = `(SELECT count(*) FROM session_events e WHERE e.session_id=s.id AND e.kind='user_message'
  AND coalesce(json_extract(e.payload_json,'$.sidechain'),0)=0 AND json_extract(e.payload_json,'$.agent_id') IS NULL
  AND coalesce(json_extract(e.payload_json,'$.system_injected'),0)=0)`;

function state(session: Session) {
  return session.ended_at ? 'ended' : 'running';
}

function audit(sql: Transaction, actor: string, action: string, target: string, detail: object, at: number) {
  sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
    ['aud_' + ulid(), actor, action, target, JSON.stringify(detail), iso(at)]);
}

/**
 * A session is readable when it belongs to the member, or its owner shares sessions and the
 * caller is a named recipient (same rule as /v1/observe/sessions/:id).
 */
function visible(sql: Pick<Transaction, 'get' | 'all'>, viewer: string, session: Session) {
  if (session.user_id === viewer) return true;
  return sessionPermissions(sql, session.user_id).share
    && !!sql.get('SELECT 1 FROM session_shares WHERE session_id=? AND recipient=?', [session.id, viewer]);
}

function find(sql: Pick<Transaction, 'get' | 'all'>, viewer: string, id: string) {
  const session = sql.get<Session>(`SELECT ${columns} FROM agent_sessions s WHERE s.id=? AND s.content_purged_at IS NULL`, [id]);
  if (!session || !visible(sql, viewer, session)) throw new ApiError('not_found');
  return session;
}

function inbox(sql: Transaction, session: string) {
  return sql.all<Inbox>(`SELECT id,from_session,from_user,content,mentions_json,read_at,created_at
    FROM session_messages WHERE to_session=? ORDER BY created_at DESC,id LIMIT 20`, [session])
    .map(({ mentions_json, ...row }) => ({ ...row, mentions: JSON.parse(mentions_json) as string[] }));
}

function summary(session: Session) {
  return { id: session.id, agent: session.agent, model: session.model, workspace_id: session.workspace_id,
    state: state(session), started_at: session.started_at, ended_at: session.ended_at };
}

/**
 * Agent-facing session interconnect (P3): list what I can see, read one session's recent
 * turns, and leave a message. When the other session is still running, read returns
 * `state: "running"` and no answer — it never reports an unfinished run as done.
 */
export function sessionInterconnectRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const auth = (c: Context) => {
    const query = c.req.query();
    return { session: field(query.session_id, 'session_id'), release: field(query.release_id, 'release_id') };
  };

  app.get('/v1/edge/sessions', c => {
    const initial = deviceActor(store, c, opts.now());
    const { session, release } = auth(c);
    const stateFilter = c.req.query('state');
    const workspaceFilter = c.req.query('workspace_id');
    if (stateFilter !== undefined && stateFilter !== 'running' && stateFilter !== 'ended') throw new ApiError('invalid');
    c.header('Cache-Control', 'no-store');
    const db = store.tenant(initial.tenant);
    const actor = deviceActor(store, c, opts.now());
    if (actor.tenant !== initial.tenant || actor.device !== initial.device || actor.user !== initial.user) {
      throw new ApiError('forbidden');
    }
    authorizeManagedSession(store, opts, db, actor.device, actor.user, session, release);
    const own = db.all<Session & { last_event_at: string; turn_count: number; unread: number }>(`SELECT ${columns},
      ${lastEvent} AS last_event_at, ${uncovered} AS turn_count,
      (SELECT count(*) FROM session_messages m WHERE m.to_session=s.id AND m.read_at IS NULL) AS unread
      FROM agent_sessions s WHERE s.user_id=? AND s.content_purged_at IS NULL
      ORDER BY last_event_at DESC,s.id LIMIT 50`, [actor.user]);
    const shared = db.all<Session & { last_event_at: string; turn_count: number }>(`SELECT ${columns},
      ${lastEvent} AS last_event_at, ${uncovered} AS turn_count
      FROM session_shares x JOIN agent_sessions s ON s.id=x.session_id
      WHERE x.recipient=? AND s.user_id<>? AND s.content_purged_at IS NULL
      ORDER BY last_event_at DESC,s.id LIMIT 50`, [actor.user, actor.user])
      .filter(row => sessionPermissions(db, row.user_id).share)
      .map(row => ({ ...row, unread: 0 }));
    const items = [...own, ...shared]
      .filter(row => stateFilter === undefined || state(row) === stateFilter)
      .filter(row => workspaceFilter === undefined || row.workspace_id === workspaceFilter)
      .map(({ user_id, content_purged_at, last_event_at, turn_count, unread, ...row }) => ({
        ...summary({ ...row, user_id, content_purged_at } as Session), last_event_at, turn_count, unread,
        actions: user_id === actor.user ? ['read', 'message'] : ['read'],
      }));
    return c.json({ session_id: session, items });
  });

  app.get('/v1/edge/sessions/:id', c => {
    const { session, release } = auth(c);
    const id = field(c.req.param('id'), 'id');
    return managedCommand(store, opts, c, (sql, { user, device }, at) => {
      authorizeManagedSession(store, opts, sql, device, user, session, release);
      purgeExpiredContent(sql, at, id);
      const target = find(sql, user, id);
      const turns = sql.all<{ seq: number; kind: string; at: string; payload_json: string }>(`SELECT seq,kind,at,payload_json
        FROM session_events WHERE session_id=? AND kind IN ('user_message','assistant_message')
        ORDER BY seq DESC LIMIT 20`, [id]).reverse()
        .map(({ payload_json, ...row }) => ({ ...row, content: JSON.parse(payload_json).content ?? null }));
      const answer = [...turns].reverse().find(turn => turn.kind === 'assistant_message')?.content ?? null;
      // Reading your own session settles its inbox; reading someone else's never does.
      if (target.user_id === user && session === id) {
        sql.run('UPDATE session_messages SET read_at=? WHERE to_session=? AND read_at IS NULL', [iso(at), id]);
      }
      return c.json({ ...summary(target),
        last_event_at: sql.get<{ at: string }>(`SELECT ${lastEvent} AS at FROM agent_sessions s WHERE s.id=?`, [id])!.at,
        turn_count: sql.get<{ n: number }>(`SELECT ${uncovered} AS n FROM agent_sessions s WHERE s.id=?`, [id])!.n,
        answer, turns, messages: inbox(sql, id),
        actions: target.user_id === user ? ['read', 'message'] : ['read'] });
    });
  });

  app.post('/v1/edge/sessions/:id/messages', async c => {
    const body = await c.req.json().catch(() => { throw new ApiError('invalid'); });
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError('invalid');
    const row = body as Record<string, unknown>;
    if (Object.keys(row).some(key => !['session_id', 'release_id', 'content', 'mentions'].includes(key))) {
      throw new ApiError('invalid');
    }
    const session = field(row.session_id, 'session_id');
    const release = field(row.release_id, 'release_id');
    const content = field(row.content, 'content', 4096);
    if (row.mentions !== undefined && (!Array.isArray(row.mentions) || row.mentions.length > 8)) {
      throw new ApiError('invalid');
    }
    const mentions = (row.mentions ?? []) as unknown[];
    const id = field(c.req.param('id'), 'id');
    return managedCommand(store, opts, c, (sql, { user, device }, at) => {
      authorizeManagedSession(store, opts, sql, device, user, session, release);
      const target = find(sql, user, id);
      // Cross-member delivery is an L2 write; the Agent may only leave drafts there.
      if (target.user_id !== user) throw new ApiError('forbidden');
      const mentioned = mentions.map(value => field(value, 'mentions'));
      for (const mention of mentioned) find(sql, user, mention);
      const message = 'msg_' + ulid();
      const stamp = iso(at);
      sql.run(`INSERT INTO session_messages(id,from_session,from_user,to_session,content,mentions_json,created_at)
        VALUES(?,?,?,?,?,?,?)`, [message, session, user, id, content, JSON.stringify(mentioned), stamp]);
      return c.json({ message: { id: message, to_session: id, content, mentions: mentioned, created_at: stamp },
        target: { session_id: id, state: state(target), ended_at: target.ended_at } }, 201);
    });
  });

  app.get('/v1/sessions/:id/messages', async c => {
    const at = opts.now();
    const { db, userId } = tenantActor(store, c, at);
    const id = field(c.req.param('id'), 'id');
    const p = pagination(c);
    const result = await db.write(sql => {
      const target = sql.get<Session>(`SELECT ${columns} FROM agent_sessions s WHERE s.id=? AND s.content_purged_at IS NULL`, [id]);
      if (!target) throw new ApiError('not_found');
      const member = target.user_id === userId || !!sql.get(`SELECT 1 FROM caves c
        JOIN cave_members m ON m.cave_id=c.id AND m.user_id=? AND m.status IN ('creator','member')
        WHERE c.source_session_id=?`, [userId, id]);
      if (!member) throw new ApiError('not_found');
      const { n } = sql.get<{ n: number }>('SELECT count(*) AS n FROM session_messages WHERE to_session=?', [id])!;
      const items = sql.all<Inbox>(`SELECT id,from_session,from_user,content,mentions_json,read_at,created_at
        FROM session_messages WHERE to_session=? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`, [id, p.limit, p.offset])
        .map(({ mentions_json, ...row }) => ({ ...row, mentions: JSON.parse(mentions_json) as string[] }));
      audit(sql, userId, 'session.messages.read', id, { offset: p.offset, count: items.length }, at);
      return p.page(items, n);
    });
    c.header('Cache-Control', 'no-store');
    return c.json(result);
  });

  app.post('/v1/sessions/:id/messages', async c => {
    const body = await c.req.json().catch(() => { throw new ApiError('invalid'); });
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError('invalid');
    const row = body as Record<string, unknown>;
    if (Object.keys(row).some(key => !['content', 'mentions'].includes(key))) throw new ApiError('invalid');
    const content = field(row.content, 'content', 4096);
    if (row.mentions !== undefined && (!Array.isArray(row.mentions) || row.mentions.length > 8)) throw new ApiError('invalid');
    const id = field(c.req.param('id'), 'id');
    const mentions = (row.mentions ?? []).map(value => field(value, 'mentions')) as string[];
    const at = opts.now();
    const { db, userId } = tenantActor(store, c, at);
    const target = db.get<Session>(`SELECT ${columns} FROM agent_sessions s WHERE s.id=? AND s.content_purged_at IS NULL`, [id]);
    if (!target) throw new ApiError('not_found');
    if (target.user_id !== userId) throw new ApiError('forbidden');
    for (const mention of mentions) {
      const mentioned = db.get<Session>(`SELECT ${columns} FROM agent_sessions s WHERE s.id=? AND s.content_purged_at IS NULL`, [mention]);
      if (!mentioned || !visible(db, userId, mentioned)) throw new ApiError('not_found');
    }
    const op = operation(c, opts.codeSecret, at, `session-message:${userId}:${id}`, { content, mentions });
    if (!op.key) invalid('Idempotency-Key');
    const response = await db.write(sql => {
      const replay = op.read(sql);
      if (replay) return replay;
      const stamp = iso(at);
      const message = 'msg_' + ulid();
      sql.run(`INSERT INTO session_messages(id,from_session,from_user,to_session,content,mentions_json,created_at)
        VALUES(?,?,?,?,?,?,?)`, [message, id, userId, id, content, JSON.stringify(mentions), stamp]);
      return op.complete(sql, { status: 201, payload: { message: { id: message, to_session: id,
        content, mentions, created_at: stamp }, target: { session_id: id, state: state(target), ended_at: target.ended_at } } });
    });
    return response;
  });
}
