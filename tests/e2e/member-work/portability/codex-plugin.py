"""Run from the repo with ONEX_POC_CODEX=/path/to/native/codex python3 tests/e2e/member-work/portability/codex-plugin.py.

The plugin is copied from the checkout. The catalog, home, installed
cache, and app-server processes belong to this run. No model account is needed.
"""
import hashlib
import json
import os
import platform
from pathlib import Path
from queue import Queue
import shutil
import subprocess
import tempfile
from threading import Thread


PACKAGE = Path(__file__).resolve().parents[4] / "server/src/dongtian/plugin"
MARKET = "onex-probe"
MANIFEST = json.loads((PACKAGE / "plugin.json").read_text())
NAME = MANIFEST["name"]
PLUGIN_ID = f"{NAME}@{MARKET}"


def listed_skills(cli, env, cwd):
    proc = subprocess.Popen([cli, "app-server", "--stdio"], cwd=cwd, env=env, text=True,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    messages = Queue()

    def receive():
        for line in proc.stdout:
            messages.put(json.loads(line))
        messages.put(None)

    reader = Thread(target=receive, daemon=True)
    reader.start()

    def send(message):
        proc.stdin.write(json.dumps(message) + "\n")
        proc.stdin.flush()

    def call(request_id, method, params):
        send({"id": request_id, "method": method, "params": params})
        while True:
            message = messages.get(timeout=15)
            if message is None:
                raise RuntimeError(f"Codex exited before answering {method}")
            if message.get("id") == request_id:
                if "error" in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message["result"]

    try:
        call(1, "initialize", {"clientInfo": {"name": "onex-portability", "version": "1.0"},
                               "capabilities": {"experimentalApi": True}})
        send({"method": "initialized", "params": {}})
        result = call(2, "skills/list", {"cwds": [str(cwd)], "forceReload": True})
        return [skill for entry in result["data"] for skill in entry["skills"]
                if skill.get("pluginId") == PLUGIN_ID]
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdin.close()
        reader.join(timeout=3)
        proc.stdout.close()


def verify(cli, root):
    market = root / "market"
    catalog = market / ".agents/plugins/marketplace.json"
    catalog.parent.mkdir(parents=True)
    shutil.copytree(PACKAGE, market / "plugins" / NAME)
    catalog.write_text(json.dumps({"name": MARKET, "plugins": [{
        "name": NAME, "source": {"source": "local", "path": f"./plugins/{NAME}"},
        "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"}, "category": "Productivity",
    }]}))
    for name in ("user", "state", "scratch"):
        (root / name).mkdir()
    env = {"HOME": str(root / "user"), "CODEX_HOME": str(root / "state"),
           "TMPDIR": str(root / "scratch"), "PATH": os.defpath}

    def run(*args):
        return subprocess.check_output([cli, *args], cwd=root, env=env, text=True, timeout=20)

    def plugin(*args):
        return json.loads(run("plugin", *args, "--json"))

    version = run("--version").strip()
    plugin("marketplace", "add", str(market))
    before = plugin("list", "--marketplace", MARKET, "--available")
    assert [(p["pluginId"], p["version"]) for p in before["available"]] == [(PLUGIN_ID, MANIFEST["version"])]
    installed = Path(plugin("add", PLUGIN_ID)["installedPath"])
    entry, = plugin("list", "--marketplace", MARKET)["installed"]
    assert entry["pluginId"] == PLUGIN_ID and entry["installed"] and entry["enabled"]
    skill, = listed_skills(cli, env, market)
    cache_skill = Path(skill["path"])
    relative = cache_skill.relative_to(installed)
    assert skill["enabled"] and skill["name"] == f"{NAME}:{NAME}"
    assert relative == Path("skills", NAME, "SKILL.md")
    installed_bytes = cache_skill.read_bytes()
    assert installed_bytes == (PACKAGE / relative).read_bytes()
    plugin("remove", PLUGIN_ID)
    assert not plugin("list", "--marketplace", MARKET)["installed"]
    assert not listed_skills(cli, env, market)
    return {"client": version, "system": platform.system(), "arch": platform.machine(),
            "package_version": MANIFEST["version"], "listed_skill": skill["name"],
            "installed_skill_sha256": hashlib.sha256(installed_bytes).hexdigest(),
            "listed_after_removal": False}


if __name__ == "__main__":
    executable = Path(os.environ["ONEX_POC_CODEX"]).resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="onex-portable-codex-") as tmp:
        print(json.dumps(verify(str(executable), Path(tmp).resolve()), ensure_ascii=False, indent=2))
