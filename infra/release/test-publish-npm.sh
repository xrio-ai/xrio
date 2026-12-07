#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Checks retrying a partial npm release with a stand-in for npm. It makes
# no registry request and never needs a real token.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fail() { echo "test-publish-npm.sh: $*" >&2; exit 1; }

mkdir -p "$work/bin" "$work/packages"
cat >"$work/bin/npm" <<'NPM'
#!/usr/bin/env bash
set -euo pipefail
[[ $NODE_AUTH_TOKEN == fixture-npm-token ]]
[[ $(<"$NPM_CONFIG_USERCONFIG") == '//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}' ]]
[[ $* == *--registry=https://registry.npmjs.org/* ]]
case $1 in
  publish)
    [[ $* == *--ignore-scripts* && $* == *--provenance=false* ]]
    echo "${2##*/}" >>"$NPM_CALLS"
    [[ ${2##*/} != xrio-contract-0.1.0.tgz ]]
    ;;
  view)
    [[ $2 == xrio-contract@0.1.0 ]]
    printf '"%s"\n' "$NPM_INTEGRITY"
    ;;
  *) exit 1 ;;
esac
NPM
chmod +x "$work/bin/npm"
for name in xrio-contract xrio-dev xrio-sdk; do printf '%s\n' "$name" >"$work/packages/$name-0.1.0.tgz"; done
hash=$(openssl dgst -sha512 -binary "$work/packages/xrio-contract-0.1.0.tgz" | openssl base64 -A)

run() {
  : >"$work/calls"
  PATH=$work/bin:$PATH NODE_AUTH_TOKEN=${TOKEN-fixture-npm-token} NPM_CALLS=$work/calls NPM_INTEGRITY=$1 \
    bash "$here/publish-npm.sh" v0.1.0 "$work/packages" >"$work/stdout" 2>"$work/stderr"
}
run "sha512-$hash" || { cat "$work/stderr" >&2; fail "could not resume a partial release"; }
[[ $(<"$work/calls") == $'xrio-contract-0.1.0.tgz\nxrio-dev-0.1.0.tgz\nxrio-sdk-0.1.0.tgz' ]] ||
  fail "did not publish the packages in order"
if run "sha512-wrong"; then fail "accepted a different archive of the same version"; fi
[[ $(<"$work/calls") == "xrio-contract-0.1.0.tgz" ]] || fail "continued past a different archive"
if TOKEN='' run "sha512-$hash"; then fail "accepted no token"; fi
[[ ! -s $work/calls ]] || fail "called npm without a token"
echo "publish-npm.sh resumes identical uploads and stops on any archive it cannot publish or match"
