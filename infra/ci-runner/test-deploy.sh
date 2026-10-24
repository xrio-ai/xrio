#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs deploy.sh against stand-ins for ssh, rsync, gh and docker, which record
# what they are asked to do and keep the server's state in files. This tests
# the deployment's steps and names, not Docker or GitHub themselves.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/server" "$work/state"
log=$work/calls.log
export XRIO_FIXTURE_LOG=$log XRIO_FIXTURE_SERVER=$work/server XRIO_FIXTURE_STATE=$work/state

# ssh HOST COMMAND...: the command runs at once, with the server's home.
cat >"$work/bin/ssh" <<'SH'
#!/usr/bin/env bash
shift
cd "$XRIO_FIXTURE_SERVER" && HOME=$XRIO_FIXTURE_SERVER "$@"
SH
# rsync OPTIONS... SOURCE HOST:DIRECTORY: a copy into the server's home.
cat >"$work/bin/rsync" <<'SH'
#!/usr/bin/env bash
source=${*: -2:1}
destination=${*: -1}
target=$XRIO_FIXTURE_SERVER/${destination#*:}
mkdir -p "$target" && cp -R "$source". "$target"
SH
# gh api: runners as files, one per registration, holding its id; a
# registration token; and deletion.
cat >"$work/bin/gh" <<'SH'
#!/usr/bin/env bash
echo "gh $*" >>"$XRIO_FIXTURE_LOG"
case "$*" in
  *registration-token*) echo fixture-token ;;
  "api --method DELETE repos/xrio-dev/xrio/actions/runners/"*)
    path=${!#}
    grep -l -x "${path##*/}" "$XRIO_FIXTURE_STATE"/github-* | xargs rm -f ;;
  *'.busy'*) echo false ;;
  *'.id'*)
    name=$(sed -E 's/.*\.name == "([^"]+)".*/\1/' <<<"$*")
    [[ ! -f $XRIO_FIXTURE_STATE/github-$name ]] || cat "$XRIO_FIXTURE_STATE/github-$name" ;;
esac
SH
# docker: containers and volumes as files; a registration writes its runner's
# name into its volume and onto GitHub.
cat >"$work/bin/docker" <<'SH'
#!/usr/bin/env bash
echo "docker $*" >>"$XRIO_FIXTURE_LOG"
state=$XRIO_FIXTURE_STATE
volume_of() { sed -E 's/.*--volume ([^:]+):\/state.*/\1/' <<<"$*"; }
# A Docker that cannot be reached when the old runner is retired fails to
# list its container and volume.
[[ ! -f $state/fail-docker || ("$1 $2" != "ps --all" && "$1 $2" != "volume ls") ]] || exit 1
case "$1 $2" in
  "build "*) ;;
  "version "*) echo 29.1.3 ;;
  "ps --all")
    name=$(sed -E 's/.*name=\^([^$]+)\$.*/\1/' <<<"$*")
    [[ ! -f $state/container-$name ]] || echo "id-$name" ;;
  "ps "*) ;;
  "volume ls")
    name=$(sed -E 's/.*name=\^([^$]+)\$.*/\1/' <<<"$*")
    [[ ! -f $state/volume-$name ]] || echo "$name" ;;
  "volume rm") [[ ! -f $state/fail-removal ]] && rm "$state/volume-$3" ;;
  "rm --force") [[ ! -f $state/fail-removal ]] && rm -f "$state/container-$3" ;;
  "run --rm")
    volume=$(volume_of "$*")
    if [[ $* == *"--entrypoint test"* ]]; then
      [[ -f $state/volume-$volume ]] && grep -q . "$state/volume-$volume"
    else
      name=$(sed -E 's/.*RUNNER_NAME=([^ ]+).*/\1/' <<<"$*")
      echo "$name" >"$state/volume-$volume"
      echo $((RANDOM + 100)) >"$state/github-$name"
    fi ;;
  "run --detach")
    container=$(sed -E 's/.*--name ([^ ]+).*/\1/' <<<"$*")
    volume=$(volume_of "$*")
    echo "$volume" >"$state/container-$container"
    [[ -f $state/volume-$volume ]] || : >"$state/volume-$volume" ;;
  *) echo "unexpected docker $*" >&2; exit 1 ;;
esac
SH
chmod +x "$work/bin/"*
deploy() { (cd "$repo" && PATH="$work/bin:$PATH" bash infra/ci-runner/deploy.sh fixture-host >"$work/deploy.log" 2>&1); }
fail() { echo "$1" >&2; cat "$work/deploy.log" >&2; exit 1; }

# The single runner of an earlier deployment, registered as the host.
echo fixture-host >"$work/state/volume-xrio-ci-runner-state"
echo xrio-ci-runner-state >"$work/state/container-xrio-ci-runner"
echo 7 >"$work/state/github-fixture-host"

# A retirement that cannot remove the old container, or cannot tell whether it
# is there, stops before its registration goes.
for failure in fail-removal fail-docker; do
  touch "$work/state/$failure"
  : >"$log"
  if deploy; then fail "A deployment with $failure retired the old runner"; fi
  grep -qF "docker ps --all" "$log" || fail "A deployment with $failure did not reach the retirement"
  [[ -f $work/state/github-fixture-host ]] || fail "The old runner's registration went with $failure"
  rm "$work/state/$failure"
done

deploy || fail "The deployment failed"
for number in 1 2 3 4 5 6; do
  [[ $(<"$work/state/volume-xrio-ci-runner-$number-state") == "fixture-host-$number" ]] ||
    fail "Runner $number is not registered as fixture-host-$number in a volume of its own"
  [[ $(<"$work/state/container-xrio-ci-runner-$number") == "xrio-ci-runner-$number-state" ]] ||
    fail "Runner $number's container does not use its own state volume"
  [[ -f $work/state/github-fixture-host-$number ]] || fail "fixture-host-$number is not registered on GitHub"
done
for gone in container-xrio-ci-runner volume-xrio-ci-runner-state github-fixture-host; do
  [[ ! -e $work/state/$gone ]] || fail "The old runner's $gone stayed"
done
grep -qF "gh api --method DELETE repos/xrio-dev/xrio/actions/runners/7" "$log" || fail "The old registration was not deleted"

# A second deployment keeps each saved registration.
: >"$log"
deploy || fail "The second deployment failed"
! grep -q "registration-token" "$log" || fail "A saved registration was replaced"
# Each of its runners starts with the limits of limits.sh, a memory limit
# and no CPU limit, and with its /tmp.
# shellcheck source=limits.sh
source "$here/limits.sh"
[[ " ${runner_limits[*]} " == *" --memory "* ]] || fail "limits.sh sets no memory limit"
# The runners' /tmp is in memory, with a bound, so that it fails writes
# before it can take the job's memory.
[[ " ${runner_tmp[*]} " =~ \ --tmpfs\ /tmp:([^ ]*,)?size=[0-9]+[kmg]?(,| ) ]] ||
  fail "limits.sh gives the runners no /tmp in memory with a size"
runs=$(grep -F "docker run --detach" "$log" || true)
starts=$(grep -c . <<<"$runs" || true)
(( starts == 6 )) || fail "The deployment started $starts runners, not 6"
(( $(grep -c -F -- "${runner_limits[*]} ${runner_tmp[*]}" <<<"$runs" || true) == starts )) ||
  fail "A runner was started without the limits and /tmp of limits.sh"
! grep -q -F -- "--cpus" <<<"$runs" || fail "A runner was started with a CPU limit"
echo "Deployment checks passed: six runners with their own names, containers, volumes, limits and /tmp; the old runner retired, and kept until it could be"
