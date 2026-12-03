import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventItems, ingestEvents } from '../src/ingest';
import { QueuedDatabase, Store } from '../src/store';
import { seedTenant } from '../src/seed';

const at = '2026-11-19T12:00:00.000Z';
const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64);
const createMember = "INSERT INTO members(user_id,role,status) VALUES (?,'member','active')";
const createDevice = `INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
  VALUES (?,?,'Mac','darwin','arm64','fixture',?,'2099-01-01T00:00:00Z','active')`;
type Binding = {id: string; workspace_id: string | null; workspace_source: string | null};

test.each([25,26])('upgrades a v%i tenant in place using only unambiguous session roots and preserves history on reopen', (version) => {
  const dir = mkdtempSync(join(tmpdir(), 'onex-workspace-upgrade-'));
  const path = join(dir,'legacy.sqlite');
  const raw = new Database(path);
  const history = [
    ['claude','dev1','alice','claude-code',a], ['codex','dev1','alice','codex',a],
    ['other-folder','dev1','alice','codex',b], ['different-device','dev2','alice','codex',a],
    ['different-person','dev3','bob','codex',a], ['missing','dev1','alice','kimi-code',null],
    ['invalid','dev1','alice','codex','demo'], ['ambiguous','dev1','alice','codex',a],
    ['private-native','dev1','alice','codex-desktop',a], ['desktop','dev1','alice','deepseek-desktop',a], ['rolling','dev1','alice','codex',null], ['fallback','dev1','alice','claude-desktop',c],
  ] as const;
  try {
    const migrations = join(import.meta.dir,'../migrations/tenant');
    for (const file of readdirSync(migrations).filter(f=>Number(f.slice(0,3))<=version).sort()) raw.exec(readFileSync(join(migrations,file),'utf8'));
    raw.exec(`PRAGMA user_version=${version}`);
    for (const id of ['alice','bob']) raw.run(createMember, [id]);
    for (const [id,user] of [['dev1','alice'],['dev2','alice'],['dev3','bob']]) raw.run(createDevice,[id,user,id]);
    let sequence = 0;
    for (const [sid,device,user,agent,hash] of history) {
      raw.run('INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at,last_event_at) VALUES (?,?,?,?,?,?,?)',
        [sid,device,user,agent,'fixture',at,at]);
      const add = (kind:string, payload:object) => raw.run('INSERT INTO session_events(device_id,seq,session_id,kind,at,payload_json) VALUES (?,?,?,?,?,?)',
        [device,++sequence,sid,kind,at,JSON.stringify(payload)]);
      add('session_start',sid === 'rolling' ? {agent, workspace:{root_hash:a,name:'Sample'}} : {agent,cwd_hash:hash});
      add('user_message',{content:'fixture',cwd_hash:c});
      if (sid === 'ambiguous') add('session_start',{agent,cwd_hash:b});
    }
    const originals = raw.query('SELECT * FROM session_events ORDER BY seq').all();
    raw.close();
    const db = new QueuedDatabase(path,'tenant');
    let snapshot: Binding[];
    try {
      snapshot = db.all<Binding>('SELECT id,workspace_id,workspace_source FROM agent_sessions ORDER BY id');
      const lookup = (sid:string) => snapshot.find(s=>s.id===sid)!;
      expect(lookup('claude').workspace_id).toMatch(/^wsp_[a-f0-9]{32}$/);
      expect(lookup('codex').workspace_id).toBe(lookup('claude').workspace_id);
      expect(lookup('rolling').workspace_id).toBe(lookup('claude').workspace_id);
      expect(lookup('desktop').workspace_id).toBe(lookup('codex').workspace_id);
      expect(lookup('desktop').workspace_source).toBe('corroborated_cwd_hash');
      expect(new Set(['claude','other-folder','different-device','different-person'].map(id=>lookup(id).workspace_id)).size).toBe(4);
      for (const id of ['invalid','missing','fallback','ambiguous','private-native']) expect(lookup(id).workspace_id).toBeNull();
      expect(db.all('SELECT * FROM session_events ORDER BY seq')).toEqual(originals);
      expect(db.get('SELECT count(*) AS changed FROM agent_sessions WHERE revision<>1 OR started_at<>? OR last_event_at<>?',[at,at])).toEqual({changed:0});
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally { db.close(); }
    const reopen = new QueuedDatabase(path,'tenant');
    try { expect(reopen.all('SELECT id,workspace_id,workspace_source FROM agent_sessions ORDER BY id')).toEqual(snapshot); }
    finally { reopen.close(); }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('replayed and resumed sessions keep a stable assignment, optional hints corroborate legacy desktop records',async () => {
  const dir = mkdtempSync(join(tmpdir(),'onex-workspace-ingest-'));
  const store = new Store(dir,1);
  try {
    const {tenantId,userId} = await seedTenant(store,{target:'workspace@example.test',now:Date.parse(at)});
    const db = store.tenant(tenantId);
    await db.write(sql=>sql.run(createDevice,['dev',userId,'token']));
    const send = (seq:number,id:string,kind:string,payload:object) => ingestEvents(store,tenantId,'dev',userId,Date.parse(at),()=>true,
      eventItems([{seq,session_id:id,kind,at,payload}]),()=>{});
    const space = (id:string) => db.get<Omit<Binding,'id'>>('SELECT workspace_id,workspace_source FROM agent_sessions WHERE id=?',[id]);
    const root = {workspace:{root_hash:a,name:'OneX'},cwd_hash:b,agent:'codex'};
    await send(1,'old','session_start',{agent:'deepseek-desktop',cwd_hash:b});
    expect(space('old')?.workspace_id).toBeNull();
    const revision = () => db.get<{revision:number}>("SELECT revision FROM agent_sessions WHERE id='old'")!.revision;
    const before = revision();
    await send(3,'new','session_start',root);
    expect(revision()).toBe(before + 1);
    const ws = space('new')!.workspace_id;
    expect(ws).toMatch(/^wsp_[a-f0-9]{32}$/);
    expect(space('old')).toEqual({workspace_id:ws,workspace_source:'corroborated_cwd_hash'});
    expect(await send(2,'new','user_message',{content:'sample',cwd_hash:c})).toBe(3);
    expect(await send(3,'new','session_start',root)).toBe(3);
    await send(4,'new','session_resume',{workspace:{root_hash:c,name:'subfolder'}});
    expect(space('new')?.workspace_id).toBe(ws);
    await send(5,'legacy','session_start',{cwd_hash:a,agent:'kimi-code'});
    expect(space('legacy')?.workspace_id).toBe(ws);
    await send(6,'unknown','session_start',{cwd_hash:a,workspace:null,agent:'codex'});
    expect(space('unknown')?.workspace_id).toBeNull();
    await send(7,'private','session_start',{workspace:{root_hash:c,name:'path/should/not/appear',path:'/private/local'},agent:'codex'});
    const normalized=db.get<{payload_json:string}>('SELECT payload_json FROM session_events WHERE seq=7')!;
    expect(JSON.parse(normalized.payload_json).workspace).toEqual({root_hash:c});
    await send(8,'private','session_resume',{workspace:{root_hash:c,name:'folder\u202efile'}});
    const resumed = db.get<{payload_json:string}>('SELECT payload_json FROM session_events WHERE seq=8')!;
    expect(JSON.parse(resumed.payload_json).workspace).toEqual({root_hash:c});
    await send(9,'private-native','session_start',{agent:'codex-desktop',cwd_hash:a});
    expect(space('private-native')?.workspace_id).toBeNull();
    await send(10,'private-native','session_resume',{workspace:{root_hash:c}});
    expect(space('private-native')?.workspace_id).toBe(space('private')?.workspace_id);
    expect(db.get('SELECT count(*) AS n FROM workspaces')).toEqual({n:2});
    expect(db.get('SELECT display_name FROM workspaces WHERE id=?',[ws!])).toEqual({display_name:'OneX'});
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
});
