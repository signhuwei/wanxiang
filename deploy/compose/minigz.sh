#!/bin/bash
set -euo pipefail

service_user=jessica-onec
service_home=/Users/jessica-onec
data_mount=/Volumes/onex_data01
colima="$service_home/.local/bin/colima"
docker="$service_home/.local/bin/docker"

unset DOCKER_HOST DOCKER_CONTEXT
export PATH="$service_home/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export COLIMA_HOME="$service_home/.colima"
export LIMA_HOME="$data_mount/colima/lima"
export DOCKER_CONFIG="$service_home/.docker"

fail() {
  printf 'minigz: %s\n' "$1" >&2
  exit 1
}

usage() {
  fail 'Usage: minigz.sh [--profile onex|onec] {preflight|status|start [--disk GiB]|stop|serve|docker ARGS...|ssh ARGS...|bootstrap BUNDLE_DIR PUBLIC_KEY (onex only)}'
}

profile=onex
if [[ ${1:-} == --profile ]]; then
  [[ $# -ge 3 ]] || usage
  case $2 in
    onex|onec) profile=$2 ;;
    *) usage ;;
  esac
  shift 2
fi
docker_context="colima-$profile"

preflight() {
  [[ $(/usr/bin/id -un) == "$service_user" && ${HOME:-} == "$service_home" ]] ||
    fail "Run as $service_user with its home directory."
  local disk_info mount_point
  disk_info=$(/usr/sbin/diskutil info -plist "$data_mount") ||
    fail "Waiting for the data disk at $data_mount."
  mount_point=$(printf '%s\n' "$disk_info" | /usr/bin/plutil -extract MountPoint raw -) ||
    fail "Cannot read the data disk mount point."
  [[ $mount_point == "$data_mount" ]] ||
    fail "$data_mount is not mounted at the configured path."
  [[ $(cd -P -- "$LIMA_HOME" && pwd -P) == "$LIMA_HOME" &&
    -s "$LIMA_HOME/$docker_context/lima.yaml" ]] ||
    fail "Existing Lima instance is missing from $LIMA_HOME."
  local data_disk="$LIMA_HOME/_disks/$docker_context/datadisk"
  [[ -f $data_disk && ! -L $data_disk && -s $data_disk &&
    $(cd -P -- "$(dirname -- "$data_disk")" && pwd -P) == "$(dirname -- "$data_disk")" ]] ||
    fail "Existing Colima data disk is missing from $LIMA_HOME."
  [[ -s "$COLIMA_HOME/$profile/colima.yaml" && -x $colima && -x $docker ]] ||
    fail "Existing Colima profile or installed runtime tools are missing."
}

check_docker_context() {
  local endpoint
  endpoint=$("$docker" context inspect "$docker_context" --format '{{.Endpoints.docker.Host}}') ||
    fail "Docker context $docker_context is unavailable."
  [[ $endpoint == "unix://$COLIMA_HOME/$profile/docker.sock" ]] ||
    fail "Docker context $docker_context does not point to the $profile Colima socket."
}

[[ $# -gt 0 ]] || usage
action=$1
shift
preflight
case $action in
  preflight)
    [[ $# -eq 0 ]] || usage
    printf 'Preflight OK: %s, %s, %s\n' "$service_user" "$LIMA_HOME" "$docker_context"
    ;;
  status)
    [[ $# -eq 0 ]] || usage
    "$colima" status --profile "$profile"
    check_docker_context
    exec "$docker" --context "$docker_context" ps -a
    ;;
  start)
    if [[ $# -ne 0 ]]; then
      [[ $# -eq 2 && $1 == --disk && $2 =~ ^[1-9][0-9]*$ ]] || usage
    fi
    exec "$colima" start --profile "$profile" --activate=false "$@"
    ;;
  stop)
    [[ $# -eq 0 ]] || usage
    exec "$colima" stop --profile "$profile"
    ;;
  serve)
    [[ $# -eq 0 ]] || usage
    if "$colima" status --profile "$profile" >/dev/null 2>&1; then
      exit 0
    fi
    exec "$colima" start --profile "$profile" --activate=false --foreground
    ;;
  docker)
    [[ $# -gt 0 ]] || usage
    check_docker_context
    exec "$docker" --context "$docker_context" "$@"
    ;;
  ssh)
    exec "$colima" ssh --profile "$profile" -- "$@"
    ;;
  bootstrap)
    [[ $# -eq 2 ]] || usage
    [[ $profile == onex ]] || fail 'Bootstrap is only available for the OneX profile.'
    check_docker_context
    unset COMPOSE_PROJECT_NAME
    export ONEX_PROJECT_NAME=onex
    exec /bin/bash "$1/bootstrap.sh" --docker-context "$docker_context" "$2"
    ;;
  *) usage ;;
esac
