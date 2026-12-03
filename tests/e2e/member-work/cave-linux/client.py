"""Linux VM fixture. Credentials are ephemeral and supplied through stdin."""
import base64
import hashlib
import json
import os
from pathlib import Path
import platform
import sys
import tempfile
from urllib import request, error
import uuid

SHA="17b44cc997f5c498e809b22cdf2d9c7a9e71c02c8cc2b6c56e7c2d1239bfa526"

def emit(obj):
    print(json.dumps(obj),flush=True)

def run(cfg, temp):
    assert platform.system()=="Linux" and os.geteuid()!=0
    root=Path(temp).resolve()
    os.environ.update(HOME=str(root),NO_PROXY="127.0.0.1",no_proxy="127.0.0.1")
    wheel=root/"client.whl"
    data=base64.b64decode(cfg["wheel"],validate=True)
    assert hashlib.sha256(data).hexdigest()==SHA
    wheel.write_bytes(data)
    sys.path.insert(0,str(wheel))
    import websocket
    project=root/"review"
    project.mkdir()
    (project/"amounts.json").write_text("[12,18]\n")
    digest=lambda data: hashlib.sha256(data).hexdigest()
    proof={"environment":"isolated Lima VM on macOS","kernel":platform.system()+" "+platform.release(),
           "arch":platform.machine(),"uid":os.geteuid(),"root_hash":digest(os.fsencode(str(project))),
           "session_input":"synthetic Edge WS events","actions":[]}
    http=request.build_opener(request.ProxyHandler({}))
    host="127.0.0.1:"+str(cfg["port"])

    def call(path,body=None,key=None):
        assert not path.startswith(("/","http:","https:")) and ".." not in path
        headers={"Authorization":"Bearer "+cfg["token"],"Content-Type":"application/json"}
        if key:headers["Idempotency-Key"]=key
        req=request.Request("http://"+host+"/v1/"+path,headers=headers,data=None if body is None else json.dumps(body).encode())
        try:
            with http.open(req,timeout=15) as res:return {"status":res.status,"body":json.load(res)}
        except error.HTTPError as err:return {"status":err.code,"body":json.load(err)}

    def report(sessions,at):
        registered=call("devices",{"name":"isolated Linux participant","os":"linux","arch":"arm64"},str(uuid.uuid4()))
        assert registered["status"]==201
        dev=registered["body"]
        ws=websocket.create_connection("ws://"+host+"/v1/edge/ws",timeout=15,suppress_origin=True,
            header={"Authorization":"Bearer "+dev["device_token"],"OneX-Protocol":"0","OneX-Edge-Version":"0.1.0"})
        def receive(kind):
            while True:
                frame=json.loads(ws.recv())
                if frame.get("type")=="error":raise RuntimeError("WS "+str(frame.get("code")))
                if frame.get("type")==kind:return frame
        try:
            ws.send(json.dumps({"type":"hello","id":"open","os":"linux","arch":"arm64","edge_version":"0.1.0",
                                "config_revision":0,"outbox_last_seq":0,"lease_id":None}))
            receive("welcome")
            batch=[]
            for s in sessions:
                for kind,value in [("session_start",{"agent":s["agent"],"workspace":{"root_hash":proof["root_hash"],"name":"review"}}),
                                   ("user_message",{"content":s["content"]})]:
                    batch.append({"seq":len(batch)+1,"session_id":s["id"],"kind":kind,"at":at,"payload":value})
            ws.send(json.dumps({"type":"events","id":"fixture-events","batch":batch}))
            assert receive("events_ack")["ack_seq"]==len(batch)
        finally:ws.close()
        space,=call("observe/workspaces")["body"]["items"]
        assert space["device_id"]==dev["device_id"] and space["session_count"]==len(sessions)
        proof.update(workspace=space["id"],device=dev["device_id"],acked=len(batch))
        return space["id"]

    emit({"ready":True})
    for line in sys.stdin:
        cmd=json.loads(line)
        if cmd["cmd"]=="stop":return proof
        if cmd["cmd"]=="report":
            emit({"workspace":report(cmd["sessions"],cmd["at"])})
            continue
        path,body=cmd["path"],cmd.get("body")
        if path.endswith("/deliver") and body and body.get("content")=="12 + 18 = 30":
            a,b=json.loads((project/"amounts.json").read_bytes())
            output=project/"totals.txt"
            output.write_text(f"{a} + {b} = {a+b}")
            body["content"]=output.read_text()
            proof["file_sha256"]=digest(output.read_bytes())
        res=call(path,body,cmd.get("key"))
        if path.startswith(("caves/","member-tasks")):
            proof["actions"].append({"method":"POST" if body is not None else "GET","path":path,"status":res["status"]})
        if path.endswith("/workspaces") and res["status"]==200:
            assert body["workspace_id"]==proof["workspace"]
            proof["cave"]=path.split("/")[1]
        if path.endswith("/deliver") and res["status"]==200:
            proof["task"]=path.split("/")[1]
            proof["version"]=res["body"]["delivery_version"]
        emit(res)
    return proof

with tempfile.TemporaryDirectory(prefix="cave-member-") as temp:
    proof=run(json.loads(sys.stdin.readline()),temp)
assert not os.path.exists(temp)
emit({**proof,"workspace_temp_removed":True})
