#!/usr/bin/env python3
"""Build one native worker's share of the same-source OneX Edge release batch."""
import argparse
from pathlib import Path
import platform
import re
import subprocess
import sys

sys.dont_write_bytecode = True
from package import valid_version

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('commit', help='full Git SHA shared by all native workers')
    parser.add_argument('version', help='exact Desktop and CLI release version')
    parser.add_argument('--output', type=Path, help='existing directory for Linux output')
    parser.add_argument('--server-origin', help='required on Windows')
    args = parser.parse_args()
    head = subprocess.check_output(['git', '-C', REPO, 'rev-parse', 'HEAD'], text=True).strip()
    if not re.fullmatch('[a-f0-9]{40}', args.commit) or args.commit != head:
        parser.error('checkout must match the requested full commit')
    if subprocess.check_output(['git', '-C', REPO, 'status', '--porcelain'], text=True).strip():
        parser.error('use a clean build checkout')
    if not valid_version(args.version):
        parser.error('invalid release version')
    if platform.system() == 'Linux':
        if args.output is None or not args.output.is_dir():
            parser.error('pass an existing --output directory on Linux')
        output = args.output.resolve() / f'OneX-CLI-{args.version}-linux-x64.sh'
        subprocess.run([sys.executable, HERE / 'package.py', 'linux', args.version, output, '--release'], check=True, cwd=REPO)
    elif platform.system() == 'Windows':
        if not args.server_origin:
            parser.error('pass --server-origin on Windows')
        subprocess.run(['powershell.exe', '-NoProfile', '-File', HERE.parent / 'windows' / 'build.ps1',
                        '-Version', args.version, '-ServerOrigin', args.server_origin, '-Release'], check=True, cwd=REPO)
    else:
        parser.error('use the macOS Desktop build procedure on macOS')


if __name__ == '__main__':
    main()
