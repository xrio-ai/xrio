// SPDX-License-Identifier: AGPL-3.0-only
import { Effect, FileSystem } from "effect"

/**
 * What Xrio Browser 156.0.8078.80, released, wrote to stderr as it started on
 * Ubuntu 24.04 with unprivileged user namespaces restricted by AppArmor, and
 * no profile for it, before it ended by SIGABRT: Chromium's line for a
 * sandbox it cannot start, then its stack and crash keys, more lines than a
 * launch error keeps.
 */
export const noUsableSandboxOutput: ReadonlyArray<string> = [
  "[2220:2220:1204/132851.220201:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:130] No usable sandbox! If you are running on Ubuntu 23.10+ or another Linux distro that has disabled unprivileged user namespaces with AppArmor, see https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md. Otherwise see https://chromium.googlesource.com/chromium/src/+/main/docs/linux/suid_sandbox_development.md for more information on developing with the (older) SUID sandbox. If you want to live dangerously and need an immediate workaround, you can try using --no-sandbox.",
  "#0 0x55c41fca5912 (/opt/xrio-browser/chrome+0xc766911)",
  "#1 0x55c41fc8ff3e (/opt/xrio-browser/chrome+0xc750f3d)",
  "#2 0x55c41fbc2a5c (/opt/xrio-browser/chrome+0xc683a5b)",
  "#3 0x55c41fbc35f9 (/opt/xrio-browser/chrome+0xc6845f8)",
  "#4 0x55c41c899892 (/opt/xrio-browser/chrome+0x935a891)",
  "#5 0x55c41eb98939 (/opt/xrio-browser/chrome+0xb659938)",
  "#6 0x55c41eb95fdc (/opt/xrio-browser/chrome+0xb656fdb)",
  "#7 0x55c41eb96427 (/opt/xrio-browser/chrome+0xb657426)",
  "#8 0x55c41896239d ChromeMain",
  "#9 0x7f3f20c2a1ca (/usr/lib/x86_64-linux-gnu/libc.so.6+0x2a1c9)",
  "#10 0x7f3f20c2a28b __libc_start_main",
  "#11 0x55c41896202a _start",
  "Crash keys:",
  "  \"switch-9\" = \"about:blank\"",
  "  \"switch-8\" = \"--use-angle=swiftshader-webgl\"",
  "  \"switch-7\" = \"--ozone-override-screen-size=800,600\"",
  "  \"switch-6\" = \"--ozone-platform=headless\"",
  "  \"switch-5\" = \"--noerrdialogs\"",
  "  \"switch-4\" = \"--dump-dom\"",
  "  \"switch-3\" = \"--no-first-run\"",
  "  \"switch-2\" = \"--user-data-dir=/tmp/tmp.BtMSYoVZIh\"",
  "  \"switch-1\" = \"--headless\"",
  "  \"num-switches\" = \"9\"",
  "  \"osarch\" = \"x86_64\"",
  "  \"pid\" = \"2220\"",
  "  \"ptype\" = \"browser\"",
  "",
  "Received signal 6",
  "#0 0x55c41fca5912 (/opt/xrio-browser/chrome+0xc766911)",
  "#1 0x55c41fc8ff3e (/opt/xrio-browser/chrome+0xc750f3d)",
  "#2 0x55c41fca5378 (/opt/xrio-browser/chrome+0xc766377)",
  "#3 0x7f3f20c45330 (/usr/lib/x86_64-linux-gnu/libc.so.6+0x4532f)",
  "#4 0x7f3f20c9ebec pthread_kill",
  "#5 0x7f3f20c4527e gsignal",
  "#6 0x7f3f20c288ff abort",
  "#7 0x55c41fc7ee85 (/opt/xrio-browser/chrome+0xc73fe84)",
  "#8 0x55c41fbc35a3 (/opt/xrio-browser/chrome+0xc6845a2)",
  "#9 0x55c41fbc3465 (/opt/xrio-browser/chrome+0xc684464)",
  "#10 0x55c41fbc3057 (/opt/xrio-browser/chrome+0xc684056)",
  "#11 0x55c41fbc35f9 (/opt/xrio-browser/chrome+0xc6845f8)",
  "#12 0x55c41c899892 (/opt/xrio-browser/chrome+0x935a891)",
  "#13 0x55c41eb98939 (/opt/xrio-browser/chrome+0xb659938)",
  "#14 0x55c41eb95fdc (/opt/xrio-browser/chrome+0xb656fdb)",
  "#15 0x55c41eb96427 (/opt/xrio-browser/chrome+0xb657426)",
  "#16 0x55c41896239d ChromeMain",
  "#17 0x7f3f20c2a1ca (/usr/lib/x86_64-linux-gnu/libc.so.6+0x2a1c9)",
  "#18 0x7f3f20c2a28b __libc_start_main",
  "#19 0x55c41896202a _start",
  "  r8: 000006700009c963  r9: 0000000000000410 r10: 0000000000000008 r11: 0000000000000246",
  " r12: 0000000000000006 r13: 0000000000000673 r14: 0000000000000016 r15: 00007ffc01b4cdf0",
  "  di: 00000000000008ac  si: 00000000000008ac  bp: 00007ffc01b4cca0  bx: 00000000000008ac",
  "  dx: 0000000000000006  ax: 0000000000000000  cx: 00007f3f20c9ebec  sp: 00007ffc01b4cc60",
  "  ip: 00007f3f20c9ebec efl: 0000000000000246 cgf: 002b000000000033 erf: 0000000000000000",
  " trp: 0000000000000000 msk: 0000000000000000 cr2: 0000000000000000",
  "[end of stack trace]"
]

