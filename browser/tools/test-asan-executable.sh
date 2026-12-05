#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Checks capture after stderr is discarded, capture forwarded to a caller,
# capture completion, resource lookup in a copied fixture, shutdown of the
# independent logging helper, the mark of a browser that a test crashes on
# purpose, a caller whose PATH holds none of the wrapper's tools, and a caller
# that runs the browser through a link of another name. Requires Linux and
# ASan C++.
set -euo pipefail
[[ $(uname -s) == Linux ]] || { echo 'This test requires Linux.' >&2; exit 1; }
# So that `cd` takes a relative folder from the working directory, and prints
# nothing of its own, whatever CDPATH the caller's shell set.
unset CDPATH
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../../tests/process-start.sh
source "$here/../../tests/process-start.sh"
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/original/locales" "$fixture/copied/locales" "$fixture/reports"
cat > "$fixture/probe.cc" <<'CPP'
// SPDX-License-Identifier: AGPL-3.0-only
#include <unistd.h>
#include <chrono>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <string>
#include <thread>

int main(int argc, char** argv) {
  std::cerr << "native stderr\n";
  if (argc == 2 && std::string(argv[1]) == "fail") {
    volatile int* value = new int(7);
    delete value;
    return *value;
  }
  if (argc == 2 && std::string(argv[1]) == "burst") {
    for (int index = 0; index < 20001; ++index) std::cerr << "line " << index << '\n';
    return 7;
  }
  if (argc == 2 && std::string(argv[1]) == "marked") {
    const char* marked = std::getenv("XRIO_ASAN_CRASHES_ON_PURPOSE");
    std::cout << (marked ? marked : "(unset)") << '\n';
    return 0;
  }
  if (argc == 2 && std::string(argv[1]) == "path") {
    const char* path = std::getenv("PATH");
    std::cout << (path ? path : "(unset)") << '\n';
    return 0;
  }
  if (argc == 2 && std::string(argv[1]) == "name") {
    std::cout << argv[0] << '\n';
    return 0;
  }
  if (argc == 2 && std::string(argv[1]) == "hold") {
    if (write(3, "command\n", 8) != 8 || write(4, "event\n", 6) != 6) return 2;
    std::cerr << "held\n";
    std::this_thread::sleep_for(std::chrono::seconds(30));
    return 0;
  }
  char executable[4096];
  const auto length = readlink("/proc/self/exe", executable, sizeof(executable));
  if (length <= 0) return 1;
  const std::string filename(executable, length);
  std::ifstream locale(filename.substr(0, filename.find_last_of('/')) + "/locales/probe.txt");
  std::string value;
  std::getline(locale, value);
  std::cout << value << '\n';
}
CPP
"${CXX:-c++}" -fsanitize=address -g -O0 "$fixture/probe.cc" -o "$fixture/original/chrome.real"
cp "$here/asan-executable.sh" "$fixture/original/chrome"
printf '%s\n' "$fixture/reports" > "$fixture/original/asan-report-directory"
printf 'original\n' > "$fixture/original/locales/probe.txt"
printf 'copied\n' > "$fixture/copied/locales/probe.txt"
cp "$fixture/original/chrome" "$fixture/copied/chrome"
ln -s "$fixture/original/chrome.real" "$fixture/copied/chrome.real"
ln -s "$fixture/original/asan-report-directory" "$fixture/copied/asan-report-directory"

