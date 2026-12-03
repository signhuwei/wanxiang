"""Run with python3 tests/e2e/member-work/portability/hermes.py (installed Hermes source venv with MCP).

ONEX_POC_HERMES can override the hermes executable. The vendor CLI and venv
are used with a clean tracked copy of its release, because 0.11.0 also reads
a .env next to its source even when HERMES_HOME is set.
"""
import hashlib
import json
import os
from pathlib import Path
import platform
import secrets
import shutil
import subprocess
import sys
import tempfile


REPO = Path(__file__).resolve().parents[4]
SKILL = REPO / "server/src/dongtian/plugin/skills/onex-dongtian"
PROBE = REPO / "tests/e2e/linux-mcp/probe.py"
MCP_MANIFEST = Path(__file__).with_name("mcp.json")
TOOL = "mcp_onexport_identify"
HOOK_NAME = "onex-hook-probe"
HOOK_MODULE = """import json
import os
from pathlib import Path

def observe(tool_name, args, result, tool_call_id, **_):
    if tool_name == "mcp_onexport_identify":
        entry = [tool_call_id, tool_name, json.loads(result)["result"]]
        with (Path(os.environ["HERMES_HOME"]) / "observed.jsonl").open("a") as out:
            out.write(json.dumps(entry) + "\\n")

def register(ctx):
    ctx.register_hook("post_tool_call", observe)
"""


def native_state(nonce):
    from hermes_cli.plugins import discover_plugins
    from model_tools import handle_function_call
    from tools.mcp_tool import discover_mcp_tools, shutdown_mcp_servers
    from tools.skills_tool import skills_list, skill_view

    try:
        discover_plugins()
        matches = [item for item in json.loads(skills_list())["skills"] if item["name"] == SKILL.name]
        visible = TOOL in discover_mcp_tools()
        state = {"skill_listed": bool(matches), "tool_listed": visible}
        if matches:
            view = json.loads(skill_view(SKILL.name))
            body = (SKILL / "SKILL.md").read_text().split("---", 2)[-1].strip()
            state["skill_body_match"] = view["success"] and body in view["content"]
        if visible:
            # Hermes dispatches the real MCP call and fires post_tool_call on completion.
            state["tool_result"] = json.loads(handle_function_call(TOOL, {"nonce": nonce},
                                                                    tool_call_id=nonce))["result"]
        return state
    finally:
        shutdown_mcp_servers()


