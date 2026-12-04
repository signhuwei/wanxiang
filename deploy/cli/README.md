# OneX Edge CLI installers

These are offline scripts for Ubuntu 22.04 x86_64 (Bash, GNU coreutils, OpenSSL 3) and Windows x64 (PowerShell 5.1 or later). Each script contains `onex` and `onexd` only. No desktop shell, system service, administrator access, or runtime dependency download is required on a supported host.

```bash
bash ./OneX-CLI-linux-x64.sh
```

```powershell
.\OneX-CLI-windows-x64.ps1
```

Installed binaries live under `~/.onex-cli/versions/<version>`. The destination can be overridden with `--install-dir DIRECTORY` (Bash) or `-InstallDir DIRECTORY` (PowerShell). Existing copies of the same version are checked, not overwritten. Check the SHA-256 of the script against a trusted release record before running it.

Start `onexd` in one terminal and run `onex status` in another. Set the same absolute `ONEX_HOME` in both terminals to keep data and IPC separate from Desktop or another daemon. Set `ONEX_SERVER` to the server's `wss://…/v1/edge/ws` endpoint before starting `onexd`, then log in with `onex login --server https://… --tenant TENANT --username USER`. Stop the local daemon with `onex shutdown`. On Linux, credentials are memory-only and login is needed again after a daemon restart.

Run `onex cave status` to see which Dongtian actions each assigned agent supports on this device. A configured skill is installed during managed launch. Delegated execution also requires authorization for that task. For the same fields in JSON, use `onex status`.

Use `onex status` to check for an assigned Agent update and `onex update <agent>` to install it. Finish running Agent tasks before updating. The daemon verifies the new package and replaces the managed executable in its installation directory. The same account and workspace continue using their existing Agent profile and history.

## Build

Run on the target x64 platform with Python 3.8+, Rust/Cargo and the native linker. From the repository root:

```text
python3 deploy/cli/package.py linux 0.1.0-cli.1 OneX-CLI-linux-x64.sh
python deploy/cli/package.py windows 0.1.0-cli.1 OneX-CLI-windows-x64.ps1
```

Alternatively pass `--bin-dir DIRECTORY` to package an already-built native pair with matching `ONEX_EDGE_BUILD_VERSION`. Windows builds should leave `ONEX_WINDOWS_DEFAULT_SERVER` unset. Formal Linux builds use `--release` with the batch version in a clean checkout. The Windows Desktop build invokes the CLI packager in `-Release` mode. The [Edge release command](../README.md#平台维护与发布) publishes the full batch and makes CLI scripts available at `/cli-download`.
