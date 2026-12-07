#!/usr/bin/env python3
"""Remote-side helper for the L3 three-machine fixture.

Runs on the machine that hosts one physical Edge. The fixture copies this file
over and invokes it; it never runs on the Server host.

  edge.py device_info <home>
  edge.py status <home>
  edge.py login <home> <device_token>
  edge.py logout <home>
  edge.py seed_agent <home> <agent>
  edge.py spawn <home> <cwd> <daemon> <server_url> <log>
  edge.py probe <url>
  edge.py run <home> <workdir> <model> <runs> <prompt>

`login` exits 3 when the daemon already holds a different account: the caller
must `logout` (the daemon shuts itself down) and start a fresh process.

`seed_agent` copies an already-verified Agent installation from a previous
device directory into the current one. A restarted daemon mints a new key and
therefore a new device directory; without this the Edge would re-download the
~300 MB release, which the fixture's release URL does not serve.
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import time

# See module docstring: match the umask of a default macOS login shell.
os.umask(0o022)


def ipc(home, request, timeout=180):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    sock.connect(os.path.join(home, "onexd.sock"))
    sock.sendall((json.dumps(request) + "\n").encode())
    buf = b""
    while b"\n" not in buf:
        chunk = sock.recv(65536)
        if not chunk:
            break
        buf += chunk
    sock.close()
    return json.loads(buf.strip())


def login(home, token):
    reply = ipc(home, {"cmd": "login", "token": token})
    if not reply.get("ok"):
        error = reply.get("error") or {}
        if error.get("code") == "conflict":
            print(json.dumps({"state": "conflict", "error": error.get("message")}))
            sys.exit(3)
        print(json.dumps(reply), file=sys.stderr)
        sys.exit(1)
    for _ in range(90):
        state = (ipc(home, {"cmd": "status"}).get("lease") or {}).get("state", "none")
        if state == "active":
            print(json.dumps({"state": state}))
            return
        time.sleep(1)
    print(json.dumps({"state": "timeout"}), file=sys.stderr)
    sys.exit(1)


def seed_agent(home, agent):
    """Copy the verified `<agent>/installed` payload into the current device dir.

    Only the newest device directory is the process's own: a restarted daemon
    mints a new key and a new directory, and copying the ~300 MB payload into
    every historical directory would be wasteful.
    """
    devices = os.path.join(home, "devices")
    dirs = [os.path.join(devices, name) for name in os.listdir(devices)] if os.path.isdir(devices) else []
    if not dirs:
        print(json.dumps({"seeded": 0, "reason": "no device directory"}), file=sys.stderr)
        sys.exit(4)
    current = max(dirs, key=os.path.getmtime)
    donors = [os.path.join(d, "agents", agent, "installed") for d in dirs
              if d != current and os.path.isfile(os.path.join(d, "agents", agent, "installed", ".onex-release.sha256"))]
    target = os.path.join(current, "agents", agent, "installed")
    if os.path.isfile(os.path.join(target, ".onex-release.sha256")):
        print(json.dumps({"seeded": 0, "current": current}))
        return
    if not donors:
        print(json.dumps({"seeded": 0, "reason": "no verified installation to copy"}), file=sys.stderr)
        sys.exit(4)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    if os.path.exists(target):
        shutil.rmtree(target)
    shutil.copytree(donors[0], target, symlinks=True)
    print(json.dumps({"seeded": 1, "current": current, "donor": donors[0]}))


def probe(url):
    import urllib.error
    import urllib.request
    # macOS system proxy settings are honoured by urllib, so a literal
    # 127.0.0.1 probe can be routed through the user's proxy and come back 502.
    # The probe is about the SSH tunnel, so always go direct.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url, timeout=5) as response:
            print(json.dumps({"status": response.status}))
    except urllib.error.HTTPError as error:
        print(json.dumps({"status": error.code}))
    except Exception as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        sys.exit(1)


def tcp(host, port):
    try:
        with socket.create_connection((host, int(port)), timeout=5):
            print(json.dumps({"ok": True}))
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}))
        sys.exit(1)


def spawn(home, cwd, daemon, server, log):
    """Start the daemon detached from the SSH session.

    A backgrounded shell job keeps the remote `bash -c` alive and the SSH
    channel never closes, so the start command hangs even though the daemon
    runs. Popen with start_new_session and fully detached stdio closes the
    channel as soon as Python exits.
    """
    env = dict(os.environ)
    env.update(ONEX_HOME=home, ONEX_ROUTER_PORT="0", ONEX_SERVER=server)
    with open(log, "ab") as out:
        child = subprocess.Popen(
            [daemon], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
            stdout=out, stderr=out, start_new_session=True, close_fds=True)
    print(json.dumps({"pid": child.pid}))


def main():
    command, home = sys.argv[1], sys.argv[2]
    if command == "device_info":
        print(json.dumps(ipc(home, {"cmd": "device_info"})))
    elif command == "status":
        print(json.dumps(ipc(home, {"cmd": "status"})))
    elif command == "login":
        login(home, sys.argv[3])
    elif command == "logout":
        print(json.dumps(ipc(home, {"cmd": "logout"})))
    elif command == "seed_agent":
        seed_agent(home, sys.argv[3])
    elif command == "spawn":
        spawn(home, sys.argv[3], sys.argv[4], sys.argv[5], sys.argv[6])
    elif command == "probe":
        probe(sys.argv[2])
    elif command == "tcp":
        tcp(home, sys.argv[3])
    elif command == "run":
        workdir, model, runs, prompt = sys.argv[3], sys.argv[4], int(sys.argv[5]), sys.argv[6]
        os.makedirs(workdir, exist_ok=True)
        subprocess.run(["git", "init", "-q"], cwd=workdir, check=False)
        for _ in range(runs):
            launch = ipc(home, {"cmd": "launch", "agent": "codex", "cwd": workdir, "model": model,
                                "env": {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "TERM": "xterm-256color"}})
            if not launch.get("ok"):
                print(json.dumps(launch), file=sys.stderr)
                sys.exit(1)
            # codex `exec` first drains stdin ("Reading additional input from
            # stdin..."), so an inherited SSH pipe that never closes blocks the
            # turn before the request is even sent. Match the in-process fixture
            # (`tests/e2e/workspace-return.ts:56`) and hand it /dev/null.
            done = subprocess.run([launch["program"], *launch["args"], "exec", "--json", prompt],
                                  env=launch["env"], cwd=launch["cwd"], stdin=subprocess.DEVNULL,
                                  capture_output=True, text=True, timeout=300)
            ipc(home, {"cmd": "launch_done", "launch_id": launch["launch_id"], "exit_code": done.returncode})
            print(done.stdout[-1000:], flush=True)
            if done.returncode != 0:
                print(done.stderr[-1000:], file=sys.stderr)
                sys.exit(1)
    else:
        print("unknown command: " + command, file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
