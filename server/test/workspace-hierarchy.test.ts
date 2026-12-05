import { expect, test } from 'bun:test';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';

test('workspace and cave navigation page one authorized level, preserve direct session counts and break private links',async()=>{
  const f = await caveFlowFixture();
  try {
    const {call,tenantId} = f;
    const alice = await f.member('tree-alice',tenantId), bob = await f.member('tree-bob',tenantId);
    const {platformToken} = await f.enable('lntn');
    const dev = (await call('devices',201,alice.token,{name:'hierarchy',os:'darwin',arch:'arm64'})).device_id;
    const db = f.store.tenant(tenantId), at = new Date().toISOString();
    const nodes = [];
    // Two children of one root and a grandchild below the first. Only the
    // leaves have direct sessions; shared ancestors must appear exactly once.
    for (const [i,title] of ['root','child A','child B','grandchild'].entries()) {
      const ws = 'wsp_'+String(i+1).repeat(32), hash = String(i+1).repeat(64);
      const cave = await call('caves',201,alice.token,{title,template:'review',invitee_ids:[bob.id]});
      const parent = nodes[i===3 ? 1 : 0];
      await db.write(sql=>{
        sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES(?,?,?,?,?)',[ws,dev,alice.id,title,hash]);
        sql.run('INSERT INTO cave_workspace_bindings VALUES(?,?,?,?,?)',[cave.id,alice.id,ws,dev,at]);
        sql.run('INSERT INTO workspace_locations VALUES(?,?,?,?)',[dev,alice.id,hash,ws]);
        if (parent) {
          sql.run('INSERT INTO gngn_workflows VALUES(?,?,?)',[cave.id,alice.id,at]);
          sql.run(`INSERT INTO lntn_subcaves(cave_id,parent_cave_id,parent_workspace_id,workspace_id,device_id,user_id,
            parent_directory_id,child_name,child_root_hash,directory_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
            [cave.id,parent.cave,parent.ws,ws,dev,alice.id,parent.hash,title,hash,hash,at]);
        }
        if (i>=2) sql.run('INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at,workspace_id) VALUES(?,?,?,?,?,?,?)',
          ['session-'+i,dev,alice.id,i===3?'codex':'claude-code','test',at,ws]);
      });
      nodes.push({cave:cave.id,ws,hash});
    }
    const [root,child,other,grand] = nodes;
    const level = (id:string,extra='',token=alice.token)=>call('observe/workspaces?parent_workspace_id='+id+extra,200,token);
    const scope = (id:string,token=alice.token)=>call('caves/'+id,200,token);
    const children = (id:string,token=alice.token,extra='')=>call('caves/'+id+'/subcaves'+extra,200,token);
    expect(await level('root')).toMatchObject({total:1,items:[{id:root.ws,child_count:2,session_count:0,actions:['read','read_child_workspaces']}]});
    const page = await level(root.ws,'&limit=1');
    expect(page).toMatchObject({total:2,items:[{id:child.ws,child_count:1,session_count:0}]});
    expect(await level(root.ws,'&limit=1&cursor='+page.next_cursor)).toMatchObject({total:2,items:[{id:other.ws,child_count:0,session_count:1}]});
    expect(await level(child.ws)).toMatchObject({total:1,items:[{id:grand.ws,child_count:0,session_count:1,actions:['read']}]});
    expect((await level('root','&agent=codex')).items[0].child_count).toBe(1);
    expect((await level(root.ws,'&agent=codex')).items.map((n:any)=>n.id)).toEqual([child.ws]);
    expect((await call('observe/sessions?workspace_id='+root.ws,200,alice.token)).total).toBe(0);
    expect((await call('observe/sessions?workspace_id='+grand.ws,200,alice.token)).items[0].id).toBe('session-3');
    const flat = await call('observe/workspaces',200,alice.token);
    expect(flat.items.map((n:any)=>n.id)).toEqual([other.ws,grand.ws]);
    // The tenant owner can still inspect workspace summaries. Joining only the
    // child and grandchild reveals their link but never the upstream project.
    const owner = await call('auth/select-tenant',200,platformToken,{tenant_id:tenantId});
    expect(await level('root','',owner.token)).toEqual(flat);
    const ownerId = (await call('me',200,owner.token)).user.id;
    for (const n of [child,grand]) {
      await call('caves/'+n.cave+'/invitations',200,alice.token,{user_id:ownerId});
      await call('caves/'+n.cave+'/accept-invite',200,owner.token,{});
    }
    const visible = await level('root','',owner.token);
    expect(visible.items.map((n:any)=>n.id)).toEqual([child.ws,other.ws]);
    expect((await level(root.ws,'',owner.token)).total).toBe(0);
    expect((await level(child.ws,'',owner.token)).items[0].id).toBe(grand.ws);
    expect((await scope(child.cave)).parent_cave).toMatchObject({id:root.cave,title:'root'});
    expect(await scope(root.cave)).toMatchObject({gngn:{enabled:false},actions:expect.arrayContaining(['start_gngn_task','start_gngn_cave'])});
    expect(await scope(child.cave)).toMatchObject({gngn:{enabled:true},actions:expect.arrayContaining(['start_gngn_task'])});
    expect(await children(root.cave,alice.token,'?q=child%20A')).toMatchObject({total:1,items:[{id:child.cave}]});
    expect(await children(child.cave)).toMatchObject({total:1,items:[{id:grand.cave}]});

    // Bob can enter the root and grandchild directly, but cannot traverse or
    // identify an intermediate cave before accepting that specific invitation.
    for (const n of [root,grand]) await call('caves/'+n.cave+'/accept-invite',200,bob.token,{});
    expect((await scope(root.cave,bob.token)).actions).not.toContain('read_subcaves');
    expect((await scope(root.cave,bob.token)).actions).not.toContain('start_gngn_cave');
    expect(await children(root.cave,bob.token)).toMatchObject({total:0});
    await call('caves/'+child.cave+'/subcaves',404,bob.token);
    expect((await scope(grand.cave,bob.token)).parent_cave).toBeUndefined();
    await call('caves/'+child.cave+'/accept-invite',200,bob.token,{});
    expect((await children(root.cave,bob.token)).items.map((n:any)=>n.id)).toEqual([child.cave]);
    expect((await scope(grand.cave,bob.token)).parent_cave.id).toBe(child.cave);
    expect((await level('root','',bob.token)).total).toBe(0);

    await cavePublisher(f.url,tenantId,platformToken).sign([],['codex']);
    expect(await level('root')).toEqual(flat);
    expect((await level(root.ws)).total).toBe(0);
    await call('caves/'+root.cave+'/subcaves',403,alice.token);
  } finally {await f.close();}
});
