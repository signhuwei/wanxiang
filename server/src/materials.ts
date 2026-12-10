import type { Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid } from './api';
import { hash, iso } from './credentials';
import { expectRevision, tenantActor, type ManagementOptions } from './management';
import type { Store, Transaction } from './store';

type Reader = Pick<Transaction, 'all' | 'get'>;
type Material = { id: string; cave_id: string | null; owner_id: string; kind: string; role: string; title: string;
  revision: number; sha256: string | null; content: string | null; created_at: string };
type MaterialResponse = Material & { audiences: string[] };

function withAudiences(sql: Reader, material: Material): MaterialResponse {
  const audiences = sql.all<{ audience: string }>(
    'SELECT audience FROM material_audiences WHERE material_id=? ORDER BY audience', [material.id]).map(row => row.audience);
  return { ...material, audiences };
}
export function canReadMaterial(sql: Reader, material: Material, user: string) {
  if (material.owner_id === user) return true;
  const audiences = sql.all<{ audience: string }>(
    'SELECT audience FROM material_audiences WHERE material_id=?', [material.id]).map(row => row.audience);
  if (audiences.includes('cave_members') && material.cave_id &&
      sql.get("SELECT 1 FROM cave_members WHERE cave_id=? AND user_id=? AND status IN ('creator','member')",
        [material.cave_id, user])) return true;
  return audiences.includes('explicit') &&
    !!sql.get('SELECT 1 FROM material_readers WHERE material_id=? AND user_id=?', [material.id, user]);
}

// Every material read is audited, matching the old cave excerpt path
// (contracts/work-item.md §2.5). Unauthorized reads leave no audit row and look
// like a missing object, so IDs do not leak.
export function materialRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const base = '/v1/materials';
  app.get(base + '/:id', async (c) => {
    const { db, userId } = tenantActor(store, c, opts.now());
    const material = db.get<Material>('SELECT * FROM materials WHERE id=?', [c.req.param('id')!]);
    if (!material || !canReadMaterial(db, material, userId)) throw new ApiError('not_found');
    const purpose = c.req.query('purpose') ?? 'material.detail';
    await db.write(sql => sql.run(`INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)`,
      ['aud_' + ulid(), userId, 'material.read', material.id,
        JSON.stringify({ revision: material.revision, purpose }), iso(opts.now())]));
    return c.json(withAudiences(db, material));
  });
  app.post(base, async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const { db, userId } = tenantActor(store, c, opts.now());
    const kind = body.kind;
    if (kind !== 'note' && kind !== 'excerpt') invalid('kind');
    const role = body.role ?? 'material';
    if (role !== 'material' && role !== 'memory') invalid('role');
    const content = field(body.content, 'content', 16_384);
    const cave = body.cave_id === undefined ? null : field(body.cave_id, 'cave_id');
    // Project memory belongs to a project, so it always names a cave and is
    // never private: a private note is the stash, a memory is shared.
    if (role === 'memory' && !cave) invalid('cave_id');
    const audience = body.audience ?? (role === 'memory' ? 'cave_members' : 'private');
    if (audience !== 'private' && audience !== 'cave_members' && audience !== 'explicit') invalid('audience');
    if (role === 'memory' && audience === 'private') invalid('audience');
    if (cave && !db.get("SELECT 1 FROM cave_members WHERE cave_id=? AND user_id=? AND status IN ('creator','member')",
      [cave, userId])) throw new ApiError('not_found');
    const readers = audience === 'explicit' ? body.readers : undefined;
    if (audience === 'explicit' && (!Array.isArray(readers) || readers.length === 0 || readers.length > 200 ||
        readers.some(id => typeof id !== 'string' || !db.get("SELECT 1 FROM members WHERE user_id=? AND status='active'", [id])))) {
      invalid('readers');
    }
    const id = 'mat_' + ulid();
    const at = iso(opts.now());
    await db.write(sql => {
      sql.run(`INSERT INTO materials(id,cave_id,owner_id,kind,role,title,revision,sha256,content,created_at)
        VALUES(?,?,?,?,?,?,1,?,?,?)`, [id, cave, userId, kind, role, field(body.title, 'title', 160), hash(content), content, at]);
      sql.run('INSERT INTO material_audiences(material_id,audience) VALUES(?,?)', [id, audience]);
      for (const reader of (readers as string[] | undefined) ?? []) {
        sql.run('INSERT INTO material_readers(material_id,user_id) VALUES(?,?)', [id, reader]);
      }
      sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
        ['aud_' + ulid(), userId, 'material.create', id, JSON.stringify({ revision: 1, audience }), at]);
    });
    return c.json(withAudiences(db, db.get<Material>('SELECT * FROM materials WHERE id=?', [id])!), 201);
  });
  // Publishing a private stash item or widening/narrowing its audience is an
  // owner-only revision (contracts/work-item.md §4: 改受众 is L2). Readers are
  // replaced atomically with the audience so a revision never leaks to a
  // reader who was just removed.
  app.patch(base + '/:id', async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    const { db, userId } = tenantActor(store, c, opts.now());
    const id = c.req.param('id')!;
    const current = db.get<Material>('SELECT * FROM materials WHERE id=?', [id]);
    if (!current || !canReadMaterial(db, current, userId)) throw new ApiError('not_found');
    if (current.owner_id !== userId) throw new ApiError('forbidden');
    expectRevision(body.revision, current.revision);
    const title = body.title === undefined ? current.title : field(body.title, 'title', 160);
    const content = body.content === undefined ? current.content ?? '' : field(body.content, 'content', 16_384);
    const audience = body.audience === undefined
      ? db.get<{ audience: string }>('SELECT audience FROM material_audiences WHERE material_id=?', [id])!.audience
      : body.audience;
    if (audience !== 'private' && audience !== 'cave_members' && audience !== 'explicit') invalid('audience');
    if (current.role === 'memory' && audience === 'private') invalid('audience');
    if (audience === 'cave_members' && !current.cave_id) invalid('audience');
    const replacing = body.audience !== undefined;
    const readers = audience === 'explicit'
      ? (body.readers === undefined && !replacing
        ? db.all<{ user_id: string }>('SELECT user_id FROM material_readers WHERE material_id=?', [id]).map(row => row.user_id)
        : body.readers)
      : undefined;
    if (audience === 'explicit' && (!Array.isArray(readers) || readers.length === 0 || readers.length > 200 ||
        readers.some(reader => typeof reader !== 'string' || !db.get("SELECT 1 FROM members WHERE user_id=? AND status='active'", [reader])))) {
      invalid('readers');
    }
    const at = iso(opts.now());
    const updated = await db.write(sql => {
      sql.run('UPDATE materials SET title=?,sha256=?,content=?,revision=revision+1 WHERE id=?',
        [title, hash(content), content, id]);
      if (replacing) {
        sql.run('DELETE FROM material_audiences WHERE material_id=?', [id]);
        sql.run('INSERT INTO material_audiences(material_id,audience) VALUES(?,?)', [id, audience]);
      }
      if (audience === 'explicit' && Array.isArray(readers)) {
        sql.run('DELETE FROM material_readers WHERE material_id=?', [id]);
        for (const reader of readers as string[]) {
          sql.run('INSERT INTO material_readers(material_id,user_id) VALUES(?,?)', [id, reader]);
        }
      }
      sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
        ['aud_' + ulid(), userId, 'material.update', id, JSON.stringify({ revision: current.revision + 1, audience }), at]);
      return sql.get<Material>('SELECT * FROM materials WHERE id=?', [id])!;
    });
    return c.json(withAudiences(db, updated));
  });
}
