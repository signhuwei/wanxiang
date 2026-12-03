"""Launch the real Linux daemon and call the installed MCP from Codex App Server."""
import hashlib
import json
import os
from pathlib import Path
import platform
import signal
import socket
import subprocess
import sys
import tempfile
import time
from uuid import uuid4


def emit(**fields):
    print(json.dumps(fields), flush=True)


def digest(file):
    h = hashlib.sha256()
    with file.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def ipc(home, cmd, **args):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(60)
        sock.connect(str(home / "onexd.sock"))
        sock.sendall((json.dumps(dict(cmd=cmd, **args)) + "\n").encode())
        result = json.loads(sock.makefile().readline())
        if not result["ok"]:
            raise RuntimeError(result.get("error", {}).get("code", cmd))
        return result


def wait(probe, name):
    for _ in range(200):
        try:
            if result := probe():
                return result
        except (FileNotFoundError, ConnectionRefusedError):
            pass
        time.sleep(0.1)
    raise TimeoutError(name)


def stop(proc):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def inspect(launch, name, nonce):
    proc = subprocess.Popen([launch["program"], *launch["args"], "app-server", "--listen", "stdio://"],
                            env=launch["env"], cwd=launch["cwd"], stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, text=True)

    def rpc(method, **params):
        req = str(uuid4())
        proc.stdin.write(json.dumps(dict(id=req, method=method, params=params)) + "\n")
        proc.stdin.flush()
        for line in proc.stdout:
            response = json.loads(line)
            if response.get("id") == req:
                if "error" in response:
                    raise RuntimeError((method, response["error"]))
                return response["result"]
        raise RuntimeError("Codex closed before " + method)
    try:
        rpc("initialize", clientInfo={"name": "onex-test", "version": "1"}, capabilities={"experimentalApi": True})
        proc.stdin.write('{"method":"initialized"}\n')
        proc.stdin.flush()
        thread = rpc("thread/start", cwd=launch["cwd"], sandbox="read-only", approvalPolicy="never")["thread"]["id"]
        servers = rpc("mcpServerStatus/list", threadId=thread, detail="full")
        if not nonce:
            assert not any(s["name"] == name for s in servers["data"]), "revoked tool in new session"
            return {"thread": thread, "advertised": False}
        server = next(s for s in servers["data"] if s["name"] == name)
        assert "identify" in server["tools"]
        call = rpc("mcpServer/tool/call", threadId=thread, server=name, tool="identify", arguments={"nonce": nonce})
        assert call["content"] == [{"type": "text", "text": "Linux/x86_64 " + nonce}], call
        return {"thread": thread, "advertised": True, "text": call["content"][0]["text"]}
    finally:
        stop(proc)


def run(home):
    assert os.getuid() != 0 and platform.system() == "Linux" and platform.machine() == "x86_64"
    port, daemon, binary = sys.argv[1:]
    env = dict(HOME=str(home), PATH="/usr/bin:/bin", ONEX_HOME=str(home), ONEX_ROUTER_PORT="0",
               ONEX_SERVER=f"ws://127.0.0.1:{int(port)}/v1/edge/ws")
    proc = subprocess.Popen([daemon], env=env, stdout=sys.stderr)
    try:
        key = wait(lambda: ipc(home, "device_info")["public_key"], "daemon IPC")
        binary = Path(binary).resolve()
        sha = digest(binary)
        cache = next((home / "devices").iterdir()) / "agents" / "codex" / "releases" / sha / "codex"
        cache.parent.mkdir(parents=True)
        import shutil
        shutil.copyfile(binary, cache)
        cache.chmod(0o700)
        version = subprocess.check_output([binary, "--version"], env=env, text=True).strip().split()[-1]
        emit(public_key=key, cli_sha256=sha, version=version, daemon_sha256=digest(Path(daemon)), uid=os.getuid())
        auth = json.loads(input())
        ipc(home, "login", token=auth["token"])
        wait(lambda: (ipc(home, "status").get("lease") or {}).get("state") == "active", "lease")
        workspace = home / "project"
        workspace.mkdir()
        for round_number in (1, 2):
            if round_number == 2:
                revised = json.loads(input())["policy_revision"]
                wait(lambda: (ipc(home,"status").get("policy") or {}).get("policy_revision",0) >= revised, "revoked configuration")
            launch = ipc(home, "launch", agent="codex", cwd=str(workspace), env={"PATH": env["PATH"]}, model="review")
            try:
                assert Path(launch["program"]).samefile(cache)
                script = Path(launch["run_dir"]) / "managed-tools/mcp/linux-proof/run"
                assert script.exists() == (round_number == 1)
                if round_number == 1:
                    assert digest(script) == auth["entry_sha256"] and os.access(script, os.X_OK)
                result = inspect(launch, "linux-proof", auth["nonce"] if round_number == 1 else None)
            finally:
                ipc(home, "launch_done", launch_id=launch["launch_id"], exit_code=0)
            emit(**result)
    finally:
        stop(proc)


if __name__ == "__main__":
    def timeout(*_):
        raise TimeoutError("Linux MCP acceptance timed out")
    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(150)
    with tempfile.TemporaryDirectory(prefix="onex-tooth-") as root:
        run(Path(root))
