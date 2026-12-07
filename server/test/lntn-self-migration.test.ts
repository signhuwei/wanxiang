import {expect,test} from 'bun:test';
import { Database } from 'bun:sqlite';
import { readdirSync,readFileSync } from 'node:fs';
import { join } from 'node:path';

test('036 grants, bindings, live holds, reconciled usage, tombstones and results survive the self-request migration',()=>{
  const db = new Database(':memory:');
  const dir = join(import.meta.dir,'../migrations/tenant');
  const files = readdirSync(dir).filter(f=>/^\d+_/.test(f)).sort();
  const run = (file:string) => db.transaction(()=>db.exec(readFileSync(join(dir,file),'utf8')))();
  try {
    db.exec('PRAGMA foreign_keys=ON');
    files.filter(f=>Number(f.slice(0,3))<=36).forEach(run);
    db.exec(`INSERT INTO members(user_id,role,status) VALUES('owner','member','active'),('worker','member','active');
      INSERT INTO devices(id,user_id,name,os,arch,public_key,token_hash,token_expires_at,status)
        VALUES('dev','worker','old','darwin','arm64','k','h','2099','active');
      INSERT INTO workspaces(id,device_id,user_id) VALUES('wsp','dev','worker');
      INSERT INTO leases(id,device_id,user_id,budget_milli,expires_at,status) VALUES('lease','dev','worker',1000,'2099','active');
      INSERT INTO member_tasks(id,issuer_id,assignee_id,title,description,status,created_at,updated_at)
        VALUES('task','owner','worker','Title','Description','working','2026','2026');
      INSERT INTO task_delegations(id,task_id,agent,budget_milli,device_id,session_id,native_session_id,created_at,workspace_id)
        VALUES('dlg','task','codex',100,'dev','bind','native','2026','wsp');
      INSERT INTO task_delegation_results VALUES('dlg','answer','${'a'.repeat(64)}','2026');
      INSERT INTO task_request_holds(device_id,request_id,delegation_id,native_session_id,model_id,lease_id,reserved_milli,reservation_nonce)
        VALUES('dev','paid','dlg','native','m','lease',20,'a'),('dev','pending','dlg','native','m','lease',30,'b');
      INSERT INTO task_unstarted_requests VALUES('dev','never','dlg','unique');
      INSERT INTO usage(device_id,seq,request_id,session_id,lease_id,model_id,input_tokens,output_tokens,cache_read_tokens,
        cache_write_tokens,cost_milli,status,at,complete,settlement_status)
        VALUES('dev',1,'paid','native','lease','m',2,3,0,0,10,'ok','2026',1,'pending');`);
    const tables = ['task_delegations','task_delegation_results','task_request_holds','task_unstarted_requests','usage'];
    const snapshots = () => tables.map(name=>db.query('SELECT * FROM '+name+' ORDER BY rowid').all());
    const before=snapshots();
    files.filter(f=>Number(f.slice(0,3))>36).forEach(run);
    const after=snapshots();
    // Later migrations may add attribution columns (040); the data that existed
    // at 036 must survive unchanged in the columns it already had. New columns
    // are checked separately below.
    const shared = (rows: Record<string,unknown>[], reference: Record<string,unknown>[]) =>
      rows.map((row,i)=>Object.fromEntries(Object.keys(reference[i]!).map(key=>[key,row[key]])));
    for (let t=1;t<tables.length;t++) expect(shared(after[t]!,before[t]!)).toEqual(before[t]!);
    expect(after[0][0]).toMatchObject({...before[0][0]!,self_request_id:null});
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.query("SELECT actual_milli,usage_seq FROM task_request_holds WHERE request_id='paid'").get())
      .toEqual({actual_milli:10,usage_seq:1});
    db.exec("UPDATE member_tasks SET status='submitted',updated_at='now' WHERE id='task'");
    expect(db.query('SELECT stopped_at FROM task_delegations').get()).toEqual({stopped_at:'now'});
    expect(()=>db.exec("INSERT INTO task_delegations(id,agent,budget_milli,created_at) VALUES('bad','codex',10,'a')")).toThrow();
  } finally { db.close(); }
});
