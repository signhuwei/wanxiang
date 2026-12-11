import { expect, test } from 'bun:test';
import { ingestUsage, usageItems } from '../src/ingest';
import { caveFlowFixture } from './cave-flow-fixture';
import { cavePublisher } from './cave-package-fixture';

test('workspace and cave navigation page one authorized level, preserve direct session counts and break private links',async()=>{
  const f = await caveFlowFixture();
  try {
    const {call,tenantId} = f;
    const alice = await f.member('tree-alice',tenantId), bob = await f.member('tree-bob',tenantId);
    const c = await f.member('tree-windows',tenantId), rootOnly = await f.member('tree-root-only',tenantId);
    const {platformToken} = await f.enable('lntn');
    const dev = (await call('devices',201,alice.token,{name:'hierarchy',os:'darwin',arch:'arm64'})).device_id;
    const windows = (await call('devices',201,c.token,{name:'windows-hierarchy',os:'win32',arch:'x64'})).device_id;
    const rootDevice = (await call('devices',201,rootOnly.token,{name:'root-only-hierarchy',os:'darwin',arch:'arm64'})).device_id;
    const db = f.store.tenant(tenantId), at = new Date().toISOString();
    const nodes = [];
    // Two children of one root and a grandchild below the first. Only the
    // leaves have direct sessions; shared ancestors must appear exactly once.
    for (const [i,title] of ['root','child A','child B','grandchild'].entries()) {
      const ws = 'wsp_'+String(i+1).repeat(32), hash = String(i+1).repeat(64);
      const invitee_ids = i === 0 ? [bob.id,c.id,rootOnly.id] : i === 1 ? [bob.id,c.id] : i === 3 ? [bob.id,c.id] : [bob.id];
      const cave = await call('caves',201,alice.token,{title,template:'review',invitee_ids});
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
        if (i === 0) {
          const rootWs = 'wsp_'+'b'.repeat(32), rootHash = 'b'.repeat(64);
          sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES(?,?,?,?,?)',
            [rootWs,rootDevice,rootOnly.id,'Root-only root',rootHash]);
          sql.run('INSERT INTO cave_workspace_bindings VALUES(?,?,?,?,?)',[cave.id,rootOnly.id,rootWs,rootDevice,at]);
          sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES(?,?,?,?)',
            [rootDevice,rootOnly.id,rootHash,rootWs]);
          // C's root-cave workspace is bound to the root cave so the root→child
          // edge resolves through C's own bindings, like the levels below.
          const cRootWs='wsp_'+'d'.repeat(32), cRootHash='d'.repeat(64);
          sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES(?,?,?,?,?)',
            [cRootWs,windows,c.id,'Windows root',cRootHash]);
          sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES(?,?,?,?)',
            [windows,c.id,cRootHash,cRootWs]);
          sql.run('INSERT INTO cave_workspace_bindings VALUES(?,?,?,?,?)',[cave.id,c.id,cRootWs,windows,at]);
        }
        if (i === 1 || i === 3) {
          // C's Windows directories are bound to each cave but have independent IDs.
          const cws = i === 1 ? 'wsp_'+'a'.repeat(32) : 'wsp_'+'c'.repeat(32);
          const chash = i === 1 ? 'a'.repeat(64) : 'c'.repeat(64);
          sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES(?,?,?,?,?)',
            [cws,windows,c.id,i === 1 ? 'Windows review' : 'Windows acceptance',chash]);
          sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES(?,?,?,?)',
            [windows,c.id,chash,cws]);
          sql.run('INSERT INTO cave_workspace_bindings VALUES(?,?,?,?,?)',[cave.id,c.id,cws,windows,at]);
          if (i === 3) sql.run('INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at,workspace_id) VALUES(?,?,?,?,?,?,?)',
            ['session-windows-acceptance',windows,c.id,'codex','test',at,cws]);
        }
        if (i>=2) sql.run('INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at,workspace_id) VALUES(?,?,?,?,?,?,?)',
          ['session-'+i,dev,alice.id,i===3?'codex':'claude-code','test',at,ws]);

      });
      nodes.push({cave:cave.id,ws,hash});
    }
    const [root,child,other,grand] = nodes;
    await call('caves/'+root.cave+'/accept-invite',200,c.token,{});
    await call('caves/'+child.cave+'/accept-invite',200,c.token,{});
    await call('caves/'+grand.cave+'/invitations',200,alice.token,{user_id:c.id});
    await call('caves/'+grand.cave+'/accept-invite',200,c.token,{});
    const cEdges = db.all<{parent_cave_id:string;cave_id:string;parent_workspace_id:string;workspace_id:string}>(`SELECT link.parent_cave_id,link.cave_id,
      parent_binding.workspace_id AS parent_workspace_id,child_binding.workspace_id AS workspace_id
      FROM lntn_subcaves link JOIN cave_members parent ON parent.cave_id=link.parent_cave_id AND parent.user_id=? AND parent.status IN ('member','creator')
      JOIN cave_members child ON child.cave_id=link.cave_id AND child.user_id=parent.user_id AND child.status IN ('member','creator')
      JOIN cave_workspace_bindings parent_binding ON parent_binding.cave_id=link.parent_cave_id AND parent_binding.user_id=parent.user_id
      JOIN cave_workspace_bindings child_binding ON child_binding.cave_id=link.cave_id AND child_binding.user_id=child.user_id WHERE parent.user_id=?`,[c.id,c.id]);
    expect(cEdges.map(edge=>[edge.parent_cave_id,edge.cave_id,edge.parent_workspace_id,edge.workspace_id]))
      .toContainEqual([root.cave,child.cave,'wsp_'+'d'.repeat(32),'wsp_'+'a'.repeat(32)]);
    expect(cEdges.map(edge=>[edge.parent_cave_id,edge.cave_id,edge.parent_workspace_id,edge.workspace_id]))
      .toContainEqual([child.cave,grand.cave,'wsp_'+'a'.repeat(32),'wsp_'+'c'.repeat(32)]);
    await call('caves/'+root.cave+'/accept-invite',200,rootOnly.token,{});
    const level = (id:string,extra='',token=alice.token)=>call('observe/workspaces?parent_workspace_id='+id+extra,200,token);
    const scope = (id:string,token=alice.token)=>call('caves/'+id,200,token);
    const children = (id:string,token=alice.token,extra='')=>call('caves/'+id+'/subcaves'+extra,200,token);
    expect(await level('root')).toMatchObject({total:1,items:[{id:root.ws,child_count:2,session_count:0,actions:['read','read_child_workspaces']}]});
    const page = await level(root.ws,'&limit=1');
    expect(page).toMatchObject({total:2,items:[{id:child.ws,child_count:1,session_count:0}]});
    expect(await level(root.ws,'&limit=1&cursor='+page.next_cursor)).toMatchObject({total:2,items:[{id:other.ws,child_count:0,session_count:1}]});
    expect(await level(child.ws)).toMatchObject({total:1,items:[{id:grand.ws,child_count:0,session_count:1,actions:['read']}]});
    const windowsRoot = await level('root','',c.token);
    expect(windowsRoot.items.map((n:any)=>n.id)).toEqual(['wsp_'+'d'.repeat(32)]);
    const windowsChild = await level('wsp_'+'d'.repeat(32),'',c.token);
    expect(windowsChild.items.map((n:any)=>n.id)).toEqual(['wsp_'+'a'.repeat(32)]);
    expect((await level('wsp_'+'a'.repeat(32),'',c.token)).items).toMatchObject([{id:'wsp_'+'c'.repeat(32),session_count:1}]);
    // rootOnly joined only the root cave, so the child-side membership join
    // removes every logical edge, including from the virtual root entry point.
    expect((await level('root','',rootOnly.token)).total).toBe(0);
    expect((await level(root.ws,'',rootOnly.token)).total).toBe(0);
    expect((await level(child.ws,'',rootOnly.token)).total).toBe(0);
    expect((await level('root','&agent=codex')).items[0].child_count).toBe(1);
    expect((await level(root.ws,'&agent=codex')).items.map((n:any)=>n.id)).toEqual([child.ws]);
    expect((await call('observe/sessions?workspace_id='+root.ws,200,alice.token)).total).toBe(0);
    expect((await call('observe/sessions?workspace_id='+grand.ws,200,alice.token)).items[0].id).toBe('session-3');
    const flat = await call('observe/workspaces',200,alice.token);
    expect(flat.items.map((n:any)=>n.id)).toEqual([other.ws,grand.ws]);
    // The tenant owner can still inspect workspace summaries. Joining only the
    // child and grandchild reveals their link but never the upstream project.
    const owner = await call('auth/select-tenant',200,platformToken,{tenant_id:tenantId});
    // owner is not a cave member so the hierarchy entry point falls back to the
    // flat workspace list; the two views must match for the same token.
    const ownerFlat = await call('observe/workspaces',200,owner.token);
    expect(await level('root','',owner.token)).toEqual(ownerFlat);
    const ownerId = (await call('me',200,owner.token)).user.id;
    for (const n of [child,grand]) {
      await call('caves/'+n.cave+'/invitations',200,alice.token,{user_id:ownerId});
      await call('caves/'+n.cave+'/accept-invite',200,owner.token,{});
    }
    // Owner joins the caves but has no workspace bindings, so no logical edges are visible.
    const ownerFlatAfterJoin = await call('observe/workspaces',200,owner.token);
    const visible = await level('root','',owner.token);
    expect(visible.items.map((n:any)=>n.id)).toEqual(ownerFlatAfterJoin.items.map((n:any)=>n.id));
    expect((await level(root.ws,'',owner.token)).total).toBe(0);
    expect((await level(child.ws,'',owner.token)).total).toBe(0);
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

