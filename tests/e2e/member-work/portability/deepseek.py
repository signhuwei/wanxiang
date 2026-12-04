"""Run the fixed vendor GUI with isolated copies of the portable skill and stdio MCP probe."""
import hashlib
import json
import os
from pathlib import Path
import platform
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time


HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
QUALIFIED = next(row for row in json.loads((REPO / 'server/src/desktop-qualifications.json').read_text())
                 if row['os'] == 'darwin' and row['agent'] == 'deepseek-desktop' and row['qualified'])
SKILL = REPO / 'server/src/dongtian/plugin/skills/onex-dongtian'
BODY_DIGEST = hashlib.sha256((SKILL / 'SKILL.md').read_text().split('\n---\n', 1)[1].strip().encode()).hexdigest()


def digest(path):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()


def stop_gui(child, app):
    # Electron may relaunch the window or run a helper outside the first process group.
    # This app path is mounted in a unique tempdir for this test.
    def owned():
        rows = subprocess.check_output(['/bin/ps', '-axo', 'pid=,ppid=,comm='], text=True)
        processes = {}
        for row in rows.splitlines():
            pid, ppid, executable = row.strip().split(None, 2)
            if executable.startswith(str(app) + '/Contents/'):
                processes[int(pid)] = int(ppid)
        return processes

    sent = set()
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        processes = owned()
        if not processes:
            break
        for pid, parent in processes.items():
            if parent not in processes and pid not in sent:
                try:
                    os.kill(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                sent.add(pid)
        time.sleep(.25)
    for pid in owned():
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if child is not None:
        child.wait(timeout=10)
    for _ in range(20):
        if not owned():
            return
        time.sleep(.15)
    raise RuntimeError('The test GUI is still running')


def native_run(app, root, enabled):
    home, tmp, electron, agents = [root / name for name in ('home', 'tmp', 'electron', 'agents')]
    workspace = root / 'workspace'
    profile = root / 'dsh/profiles/desktop'
    for directory in (home, tmp, electron, agents, workspace, profile):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    skill = agents / 'skills/onex-dongtian'
    receipt = root / ('included.json' if enabled else 'removed.json')
    nonce = secrets.token_hex(10)
    patch = [{'id': name, 'disabled': True} for name in
             ('llm-deepseek', 'llm-deepseek-account', 'plugin-manager', 'tool-plugin-manager')]
    if enabled:
        shutil.copytree(SKILL, skill)
        probe = agents / 'probe.py'
        shutil.copyfile(HERE.parents[1] / 'linux-mcp/probe.py', probe)
        servers = json.loads((HERE / 'mcp.json').read_text())['mcpServers']
        for name, server in servers.items():
            if server['type'] != 'stdio' or server['command'] != 'python3':
                raise ValueError('Expected the portable Python stdio fixture')
            patch.append({'insert': [{'id': 'onex-qa-mcp', 'name': '@deepseek-ai/dsh-mcp-client', 'config': {
                'serverName': name, 'transport': server['type'], 'command': sys.executable,
                'cwd': str(agents), 'args': [arg.replace('${PLUGIN_ROOT}', str(agents)) for arg in server['args']],
            }}]})
    else:
        shutil.rmtree(skill)
        (agents / 'probe.py').unlink()
    patch.append({'insert': [{'id': 'onex-qa-observer', 'name': (HERE / 'deepseek-host.mjs').as_uri(),
                             'config': {'workspace': str(workspace), 'receipt': str(receipt),
                                        'nonce': nonce, 'bodyDigest': BODY_DIGEST, 'enabled': enabled}}]})
    (profile / 'cordis.yml').write_text('[]')
    (profile / 'cordis.patch.yml').write_text(json.dumps(patch))
    (profile / 'package.json').write_text(json.dumps({'name': 'onex-qa', 'version': '1.0.0', 'private': True,
        'dsh': {'profile': {'bundles': ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']}}}))
    env = {'HOME': str(home), 'CFFIXED_USER_HOME': str(home), 'TMPDIR': str(tmp), 'PATH': '/usr/bin:/bin',
           'DSH_HOME': str(root / 'dsh'), 'DSH_AGENTS_HOME': str(agents), 'DSH_DESKTOP_USER_DATA_DIR': str(electron)}
    with (root / 'vendor.log').open('ab') as log:
        child = subprocess.Popen([str(app / QUALIFIED['executable']), '--user-data-dir=' + str(electron)],
                                 cwd=workspace, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                 start_new_session=True)
        try:
            deadline = time.monotonic() + 45
            while time.monotonic() < deadline and child.poll() is None:
                if receipt.exists():
                    record = json.loads(receipt.read_text())
                    expected = {'listed': enabled, 'read': enabled, 'tool': 'mcp__onexport__identify' if enabled else None,
                                'matched': enabled}
                    if record != expected:
                        raise AssertionError(record)
                    return record
                time.sleep(.15)
            raise RuntimeError('The native GUI did not return a receipt')
        finally:
            stop_gui(child, app)


def main():
    if platform.system() != 'Darwin' or platform.machine() != 'arm64':
        raise RuntimeError('This receipt requires the qualified macOS ARM64 vendor GUI')
    image = Path(os.environ['ONEX_DEEPSEEK_QA_DMG']).resolve(strict=True)
    if image.stat().st_size != QUALIFIED['size'] or digest(image) != QUALIFIED['sha256']:
        raise RuntimeError('The installer does not match the pinned release')
    with tempfile.TemporaryDirectory(prefix='onex-deepseek-gui-') as temp:
        root = Path(temp).resolve()
        mount = root / 'image'
        mount.mkdir()
        subprocess.run(['hdiutil', 'attach', '-nobrowse', '-readonly', '-mountpoint', str(mount), str(image)],
                       check=True, stdout=subprocess.DEVNULL)
        try:
            app = mount / QUALIFIED['name']
            subprocess.run(['codesign', '--verify', '--deep', '--strict', str(app)], check=True)
            signature = subprocess.run(['codesign', '-dv', '--verbose=4', str(app)],
                                       capture_output=True, text=True, check=True).stderr.splitlines()
            if 'CDHash=' + QUALIFIED['cdhash'] not in signature or 'TeamIdentifier=' + QUALIFIED['team'] not in signature:
                raise RuntimeError('The vendor signature does not match the pinned release')
            result = {'host': QUALIFIED['agent'], 'version': QUALIFIED['version'], 'image_sha256': QUALIFIED['sha256'],
                      'skill_body_sha256': BODY_DIGEST, 'probe_sha256': digest(HERE.parents[1] / 'linux-mcp/probe.py'),
                      'included': native_run(app, root, True), 'removed': native_run(app, root, False)}
            print(json.dumps(result, indent=2))
        finally:
            subprocess.run(['hdiutil', 'detach', str(mount)], check=True, stdout=subprocess.DEVNULL)


if __name__ == '__main__':
    main()
