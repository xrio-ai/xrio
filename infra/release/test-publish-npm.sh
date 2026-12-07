#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks staging and retrying a partial npm release with a stand-in, without
# a registry request or credential.
set -euo pipefail
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
real_npm=$(command -v npm)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { echo "test-publish-npm.sh: $*" >&2; exit 1; }

mkdir -p "$work/bin" "$work/packages" "$work/home" "$work/fallback"
cat >"$work/bin/npm" <<'NPM'
#!/usr/bin/env bash
set -euo pipefail
[[ ! -s $NPM_CONFIG_USERCONFIG && ! -s $NPM_CONFIG_GLOBALCONFIG ]]
[[ $* == *--registry=https://registry.npmjs.org/* ]]
# Check the actual npm config loader without reaching a registry.
if [[ $1 == view && $2 == xrio-contract && $3 == dist-tags.latest ]]; then
  "$REAL_NPM" config get userconfig >/dev/null
fi
case $1 in
  stage)
    [[ $2 == publish ]]
    [[ $* == *--ignore-scripts* && $* == *--provenance=false* ]]
    archive=${3##*/}
    echo "$archive" >>"$NPM_CALLS"
    if [[ $archive == xrio-contract-0.1.0.tgz ]]; then exit 1; fi
    if [[ $NPM_STATE == newer ]]; then
      if [[ $* == *--tag=release-0.1.0* ]]; then
        echo "$archive" >>"$NPM_OLDER_UPLOADS"
        exit 0
      fi
      # Model approval of a stage tagged latest after a newer release.
      if [[ $* == *--tag=latest* ]]; then echo 0.1.0 >"$NPM_LATEST"; fi
      exit 1
    fi
    [[ $* == *--tag=latest* ]]
    ;;
  view)
    case $3 in
      dist-tags.latest)
        case $NPM_STATE in
          newer) printf '"%s"\n' "$(<"$NPM_LATEST")" ;;
          missing) echo '{"error":{"code":"E404"}}'; exit 1 ;;
          unavailable) echo '{"error":{"code":"E503"}}'; exit 1 ;;
          *) echo '"0.0.9"' ;;
        esac
        ;;
      dist.integrity)
        [[ $2 == xrio-contract@0.1.0 ]]
        if [[ $NPM_STATE == pending ]]; then echo '{"error":{"code":"E404"}}'; exit 1; fi
        printf '"%s"\n' "$NPM_INTEGRITY"
        ;;
      *) exit 1 ;;
    esac
    ;;
  *) exit 1 ;;
esac
NPM
chmod +x "$work/bin/npm"
cat >"$work/fallback/npm" <<'NPM'
#!/usr/bin/env bash
echo "unexpected npm call" >>"$NPM_CALLS"
exit 1
NPM
chmod +x "$work/fallback/npm"
for name in xrio-contract xrio-dev xrio-sdk; do printf '%s\n' "$name" >"$work/packages/$name-0.1.0.tgz"; done
hash=$(openssl dgst -sha512 -binary "$work/packages/xrio-contract-0.1.0.tgz" | openssl base64 -A)

run() {
  local PATH=$work/bin:$PATH
  : >"$work/calls"
  if [[ $(command -v npm) != "$work/bin/npm" ]]; then
    echo "npm did not resolve to the fixture" >"$work/stderr"
    return 1
  fi
  env -i PATH="$PATH" HOME="$work/home" \
    NPM_CONFIG_REGISTRY=https://registry.invalid/ NPM_CONFIG_OFFLINE=true HTTPS_PROXY=http://127.0.0.1:1 \
    REAL_NPM="$real_npm" NPM_CALLS="$work/calls" NPM_INTEGRITY="$1" \
    NPM_STATE="${2:-older}" NPM_LATEST="$work/latest" NPM_OLDER_UPLOADS="$work/older-uploads" \
    bash "$here/publish-npm.sh" v0.1.0 "$work/packages" >"$work/stdout" 2>"$work/stderr"
}
echo 0.1.1 >"$work/latest"
run "sha512-$hash" newer || { cat "$work/stderr" >&2; fail "could not finish the older release"; }
[[ $(<"$work/older-uploads") == $'xrio-dev-0.1.0.tgz\nxrio-sdk-0.1.0.tgz' ]] ||
  fail "the older archives were not staged under their release tag"
[[ $(<"$work/latest") == 0.1.1 ]] || fail "moved latest backward"

run "sha512-$hash" || { cat "$work/stderr" >&2; fail "could not resume a partial release"; }
[[ $(<"$work/calls") == $'xrio-contract-0.1.0.tgz\nxrio-dev-0.1.0.tgz\nxrio-sdk-0.1.0.tgz' ]] ||
  fail "did not stage the packages in order"
if run "sha512-wrong"; then fail "accepted a different archive of the same version"; fi
[[ $(<"$work/calls") == "xrio-contract-0.1.0.tgz" ]] || fail "continued past a different archive"
if run "sha512-$hash" pending; then fail "accepted a pending stage as published"; fi
[[ $(<"$work/calls") == "xrio-contract-0.1.0.tgz" ]] || fail "continued past an unconfirmed stage"
grep -Fq "Check pending stages on npmjs.com before retrying." "$work/stderr" || fail "gave no pending-stage guidance"
run "sha512-$hash" missing || fail "could not stage a package with no registry entry"
if run "sha512-$hash" unavailable; then fail "continued without knowing latest"; fi
[[ ! -s $work/calls ]] || fail "attempted an upload after a registry read error"
chmod -x "$work/bin/npm"
if PATH="$work/fallback:$PATH" run "sha512-$hash"; then fail "accepted a non-executable fixture"; fi
[[ $(<"$work/stderr") == "npm did not resolve to the fixture" && ! -s $work/calls ]] ||
  fail "did not reject the non-executable fixture before invoking the publisher"
echo "publish-npm.sh stages npm archives, retries matching published archives and preserves latest for older releases"
