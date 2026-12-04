#!/usr/bin/env bash
# Exercise a packaged candidate without connecting to a OneX server.
set -euo pipefail
[[ $# == 2 ]] || { echo 'usage: bash smoke-linux.sh INSTALLER VERSION' >&2; exit 2; }
root=$(mktemp -d /tmp/onex-cli-smoke.XXXXXXXX)
install="$root/install path"
export ONEX_HOME="$root/state"
unset ONEX_SERVER ONEX_ROUTER_PORT
bash "$1" --install-dir "$install"
bash "$1" --install-dir "$install"
bin="$install/versions/$2"
[[ $("$bin/onex" --version) == "onex $2" ]]
"$bin/onexd" > "$root/daemon.log" 2>&1 &
pid=$!
trap 'if kill -0 "$pid" 2>/dev/null; then kill "$pid"; fi' EXIT
for i in {1..30}; do
  [[ ! -S $ONEX_HOME/onexd.sock || ! -f $ONEX_HOME/router.addr ]] || break
  sleep 0.2
done
"$bin/onex" status
[[ $("$bin/onex" cave status) == '请先用 onex login 登录本机设备。' ]]
"$bin/onex" shutdown
wait "$pid"