wait_for_complete_reports() {
  local expected=$1 deadline=$(( $(date +%s) + 5 )) report complete
  while :; do
    complete=true
    if (( $(find "$fixture/reports" -type f | wc -l) != expected )); then
      complete=false
    else
      for report in "$fixture"/reports/*; do
        [[ $(tail -n 1 "$report") == "[xrio] ASan stderr kept in full" ]] || complete=false
      done
    fi
    if [[ $complete == true ]]; then return 0; fi
    (( $(date +%s) < deadline )) || { echo "Expected $expected complete ASan reports." >&2; return 1; }
    sleep 0.05
  done
}

wait_for_copiers_to_exit() {
  local attempt copier
  for (( attempt = 0; attempt < 100; ++attempt )); do
    copier=$(pgrep -f "[t]ee --append -p .*${fixture}/reports" || true)
    [[ -z $copier ]] && return 0
    sleep 0.05
  done
  echo "The logging helper is still running: $copier" >&2
  return 1
}

"$fixture/copied/chrome" > "$fixture/result" 2>/dev/null
[[ $(<"$fixture/result") == copied && ! -L $fixture/copied/chrome.real ]]
[[ $fixture/copied/chrome.real -ef $fixture/original/chrome.real ]]
wait_for_complete_reports 1
wait_for_copiers_to_exit

# A real copier failure must not write the completion marker. Closed caller
# pipes do not reach this path: tee -p treats them as harmless.
mkdir -p "$fixture/failbin"
cat >"$fixture/failbin/tee" <<'FAILING_TEE'
#!/usr/bin/env bash
cat >/dev/null
exit 1
FAILING_TEE
chmod +x "$fixture/failbin/tee"
PATH="$fixture/failbin:$PATH" "$fixture/copied/chrome" > /dev/null 2>/dev/null
wait_for_copiers_to_exit
(( $(find "$fixture/reports" -type f | wc -l) == 2 ))
incomplete=0 failed_report=
for report in "$fixture"/reports/*; do
  if [[ $(tail -n 1 "$report") != "[xrio] ASan stderr kept in full" ]]; then (( ++incomplete )); failed_report=$report; fi
done
(( incomplete == 1 )) || { echo 'A failed copier was marked complete.' >&2; exit 1; }
rm "$failed_report"

set +e
"$fixture/copied/chrome" fail > /dev/null 2>"$fixture/caller-stderr"
result=$?
set -e
(( result != 0 )) || { echo 'The AddressSanitizer failure did not fail.' >&2; exit 1; }
wait_for_complete_reports 2
wait_for_copiers_to_exit
asan_report=$(grep -l 'AddressSanitizer: heap-use-after-free' "$fixture"/reports/*)
[[ $(printf '%s\n' "$asan_report" | wc -l) == 1 ]]
[[ $(tail -n 1 "$asan_report") == "[xrio] ASan stderr kept in full" ]]
grep -q 'AddressSanitizer: heap-use-after-free' "$fixture/caller-stderr"
grep -q '^native stderr$' "$fixture/caller-stderr"

# Close the caller's pipe after ten bytes. The browser still writes through the
# wrapper's independent copier, whose report must remain complete.
mkfifo "$fixture/closed-pipe"
set +e
"$fixture/copied/chrome" burst > "$fixture/burst-stdout" 2>"$fixture/closed-pipe" &
browser=$!
dd if="$fixture/closed-pipe" of=/dev/null bs=10 count=1 status=none
wait "$browser"
result=$?
set -e
[[ $result == 7 ]] || { echo "The burst probe exited with $result, not 7." >&2; exit 1; }
wait_for_complete_reports 3
wait_for_copiers_to_exit
burst_report=
for report in "$fixture"/reports/*; do
  if (( $(grep -c '^line ' "$report") == 20001 )); then burst_report=$report; fi
done
[[ -n $burst_report ]] || { echo 'A closed caller pipe lost stderr from the ASan report.' >&2; exit 1; }
[[ $(tail -n 1 "$burst_report") == "[xrio] ASan stderr kept in full" ]]

# Descriptor 3 and descriptor 4 remain Xrio's CDP pipes, and neither logging
# process retains either. Killing the browser's process group leaves the copier
# outside it; the copier flushes the report, marks it complete, and exits.
setsid "$fixture/copied/chrome" hold > /dev/null \
  3>"$fixture/command-pipe" 4>"$fixture/event-pipe" 2>"$fixture/shutdown-caller" &
browser=$!
browser_started=$(start_of "$browser")
for (( attempt = 0; attempt < 100; ++attempt )); do
  grep -q '^held$' "$fixture/shutdown-caller" && break
  sleep 0.05
done
grep -q '^held$' "$fixture/shutdown-caller"
[[ $(<"$fixture/command-pipe") == command* && $(<"$fixture/event-pipe") == event* ]]
[[ $(readlink /proc/$browser/fd/3) == "$fixture/command-pipe" ]]
[[ $(readlink /proc/$browser/fd/4) == "$fixture/event-pipe" ]]
copier=$(pgrep -f "[t]ee --append -p .*${fixture}/reports")
[[ -n $copier ]] || { echo 'The logging helper exited before the browser.' >&2; exit 1; }
sessions=$(for pid in $copier; do ps -o sid= -p "$pid"; done | sort -u)
[[ $(printf '%s\n' "$sessions" | wc -l) == 1 ]] || { echo 'The logging helper has more than one session.' >&2; exit 1; }
copier_session=$(printf '%s' "$sessions" | tr -d '[:space:]')
copier=$(pgrep -s "$copier_session")
[[ -n $copier ]] || { echo 'The logging session has no processes.' >&2; exit 1; }
for pid in $copier; do
  for descriptor in /proc/"$pid"/fd/*; do
    target=$(readlink "$descriptor")
    if [[ $target == "$fixture/command-pipe" || $target == "$fixture/event-pipe" ]]; then
      printf 'Helper %s retains CDP pipe %s: %s\n' "$pid" "$descriptor" "$target" >&2
      exit 1
    fi
  done
done
# Only while its leader still has the start read as it was started, so that the
# group's number is still its (process-start.sh).
signal_group_if_started KILL "$browser" "$browser_started" || { echo 'The browser stand-in ended before its group was killed.' >&2; exit 1; }
set +e
wait "$browser" 2>/dev/null
result=$?
set -e
(( result != 0 )) || { echo 'Killing the browser process group did not fail it.' >&2; exit 1; }
wait_for_complete_reports 4
wait_for_copiers_to_exit
grep -q '^held$' "$fixture"/reports/*
for report in "$fixture"/reports/*; do
  [[ $(tail -n 1 "$report") != "[xrio] ASan stderr kept in full" ]] && { echo "Incomplete report: $report" >&2; exit 1; }
done

# A browser that a test file crashes on purpose names the file on its
# capture's first line, and does not see the variable that told the wrapper.
before=$(find "$fixture/reports" -type f | sort)
[[ $(XRIO_ASAN_CRASHES_ON_PURPOSE=packages/a/test/File.test.ts "$fixture/copied/chrome" marked 2>/dev/null) \
  == "(unset)" ]] ||
  { echo 'The browser saw XRIO_ASAN_CRASHES_ON_PURPOSE.' >&2; exit 1; }
wait_for_complete_reports 5
wait_for_copiers_to_exit
marked=$(comm -13 <(printf '%s\n' "$before") <(find "$fixture/reports" -type f | sort))
[[ $(head -n 1 "$marked") == "[xrio] Page.crash crashes this browser's renderers on purpose: packages/a/test/File.test.ts" ]] ||
  { echo 'The capture of a browser crashed on purpose does not say so first.' >&2; exit 1; }
grep -q '^native stderr$' "$marked"

# A caller may give the browser a PATH with none of the wrapper's tools, or no
# PATH: the browser starts all the same, with the caller's PATH as it was, and
# its report is complete.
mkdir -p "$fixture/empty"
shown=$(env -i PATH="$fixture/empty" "$fixture/copied/chrome" path 2>/dev/null) && [[ $shown == "$fixture/empty" ]] ||
  { echo 'The wrapper did not start the browser with an empty PATH, or changed it.' >&2; exit 1; }
shown=$(env -i "$fixture/copied/chrome" path 2>/dev/null) && [[ $shown == "(unset)" ]] ||
  { echo 'The wrapper did not start the browser without a PATH, or gave it one.' >&2; exit 1; }
wait_for_complete_reports 7
wait_for_copiers_to_exit

# A caller may run the browser through a link of another name in another
# folder, and tell the browser's process apart by the path it ran it by. The
# wrapper finds its files beside the file at the end of the link, where
# Chromium reads its resources, and the browser's first argument is the path
# its caller ran it by, a link's or the wrapper's own.
mkdir -p "$fixture/named"
ln -s "$fixture/original/chrome" "$fixture/named/xrio-named-browser"
[[ $("$fixture/named/xrio-named-browser" 2>/dev/null) == original ]] ||
  { echo 'The wrapper run through a link did not start the browser beside the file it names.' >&2; exit 1; }
[[ $("$fixture/named/xrio-named-browser" name 2>/dev/null) == "$fixture/named/xrio-named-browser" ]] ||
  { echo 'The browser run through a link does not have the path its caller ran it by.' >&2; exit 1; }
[[ $("$fixture/copied/chrome" name 2>/dev/null) == "$fixture/copied/chrome" ]] ||
  { echo 'The browser does not have the path its caller ran it by.' >&2; exit 1; }
wait_for_complete_reports 10
wait_for_copiers_to_exit
echo 'ASan stderr capture, forwarding, completion, shutdown, the mark of a browser crashed on purpose, a caller without the tools on its PATH and a caller by a link of another name passed.'
