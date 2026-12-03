import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { foundation } from '../workspace-return';
import { openLinuxGuest } from './cave-linux/client';
import type { captureModelInput } from './native-cave-delegation';

type Session = { id: string; agent: string };
type Event = { kind: string; seq: number; payload: { content?: unknown } };

export async function verifyNativeCave(f: Awaited<ReturnType<typeof foundation>>, workspace: string,
  privateMarker: string, excerpt: string, delegation: { capture:ReturnType<typeof captureModelInput>; cwd:string } | null) {
  const reviewer = await f.enableCaveReview();
  const config = process.env.ONEX_CAVE_VM_SSH ?? process.env.ONEX_CAVE_LIMA_CONFIG;
  const guest = config ? await openLinuxGuest(config,reviewer.token,()=>reviewer.port) : null;
  async function participant(path: string, status: number, body?: object) {
    if (guest) {
      const result = await guest.http(path, body, body && randomUUID());
      assert.equal(result.status,status,path);
      return result.body;
    }
    const result = await f.request('/'+path,reviewer.token,body);
    assert.equal(result.status,status,path);
    return result.json();
  }
  try {
    const sessions = (await f.list('/observe/sessions?workspace_id='+workspace)).items as Session[];
    const source = sessions.find(s => s.agent === 'codex')!;
    const events = await f.list('/observe/sessions/'+source.id+'/events');
    const selected = events.items.find((event:Event) => event.kind === 'user_message' && typeof event.payload.content === 'string'
      && event.payload.content.includes(privateMarker) && event.payload.content.includes(excerpt));
    assert.ok(selected,'Actual Codex input was not available for an explicit excerpt');
    const cave = await f.api('/caves',f.worker,{title:'Private native-session review',template:'review',invitee_ids:[reviewer.user],
      source:{session_id:source.id, seq:selected.seq, excerpt}});
    assert.equal(cave.excerpt,excerpt);
    assert.deepEqual(cave.source,{session_id:source.id,seq:selected.seq});
    const path = 'caves/'+cave.id;
    const bound = await f.api('/'+path+'/workspaces',f.worker,{workspace_id:workspace});
    assert.deepEqual(bound.workspaces.map((w:{id:string}) => w.id),[workspace]);
    const invitation = await participant(path,200);
    assert.equal(invitation.membership,'invited');
    assert(!Object.hasOwn(invitation,'excerpt'));
    const member = await participant(path+'/accept-invite',200,{});
    assert.equal(member.excerpt,excerpt);
    assert.equal(member.source,null);
    assert.deepEqual(member.workspaces,[]);
    assert(!JSON.stringify(member).includes(privateMarker));
    for (const session of sessions) {
      assert(!JSON.stringify(member).includes(session.id));
      await participant('observe/sessions/'+session.id+'/events',404);
      const original = await f.list('/observe/sessions/'+session.id+'/events');
      assert(original.items.some((event:Event) => event.kind === 'user_message' && typeof event.payload.content === 'string' &&
        event.payload.content.includes(privateMarker)));
    }
    let delivery;
    if (guest) {
      const linuxWorkspace = await guest.report([{id:randomUUID(),agent:'codex',content:'Synthetic Linux session to register the local directory.'}]);
      assert.notEqual(linuxWorkspace,workspace);
      const joined = await participant(path+'/workspaces',200,{workspace_id:linuxWorkspace});
      assert.deepEqual(joined.workspaces.map((w:{id:string}) => w.id),[linuxWorkspace]);
      const task = await f.api('/member-tasks',f.worker,{cave_id:cave.id,assignee_id:reviewer.user,title:'Review the sum'});
      const taskPath = 'member-tasks/'+task.id;
      assert.equal((await participant(taskPath,200)).cave_id,cave.id);
      const claimed = await participant(taskPath+'/claim',200,{revision:task.revision});
      // The guest reads its local amounts.json and delivers the contents of its own totals.txt.
      const submitted = await participant(taskPath+'/deliver',200,{revision:claimed.revision,content:'12 + 18 = 30'});
      const signed = await f.api('/'+taskPath+'/accept',f.worker,{revision:submitted.revision,delivery_version:submitted.delivery_version});
      assert.equal(signed.cave_id,cave.id);
      assert.equal(signed.deliveries[0].content,'12 + 18 = 30');
      assert.deepEqual((await participant(taskPath,200)).receipt,signed.receipt);
      delivery = {linuxWorkspace,task:task.id,version:signed.delivery_version,sha256:signed.receipt.sha256};
    }
    let nativeDelegation;
    if (delegation) {
      const { verifyDelegatedInput } = await import('./native-cave-delegation');
      nativeDelegation = await verifyDelegatedInput(f, reviewer, cave, delegation.cwd, delegation.capture, privateMarker, source.id);
    }
    return {tooth:reviewer.release, cave:cave.id, workspace, sessions:sessions.map(({id,agent})=>({id,agent})),
      sourceSequence:selected.seq,excerpt,originalReadByOtherMember:404,priorNativeSessionsRetained:true,
      ...(delivery && {linuxDelivery:delivery}), ...(nativeDelegation && {nativeDelegation})};
  } finally { await guest?.close(); }
}