test('a cave-less workspace reports its own cost per device and stays scoped to its owner',async()=>{
  const f = await caveFlowFixture();
  try {
    const {call,tenantId} = f;
    const alice = await f.member('cost-alice',tenantId), bob = await f.member('cost-bob',tenantId);
    const laptop = (await call('devices',201,alice.token,{name:'cost-laptop',os:'darwin',arch:'arm64'})).device_id;
    const desktop = (await call('devices',201,alice.token,{name:'cost-desktop',os:'linux',arch:'x64'})).device_id;
    const db = f.store.tenant(tenantId), at = Date.now(), stamp = new Date(at).toISOString();
    const fixtures = [{device:laptop,cost:7},{device:desktop,cost:11}].map((row,i)=>{
      const hash = String(i+7).repeat(64), ws = 'wsp_'+String(i+7).repeat(32), session = 'cost-session-'+i;
      return {...row,hash,ws,session};
    });
    await db.write(sql=>{
      for (const row of fixtures) {
        sql.run('INSERT INTO workspaces(id,device_id,user_id,display_name,canonical_root_hash) VALUES(?,?,?,?,?)',
          [row.ws,row.device,alice.id,'/work/'+row.device,row.hash]);
        sql.run('INSERT INTO workspace_locations(device_id,user_id,root_hash,workspace_id) VALUES(?,?,?,?)',
          [row.device,alice.id,row.hash,row.ws]);
        sql.run(`INSERT INTO agent_sessions(id,device_id,user_id,agent,agent_version,started_at,workspace_id,workspace_source)
          VALUES(?,?,?,?,?,?,?,'edge_root')`,[row.session,row.device,alice.id,'codex','test',stamp,row.ws]);
      }
    });
    for (const [i,row] of fixtures.entries()) {
      await ingestUsage(f.store,tenantId,row.device,alice.id,at,()=>true,usageItems([{
        seq:1,request_id:'cost-request-'+i,session_id:row.session,provider_id:'prv_test',model:'fake',model_id:'mod_test',
        input_tokens:100,output_tokens:20,cache_read_tokens:0,cache_write_tokens:0,cost_milli:row.cost,
        at:stamp,status:'ok',complete:true }]),()=>{});
    }
    const flat = await call('observe/workspaces',200,alice.token);
    expect(flat.items).toHaveLength(2);
    // Usage without a lease stays 'unverified' until it is reconciled, so the
    // pending count is 1 per workspace; the cost itself is already final.
    expect(flat.items.map((row:any)=>({device_id:row.device_id,cost_milli:row.cost_milli,input_tokens:row.input_tokens,
      session_count:row.session_count,pending_usage_count:row.pending_usage_count})).sort((a:any,b:any)=>a.cost_milli-b.cost_milli))
      .toEqual([{device_id:laptop,cost_milli:7,input_tokens:100,session_count:1,pending_usage_count:1},
        {device_id:desktop,cost_milli:11,input_tokens:100,session_count:1,pending_usage_count:1}]);
    // Each device's own workspace is filterable, and another member sees none of it.
    const one = await call('observe/workspaces?device_id='+desktop,200,alice.token);
    expect(one.items.map((row:any)=>({id:row.id,cost_milli:row.cost_milli})))
      .toEqual([{id:fixtures[1]!.ws,cost_milli:11}]);
    expect(await call('observe/workspaces',200,bob.token)).toMatchObject({total:0,items:[]});
    // usage.workspace_id is the source: a cost still counts after its session
    // row is gone (delegation receipts name native sessions that never exist).
    await db.write(sql=>sql.run(`DELETE FROM agent_sessions WHERE id=?`,[fixtures[0]!.session]));
    expect((await call('observe/workspaces',200,alice.token)).items
      .find((row:any)=>row.device_id===laptop)).toMatchObject({cost_milli:7,session_count:0});
  } finally {await f.close();}
});
