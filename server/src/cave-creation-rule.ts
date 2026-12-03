import type { Hono } from 'hono';
import { ulid } from 'ulid';
import { invalid, json, operation } from './api';
import { hasCavePackage, requireCavePackage } from './cave-package';
import { insertCave } from './caves';
import { iso } from './credentials';
import { expectRevision, tenantActor, type ManagementOptions } from './management';
import type { Store, Transaction } from './store';

function readRule(sql: Pick<Transaction,'get'>, user: string) {
  const row = sql.get<{enabled: number; revision: number}>(
    'SELECT enabled,revision FROM cave_creation_rules WHERE user_id=?', [user]);
  return { enabled: !!row?.enabled, revision: row?.revision ?? 1, actions: ['configure'] };
}

// The authoritative accepted receipt, rule decision and new cave share one tenant transaction.
export function onStandaloneTaskAccepted(sql: Transaction, store: Store, dataDir: string,
  task: {id: string; title: string; issuer_id: string; cave_id: string | null}, at: string) {
  if (task.cave_id) return;
  const rule = readRule(sql, task.issuer_id);
  if (!rule.enabled || !hasCavePackage(store, dataDir, sql, task.issuer_id)) return;
  const cave = insertCave(sql, { owner: task.issuer_id, title: task.title, template: 'review', occurredAt: at, at });
  sql.run('INSERT INTO cave_acceptance_origins(task_id,cave_id,rule_revision) VALUES(?,?,?)', [task.id,cave,rule.revision]);
}

export function caveCreationRuleRoutes(app: Hono, store: Store, opts: ManagementOptions) {
  const route = '/v1/cave-creation-rule';
  app.get(route, c => {
    const {db,userId} = tenantActor(store,c,opts.now());
    requireCavePackage(store, opts.dataDir, db, userId);
    return c.json(readRule(db, userId));
  });
  app.post(route, async c => {
    const actor = tenantActor(store,c,opts.now());
    const body = await json(c);
    if (typeof body.enabled !== 'boolean') invalid('enabled');
    const enabled = body.enabled;
    const op = operation(c,opts.codeSecret,opts.now(),actor.userId,body);
    return actor.db.write(sql => {
      const at = opts.now();
      const { userId } = tenantActor(store,c,at);
      requireCavePackage(store, opts.dataDir, sql, userId);
      const replay = op.read(sql);
      if (replay) return replay;
      const old = readRule(sql,userId);
      expectRevision(body.revision, old.revision);
      if (old.enabled !== enabled) {
        sql.run(`INSERT INTO cave_creation_rules(user_id,enabled,revision) VALUES(?,?,?)
          ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,revision=excluded.revision`,
        [userId, +enabled, old.revision + 1]);
        sql.run('INSERT INTO audit(id,actor,action,target,detail_json,at) VALUES(?,?,?,?,?,?)',
          ['aud_'+ulid(),userId,'cave.rule.configure',userId,JSON.stringify({enabled,revision:old.revision+1}),iso(at)]);
      }
      return op.complete(sql,{status:200,payload:readRule(sql,userId)});
    });
  });
}
