#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs deploy.sh against stand-ins for ssh, rsync, gh and docker, which record
# what they are asked to do and keep the server's state in files. This tests
# the deployment's steps and names, not Docker or GitHub themselves. It runs
# after `pnpm install`, as the check's release tools' part runs it:
# job-limits.mjs needs Node and the workspace's yaml.
set -euo pipefail
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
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
# The runner a query names, if it names one.
name=$(sed -nE 's/.*\.name == "([^"]+)".*/\1/p' <<<"$*")
case "$*" in
  *registration-token*) echo fixture-token ;;
  "api --method DELETE repos/xrio-ai/xrio/actions/runners/"*)
    path=${!#}
    grep -l -x "${path##*/}" "$XRIO_FIXTURE_STATE"/github-* | xargs rm -f ;;
  *'.busy'*)
    # A runner busy for as many more asks as its file holds, and then idle.
    left=$(cat "$XRIO_FIXTURE_STATE/busy-$name" 2>/dev/null || echo 0)
    if (( left > 0 )); then echo $((left - 1)) >"$XRIO_FIXTURE_STATE/busy-$name"; echo true; else echo false; fi ;;
  *'.id'*)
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
  "rm --force")
    # How many more asks the container's runner was to be busy for as it went.
    echo "removed $3 with $(cat "$state/busy-fixture-host-${3#xrio-ci-runner-}" 2>/dev/null || echo 0) busy asks left" >>"$XRIO_FIXTURE_LOG"
    [[ ! -f $state/fail-removal ]] && rm -f "$state/container-$3" ;;
  "run --rm")
    volume=$(volume_of "$*")
    if [[ $* == *"--entrypoint test"* ]]; then
      [[ -f $state/volume-$volume ]] && grep -q . "$state/volume-$volume"
    else
      name=$(sed -E 's/.*RUNNER_NAME=([^ ]+).*/\1/' <<<"$*")
      sed -E 's/.*RUNNER_URL=([^ ]+).*/\1/' <<<"$*" >>"$state/registered-urls"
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
# sleep: no time passes, so that a wait of many asks runs at once.
cat >"$work/bin/sleep" <<'SH'
#!/usr/bin/env bash
echo "sleep $*" >>"$XRIO_FIXTURE_LOG"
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
for number in $(seq 1 10); do
  [[ $(<"$work/state/volume-xrio-ci-runner-$number-state") == "fixture-host-$number" ]] ||
    fail "Runner $number is not registered as fixture-host-$number in a volume of its own"
  [[ $(<"$work/state/container-xrio-ci-runner-$number") == "xrio-ci-runner-$number-state" ]] ||
    fail "Runner $number's container does not use its own state volume"
  [[ -f $work/state/github-fixture-host-$number ]] || fail "fixture-host-$number is not registered on GitHub"
done
for gone in container-xrio-ci-runner volume-xrio-ci-runner-state github-fixture-host; do
  [[ ! -e $work/state/$gone ]] || fail "The old runner's $gone stayed"
done
grep -qF "gh api --method DELETE repos/xrio-ai/xrio/actions/runners/7" "$log" || fail "The old registration was not deleted"
# Each of the ten runners was registered once, at the repository's own URL.
[[ $(sort "$work/state/registered-urls" | uniq -c | sed -E 's/^ +//') == "10 https://github.com/xrio-ai/xrio" ]] ||
  fail "The runners were not registered at the repository's URL: $(sort "$work/state/registered-urls" | uniq -c)"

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
(( starts == 10 )) || fail "The deployment started $starts runners, not 10"
(( $(grep -c -F -- "${runner_limits[*]} ${runner_tmp[*]}" <<<"$runs" || true) == starts )) ||
  fail "A runner was started without the limits and /tmp of limits.sh"
! grep -q -F -- "--cpus" <<<"$runs" || fail "A runner was started with a CPU limit"
# Each runner reads the server's turns, and the deployed turn.sh that takes
# them, through read-only mounts, and nothing else of the deployed directory,
# since its jobs run a pull request's code; the turns are made before the
# runners start.
server=$(cd "$work/server" && pwd)
expected_mounts="$(printf '%s\n' \
  "--volume xrio-ci-runner-N-state:/state" \
  "--volume $server/xrio/ci:/opt/xrio:ro" \
  "--volume $server/xrio/turns:/opt/xrio-turns:ro" \
  "--volume $server/xrio/infra/ci-runner/turn.sh:/opt/xrio-ci-runner/turn.sh:ro" | sort)"