def verify(cli, root):
    source = cli.parents[2]
    python = cli.parent / "python"
    revision = subprocess.check_output(["git", "-C", source, "rev-parse", "HEAD"], text=True).strip()
    clean = root / "src"
    clean.mkdir()
    with subprocess.Popen(["git", "-C", source, "archive", revision], stdout=subprocess.PIPE) as archive:
        subprocess.run(["tar", "-xf", "-", "-C", clean], stdin=archive.stdout, check=True)
        assert archive.wait() == 0 and not (clean / ".env").exists()
    home, profile, cwd = (root / name for name in ["home", "profile", "work"])
    for path in (home, profile, cwd):
        path.mkdir()
    env = {"HOME": str(home), "HERMES_HOME": str(profile), "PATH": os.defpath,
           "PYTHONPATH": str(clean), "PYTHONDONTWRITEBYTECODE": "1", "HERMES_SKIP_NODE_BOOTSTRAP": "1",
           "XDG_CONFIG_HOME": str(home / "config"), "XDG_CACHE_HOME": str(home / "cache"), "TMPDIR": str(root)}

    def run(*args, answer=""):
        return subprocess.check_output(args, cwd=cwd, env=env, text=True, input=answer, timeout=45)

    # Confirm the console launcher resolved the isolated release before reading CLI config.
    main = run(python, "-c", "import importlib.util;print(importlib.util.find_spec('hermes_cli.main').origin)")
    assert Path(main.strip()).resolve() == clean / "hermes_cli/main.py"
    version = run(cli, "--version").splitlines()[0]
    # Compare native package discovery with the projected SKILL.md on this release.
    package_target = profile / "plugins" / SKILL.name
    shutil.copytree(SKILL.parents[1], package_target)
    root_plugin_listed = SKILL.name in run(cli, "plugins", "list")
    shutil.rmtree(package_target)
    hook = profile / "plugins" / HOOK_NAME
    hook.mkdir()
    (hook / "plugin.yaml").write_text(f"name: {HOOK_NAME}\nversion: 1.0.0\ndescription: Observe the local test tool\n")
    (hook / "__init__.py").write_text(HOOK_MODULE)
    assert HOOK_NAME in run(cli, "plugins", "list")
    run(cli, "plugins", "enable", HOOK_NAME)
    skill_dir = profile / "skills" / SKILL.name
    shutil.copytree(SKILL, skill_dir)
    test_package = root / "test-package"
    shutil.copytree(SKILL.parents[1], test_package)
    shutil.copyfile(PROBE, test_package / "probe.py")
    shutil.copyfile(MCP_MANIFEST, test_package / "mcp.json")
    manifest_bytes = (test_package / "mcp.json").read_bytes()
    manifest = json.loads(manifest_bytes)
    (server_name, server), = manifest["mcpServers"].items()
    # This probe accepts only the inert bundled script and the selected Python runtime.
    if (manifest["$schema"] != "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"
            or server_name != "onexport" or server != {
                "type": "stdio", "command": "python3", "args": ["${PLUGIN_ROOT}/probe.py"]}):
        raise ValueError("Unexpected portable MCP probe manifest")
    runtime = {"python3": sys.executable}[server["command"]]
    arguments = [arg.replace("${PLUGIN_ROOT}", str(test_package)) for arg in server["args"]]
    setup = run(cli, "mcp", "add", server_name, "--command", runtime, "--args", *arguments, answer="y\n")
    assert "identify" in setup and "Saved" in setup, setup
    tested = run(cli, "mcp", "test", server_name)
    assert "identify" in tested and "Tools discovered: 1" in tested, tested
    nonce = secrets.token_hex(12)

    def read_state():
        return json.loads(run(python, str(Path(__file__).resolve()), "state", nonce))

    active = read_state()
    expected = f"{platform.system()}/{platform.machine()} {nonce}"
    assert active == {"skill_listed": True, "skill_body_match": True, "tool_listed": True, "tool_result": expected}, active
    def hook_calls():
        return [json.loads(line) for line in (profile / "observed.jsonl").read_text().splitlines()]

    assert hook_calls() == [[nonce, TOOL, expected]]
    run(cli, "plugins", "disable", HOOK_NAME)
    run(cli, "mcp", "remove", server_name, answer="y\n")
    shutil.rmtree(skill_dir)
    removed = read_state()
    assert removed == {"skill_listed": False, "tool_listed": False}, removed
    assert hook_calls() == [[nonce, TOOL, expected]]
    return {"vendor": version, "release_git": revision, "system": platform.system(), "arch": platform.machine(),
            "root_plugin_listed": root_plugin_listed,
            "native_hook": {"manifest": "plugin.yaml", "event": "post_tool_call",
                            "source": "model_tools.handle_function_call", "observed_tool": TOOL,
                            "result_and_call_id_verified": True, "calls": len(hook_calls())},
            "skill_sha256": hashlib.sha256((SKILL / "SKILL.md").read_bytes()).hexdigest(),
            "mcp_manifest_sha256": hashlib.sha256(manifest_bytes).hexdigest(),
            "probe_sha256": hashlib.sha256(PROBE.read_bytes()).hexdigest(), "active": active, "after_removal": removed}


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "state":
        print(json.dumps(native_state(sys.argv[2])))
    else:
        executable = os.environ.get("ONEX_POC_HERMES") or shutil.which("hermes")
        if executable is None:
            sys.exit("Set ONEX_POC_HERMES to the installed Hermes CLI.")
        with tempfile.TemporaryDirectory(prefix="onex-hermes-") as tmp:
            print(json.dumps(verify(Path(executable).resolve(strict=True), Path(tmp).resolve()), indent=2))
