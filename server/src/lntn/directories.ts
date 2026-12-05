import type { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { ApiError, field, invalid, json } from '../api';
import { hasLntnPackage } from '../cave-package';
import { iso } from '../credentials';
import { deviceActor } from '../device-actor';
import { pagination, tenantActor, type ManagementOptions } from '../management';
import { readHead } from '../policy-data';
import type { Presence } from '../presence';
import { strictObject } from '../routing-http';
import type { Store, Transaction } from '../store';

const lifetime = 15 * 60 * 1000;
const activeDevice = "d.status='active' AND d.user_id=? AND d.token_expires_at>?";
const joinSnapshot = ' FROM devices d LEFT JOIN lntn_directory_snapshots s ON s.device_id=d.id AND s.user_id=d.user_id ';
const columns = 'd.id AS device_id,d.name,d.os,s.snapshot_id,s.policy_epoch,s.root_name,s.captured_at,s.expires_at';

type Row = {device_id:string;name:string;os:string;snapshot_id:string|null;policy_epoch:string|null;
  root_name:string|null;captured_at:string|null;expires_at:string|null};

function name(value: unknown) {
  const text = field(value,'name',255);
  if (text.startsWith('.') || /[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text)
    || /[. ]$/.test(text) || !text.isWellFormed()) invalid('name');
  return text;
}

function epoch(store: Store, sql: Pick<Transaction,'get'>, user: string) {
  if (!hasLntnPackage(store,store.dir,sql,user)) throw new ApiError('forbidden');
  const head = readHead(sql)!;
  return head.platform_revision + '/' + head.policy_revision;
}

export function directoryRoutes(app: Hono, store: Store, opts: ManagementOptions, presence: Presence) {
  function publisher(c: Context, at: number) {
    const actor = deviceActor(store,c,at);
    if (c.req.header('X-OneX-Device-Id') !== actor.device) throw new ApiError('conflict');
    return actor;
  }

  const endpoint = '/v1/edge/lntn/directories';
  app.post(endpoint, async c => {
    const initial = publisher(c,opts.now());
    const body = strictObject(await json(c),'body',['root_name','names','captured_at_ms']);
    const root = name(body.root_name), raw = body.names, timestamp = body.captured_at_ms;
    if (!Array.isArray(raw) || raw.length > 256 || Buffer.byteLength(JSON.stringify(raw)) > 48*1024) invalid('names');
    if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp)) invalid('captured_at_ms');
    const names = raw.map(name).sort();
    if (new Set(names).size !== names.length) invalid('names');
    const data = await store.tenant(initial.tenant).write(sql => {
      const now = opts.now();
      const {user,device} = publisher(c,now);
      const signature = epoch(store,sql,user);
      if (timestamp <= now-lifetime || timestamp > now+5000) invalid('captured_at_ms');
      const at = iso(timestamp), expires = iso(Math.min(timestamp,now)+lifetime);
      const id = 'dir_' + ulid();
      const inserted = sql.run(`INSERT INTO lntn_directory_snapshots VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(device_id) DO UPDATE SET user_id=excluded.user_id,snapshot_id=excluded.snapshot_id,
          policy_epoch=excluded.policy_epoch,root_name=excluded.root_name,captured_at=excluded.captured_at,
          expires_at=excluded.expires_at,names_json=excluded.names_json
        WHERE excluded.captured_at>lntn_directory_snapshots.captured_at`,
        [device,user,id,signature,root,at,expires,JSON.stringify(names)]);
      if (!inserted.changes) throw new ApiError('conflict');
      return {snapshot_id:id,captured_at:at,expires_at:expires,count:names.length};
    });
    return c.json(data,201);
  });

  app.delete(endpoint, async c => {
    const initial = publisher(c,opts.now());
    await store.tenant(initial.tenant).write(sql => {
      const now = opts.now(), {device,user} = publisher(c,now);
      const at = iso(now);
      // Retain only a timestamp to reject delayed uploads after a local clear.
      sql.run(`INSERT INTO lntn_directory_snapshots VALUES(?,?,'','',NULL,?,?,'[]')
        ON CONFLICT(device_id) DO UPDATE SET snapshot_id='',policy_epoch='',root_name=NULL,
          captured_at=max(captured_at,excluded.captured_at),expires_at=excluded.expires_at,names_json='[]'`, [device,user,at,at]);
    });
    return c.json({cleared:true});
  });

  function reader(c: Context) {
    const at = opts.now();
    const actor = tenantActor(store,c,at);
    const signature = epoch(store,actor.db,actor.userId);
    return {...actor,signature,at:iso(at)};
  }
  function describe(row: Row, signature:string, at:string, online:boolean) {
    const live = !!row.root_name && row.policy_epoch === signature && !!row.expires_at && row.expires_at>at;
    return {device_id:row.device_id,name:row.name,os:row.os,online,actions:live?['browse']:[],
      captured_at:row.root_name ? row.captured_at : null,expires_at:row.root_name ? row.expires_at : null,
      snapshot_id:live ? row.snapshot_id : null,root_name:live ? row.root_name : null};
  }

  const base = '/v1/lntn/directories';
  app.get(base,async c => {
    strictObject(c.req.query(),'query',['cursor','limit']);
    const initial = reader(c), page = pagination(c);
    const from = joinSnapshot + 'WHERE ' + activeDevice;
    const lookup = (actor: ReturnType<typeof reader>) => actor.db.all<Row>(`SELECT ${columns}${from}
      ORDER BY d.name,d.id LIMIT ? OFFSET ?`, [actor.userId,actor.at,page.limit,page.offset]);
    const devices = lookup(initial);
    const online = new Map(await Promise.all(devices.map(async d => [d.device_id,!!await presence.get(d.device_id)] as const)));
    const actor = reader(c);
    const total = actor.db.get<{n:number}>('SELECT count(*) AS n FROM devices d WHERE '+activeDevice,[actor.userId,actor.at])!.n;
    c.header('Cache-Control','no-store');
    return c.json(page.page(lookup(actor).map(d => describe(d,actor.signature,actor.at,online.get(d.device_id) ?? false)),total));
  });

  app.get(base+'/:device',async c => {
    strictObject(c.req.query(),'query',['cursor','limit','snapshot_id']);
    const id = field(c.req.param('device'),'device_id'), expected = field(c.req.query('snapshot_id'),'snapshot_id');
    const page = pagination(c), initial = reader(c);
    const from = joinSnapshot + 'WHERE d.id=? AND '+activeDevice;
    if (!initial.db.get('SELECT 1'+from,[id,initial.userId,initial.at])) throw new ApiError('not_found');
    const online = !!await presence.get(id);
    const actor = reader(c);
    const row = actor.db.get<Row>(`SELECT ${columns}${from}`, [id,actor.userId,actor.at]);
    if (!row) throw new ApiError('not_found');
    const info = describe(row,actor.signature,actor.at,online);
    if (!info.actions.length || row.snapshot_id !== expected) throw new ApiError('conflict');
    const src = actor.db.get<{names_json:string}>('SELECT names_json FROM lntn_directory_snapshots WHERE device_id=? AND snapshot_id=?',[id,expected])!;
    const names: string[] = JSON.parse(src.names_json);
    const items = names.slice(page.offset,page.offset+page.limit).map(name=>({name,relative_path:name}));
    c.header('Cache-Control','no-store');
    return c.json({...info,...page.page(items,names.length,info.actions)});
  });
}
