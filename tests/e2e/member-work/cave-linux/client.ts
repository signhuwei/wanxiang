import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createServer,connect} from 'node:net';
import {readFileSync,writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {join} from 'node:path';

// Only the loopback SSH endpoint of a dedicated local Lima VM is accepted.
export async function openLinuxGuest(config:string, token:string, currentPort:()=>number) {
  const alias='lima-cave';
  const args=['-F',config,'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ControlMaster=no','-o','ControlPath=none'];
  const resolved=execFileSync('ssh',[...args,'-G',alias],{encoding:'utf8'});
  assert(/^hostname 127\.0\.0\.1$/m.test(resolved),'Expected a local Lima VM');
  assert(/^proxycommand /m.test(resolved)===false && /^proxyjump /m.test(resolved)===false);
  const wheel=readFileSync(process.env.ONEX_CAVE_WS_WHEEL!);
  const code=readFileSync(join(import.meta.dir,'client.py'),'utf8');
  const relay=createServer(incoming=>{
    const upstream=connect(currentPort(),'127.0.0.1');
    incoming.on('error',()=>upstream.destroy());upstream.on('error',()=>incoming.destroy());
    incoming.on('close',()=>upstream.destroy());upstream.on('close',()=>incoming.destroy());
    incoming.pipe(upstream);upstream.pipe(incoming);
  });
  await new Promise<void>((ok,fail)=>relay.once('error',fail).listen(0,'127.0.0.1',ok));
  const addr=relay.address();assert(addr && typeof addr!=='string');
  const port=addr.port;
  const p=spawn('ssh',[...args,'-T','-o','ExitOnForwardFailure=yes','-R','127.0.0.1:'+port+':127.0.0.1:'+port,alias,
    `python3 -I -u -c 'import json,sys;exec(json.loads(sys.stdin.readline()))'`],{stdio:['pipe','pipe','inherit']});
  const rows=createInterface({input:p.stdout})[Symbol.asyncIterator]();
  const exit=new Promise<void>(ok=>p.once('close',()=>ok()));
  p.stdin.on('error',()=>{});
  const send=(v:unknown)=>p.stdin.write(JSON.stringify(v)+'\n');
  async function next(){const row=await rows.next();assert(!row.done,'Linux VM test client exited');return JSON.parse(row.value);}
  try {
    send(code);send({wheel:wheel.toString('base64'),port,token});assert((await next()).ready);
    return {token,
      async report(sessions:unknown){send({cmd:'report',sessions,at:new Date().toISOString()});return (await next()).workspace as string;},
      async http(path:string,body?:object,key?:string|null){send({cmd:'http',path,body,key});return next();},
      async close(){
        try {
          send({cmd:'stop'});p.stdin.end();const proof=await next();
          if(proof.task && process.env.ONEX_CAVE_VM_RECEIPT)
            writeFileSync(process.env.ONEX_CAVE_VM_RECEIPT,JSON.stringify(proof,null,2)+'\n',{flag:'wx'});
        }finally{p.stdin.end();await exit;relay.close();}
      },
    };
  }catch(e){p.stdin.end();p.kill();await exit;relay.close();throw e;}
}