while read -r run; do
  mounts=$(grep -oE -- '--volume [^ ]+' <<<"$run" | sed -E 's/^--volume xrio-ci-runner-[0-9]+-state:/--volume xrio-ci-runner-N-state:/' | sort)
  [[ $mounts == "$expected_mounts" ]] ||
    fail "A runner was started with other mounts than its state, the build, the turns and turn.sh, each read-only but its state: $mounts"
done <<<"$runs"
for k in 1 2 3 4 5 6 7 8; do
  [[ -f $work/server/xrio/turns/slots/$k ]] || fail "The deployment did not make turn $k"
done
[[ -f $work/server/xrio/turns/queue.lock && -d $work/server/xrio/turns/queue && -f $work/server/xrio/turns/reserve ]] ||
  fail "The deployment did not make the turns' queue and reservation"

# The deploy's wait for a busy runner covers the longest job ci.yml allows:
# every job sets its timeout-minutes as a positive whole number, since one
# without would have GitHub's 360. job-limits.mjs reads them with a YAML
# parser, so that no layout of the file, its quoting or its shell text
# changes a job's limit.
workflow=$repo/.github/workflows/ci.yml
job_limits=$(node "$here/job-limits.mjs" "$workflow") || fail "Could not read the jobs of ci.yml"
[[ -n $job_limits ]] || fail "Could not read the jobs of ci.yml"
while read -r job minutes; do
  [[ $minutes != none ]] || fail "The job $job of ci.yml sets no timeout-minutes, so it may run for GitHub's 360"
  [[ $minutes != unreadable ]] || fail "The job $job of ci.yml sets a timeout-minutes that is not a positive whole number"
done <<<"$job_limits"
longest_minutes=$(awk '{ print $2 }' <<<"$job_limits" | sort -n | tail -n 1)
wait_minutes=$(sed -nE 's/^readonly longest_job_minutes=([0-9]+)$/\1/p' "$repo/infra/ci-runner/deploy.sh")
[[ -n $wait_minutes ]] || fail "Could not read the deploy's wait"
(( wait_minutes >= longest_minutes )) ||
  fail "The deploy waits $wait_minutes minutes for a busy runner, less than a job's $longest_minutes"
# A runner busy with a job of 40 minutes, 80 asks, shorter than the deploy's
# wait, is waited for until it is idle, and only then replaced.
echo 80 >"$work/state/busy-fixture-host-1"
: >"$log"
deploy || fail "The deployment with a busy runner failed"
grep -qF "removed xrio-ci-runner-1 with 0 busy asks left" "$log" ||
  fail "The busy runner was replaced before it was idle: $(grep -F "removed xrio-ci-runner-1" "$log" || true)"
(( $(grep -c -x -F "sleep 30" "$log" || true) == 80 )) || fail "The deploy did not wait 80 asks for the busy runner"
(( $(grep -c -E "^sleep( |$)" "$log" || true) == 80 )) || fail "The deploy slept for something other than its 80 asks of 30 seconds"
# One busy past the deploy's whole wait is waited for that whole time, an ask
# every 30 seconds, and then replaced all the same.
echo 1000 >"$work/state/busy-fixture-host-1"
: >"$log"
deploy || fail "The deployment with a runner busy past the deploy's wait failed"
asks=$(grep -c -x -F "sleep 30" "$log" || true)
(( $(grep -c -E "^sleep( |$)" "$log" || true) == asks )) || fail "The deploy slept for something other than its asks of 30 seconds"
(( asks == wait_minutes * 2 )) ||
  fail "The deploy waited $asks asks for a runner busy past its wait, not the $((wait_minutes * 2)) of its $wait_minutes minutes"
grep -qF "removed xrio-ci-runner-1 with $((1000 - wait_minutes * 2)) busy asks left" "$log" ||
  fail "The runner busy past the deploy's wait was not replaced after it: $(grep -F "removed xrio-ci-runner-1" "$log" || true)"
rm "$work/state/busy-fixture-host-1"
echo "Deployment checks passed: ten runners with their own names, containers, volumes, limits and /tmp, and the turns mounted read-only; the old runner retired, and kept until it could be; a busy runner waited for until it is idle, or for as long as the longest job ci.yml allows"
