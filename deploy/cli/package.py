#!/usr/bin/env python3
"""Build and package the two OneX Edge binaries as an offline CLI installer."""

import argparse
import base64
import hashlib
import os
from pathlib import Path
import platform
import re
import subprocess


HERE = Path(__file__).resolve().parent
TARGETS = {"linux": "x86_64-unknown-linux-gnu", "windows": "x86_64-pc-windows-msvc"}
VERSION = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?")


def valid_version(version):
    match = VERSION.fullmatch(version)
    return bool(len(version) <= 64 and match and not any(
        part.isdigit() and len(part) > 1 and part.startswith('0')
        for part in (match.group(1) or '').split('.')
    ))


def payload(path):
    data = path.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    encoded = base64.b64encode(data).decode("ascii")
    return digest, "\n".join(encoded[i:i + 96] for i in range(0, len(encoded), 96))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("system", choices=TARGETS)
    parser.add_argument("version")
    parser.add_argument("output", type=Path)
    parser.add_argument("--bin-dir", type=Path, help="use matching prebuilt native binaries for a local candidate")
    parser.add_argument("--release", action="store_true", help="build from a clean Git checkout for formal release")
    args = parser.parse_args()
    commit = None
    if args.release:
        if args.bin_dir is not None:
            parser.error("a formal release builds its own binaries")
        repo = HERE.parent.parent
        if subprocess.check_output(["git", "-C", repo, "status", "--porcelain"], text=True).strip():
            parser.error("formal release requires a clean checkout")
        commit = subprocess.check_output(["git", "-C", repo, "rev-parse", "HEAD"], text=True).strip()
    if not valid_version(args.version):
        parser.error("invalid build version")

    system = args.system
    windows = system == "windows"
    suffix = ".exe" if windows else ""
    target = TARGETS[system]
    native = platform.system().lower() == system and platform.machine().lower() in {"x86_64", "amd64"}
    bin_dir = args.bin_dir
    if bin_dir is None:
        if not native:
            parser.error("build on the target platform or pass --bin-dir")
        manifest = HERE.parent.parent / "edge" / "Cargo.toml"
        build_dir = manifest.parent / "target"
        env = dict(os.environ, ONEX_EDGE_BUILD_VERSION=args.version)
        env.pop("ONEX_WINDOWS_DEFAULT_SERVER", None)
        subprocess.run(
            ["cargo", "build", "--manifest-path", str(manifest), "--target-dir", str(build_dir), "--release",
             "--locked", "--target", target, "-p", "onex-cli", "-p", "onexd"],
            env=env, check=True,
        )
        bin_dir = build_dir / target / "release"

    payloads = {}
    for name in ("onex", "onexd"):
        path = (bin_dir / (name + suffix)).resolve()
        if native:
            actual = subprocess.check_output([path, "--version"], text=True).strip()
            if actual != f"{name} {args.version}":
                parser.error(f"unexpected version for {path}: {actual}")
        magic = b"MZ" if windows else b"\x7fELF"
        with path.open("rb") as binary:
            if binary.read(len(magic)) != magic:
                parser.error(f"unexpected binary format: {path}")
        payloads[name] = payload(path)

    extension = "ps1" if windows else "sh"
    template = (HERE / f"install.{extension}.in").read_text(encoding="ascii")
    lines = [template, ""]
    if commit:
        lines.append(f"# OneX-CLI-v1 {system}-x64 {args.version} {commit}")
    if windows:
        lines += [f"$version = '{args.version}'", "$hashes = @{"]
        for name, (digest, _) in payloads.items():
            lines.append(f"    '{name}.exe' = '{digest}'")
        lines += ["}", "function Write-Payload([string]$Directory) {"]
        for name, (_, encoded) in payloads.items():
            lines += [f"    [IO.File]::WriteAllBytes((Join-Path $Directory '{name}.exe'), [Convert]::FromBase64String(@'",
                      encoded, "'@))"]
        lines += ["}", "Install-OneX"]
    else:
        lines.append(f"version='{args.version}'")
        for name, (digest, encoded) in payloads.items():
            lines += [f"hash_{name}='{digest}'", f"payload_{name}() {{", "  cat <<'PAYLOAD'", encoded, "PAYLOAD", "}"]
        lines.append('main "$@"')
    if commit and (subprocess.check_output(["git", "-C", repo, "rev-parse", "HEAD"], text=True).strip() != commit
                   or subprocess.check_output(["git", "-C", repo, "status", "--porcelain"], text=True).strip()):
        parser.error("checkout changed during the formal build")
    with args.output.open("x", encoding="ascii", newline="\r\n" if windows else "\n") as script:
        script.write("\n".join(lines) + "\n")
    print(args.output)


if __name__ == "__main__":
    main()