/** Chromium's line in `noUsableSandboxOutput`, up to its first sentence, as a launch error keeps it. */
export const noUsableSandboxKept =
  "[2220:2220:1204/132851.220201:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:130] No usable sandbox!"

/**
 * A stand-in browser's script that writes `noUsableSandboxOutput` to stderr
 * and ends by SIGABRT, as the browser did. It runs the shell's builtins
 * alone, since a browser may be launched with a `PATH` that holds no
 * programs, as one for a headed Session that names only Xvfb's folder.
 */
export const noUsableSandboxScript = [
  "while IFS= read -r line; do printf '%s\\n' \"$line\"; done >&2 <<'EOF'",
  ...noUsableSandboxOutput,
  "EOF",
  "kill -ABRT $$"
].join("\n")

/** A sign that is there but cannot be read, as a service's sandbox can hide one: a folder in the file's place. */
export const unreadable = Symbol("unreadable")

/** A sign's text, `unreadable`, or undefined for no such file. */
type Sign = string | typeof unreadable | undefined

/** The files of `/proc` whose text tells whether the host restricts user namespaces with AppArmor. */
export interface HostSigns {
  readonly "sys/kernel/apparmor_restrict_unprivileged_userns"?: Sign
  readonly "sys/kernel/unprivileged_userns_clone"?: Sign
  readonly "sys/user/max_user_namespaces"?: Sign
  readonly "self/attr/current"?: Sign
  readonly "self/attr/apparmor/current"?: Sign
  readonly "self/status"?: Sign
}

/** A process's `status`, as Linux writes it, cut to the lines around its seccomp mode, `mode`. */
export const statusWithSeccomp = (mode: number) =>
  `Name:\tnode\nNoNewPrivs:\t0\nSeccomp:\t${mode}\nSeccomp_filters:\t${mode === 2 ? 1 : 0}\n`

/** The signs as Ubuntu 24.04 gives them, its restriction on, read from an unconfined process under no seccomp filter. */
export const restrictedHost: HostSigns = {
  "sys/kernel/apparmor_restrict_unprivileged_userns": "1\n",
  "sys/kernel/unprivileged_userns_clone": "1\n",
  "sys/user/max_user_namespaces": "28076\n",
  "self/attr/current": "unconfined\n",
  "self/attr/apparmor/current": "unconfined\n",
  "self/status": statusWithSeccomp(0)
}

/** A host without the restriction: a kernel with no setting for it, as Ubuntu 22.04's 5.15 has none. */
export const unrestrictedHost: HostSigns = {
  ...restrictedHost,
  "sys/kernel/apparmor_restrict_unprivileged_userns": undefined
}

/**
 * A folder that holds `signs` as `/proc` would, for `UserNamespaces.ProcRoot`;
 * a sign left out is no file, and an `unreadable` one a folder, which reads
 * fail on whoever runs the test. A folder that cannot be made is the test's own
 * defect.
 */
export const procWith = Effect.fn("RestrictedHost.procWith")(function*(signs: HostSigns) {
  const fileSystem = yield* FileSystem.FileSystem
  const root = yield* fileSystem.makeTempDirectoryScoped()
  for (const [file, text] of Object.entries(signs)) {
    if (text === undefined) continue
    const path = `${root}/${file}`
    yield* fileSystem.makeDirectory(path.slice(0, path.lastIndexOf("/")), { recursive: true })
    yield* text === unreadable ? fileSystem.makeDirectory(path) : fileSystem.writeFileString(path, text)
  }
  return root
}, Effect.orDie)
