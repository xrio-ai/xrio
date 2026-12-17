---
"xrio-ai": patch
---

`xrio` starts sooner from its second command on, on Linux and macOS. The first command after an install, or on another Node, runs as before and builds a startup snapshot in the background: the command line and the commands that load none of the Engine's runtime, `search` among them, loaded and evaluated once and kept by Node in a file. Each later command replaces its own process with Node started from that snapshot, with the same arguments, environment and standard streams, and so does not load or evaluate those modules again. On a Linux server, from the command's start to its first request to a running Engine, `xrio search` took a median of 89.0 ms, against 116.3 ms with the settings read without the Engine's runtime alone, and bare `node -e 0` 14.3 ms; `xrio --version` 123.0 ms, against 148.7 ms. The snapshot is built in about 0.6 s.

- **Where it is kept:** `xrio/startup-snapshot` beside the compile cache's folder, in the user's folder for caches: `~/Library/Caches/xrio/startup-snapshot` on macOS, and `$XDG_CACHE_HOME/xrio/startup-snapshot` when that is an absolute path, or else `~/.cache/xrio/startup-snapshot`, elsewhere. It is readable by the user alone, and holds about 25 MB for each key, with each build's log. A snapshot is built for one key: one Node release, architecture and Node program, and one install of the package, by its version and its bundle's file. Another of any of them builds its own, and a build removes the files of any other key that have not changed in 30 days.
- **When it is not used:** on Windows, which has no `execve`; for `xrio serve`, the subcommand, whatever global flags come before it, while a search for the word `serve` uses it; when Node was started with options of its own; and while none is ready for the command's key, as when its build failed, which is not tried again for that key, or when the snapshot was changed since its build placed it. The command then runs as before, and says nothing of it.
- **A build stopped midway** leaves nothing a command uses: the blob and its manifest are each written under a name of their own and renamed into place, the manifest last, and the next build removes what was left.
- **If every command crashes as it starts,** before it writes anything, delete that folder: the next command runs without a snapshot and builds a new one. A blob changed in place with its size, time of change and inode kept, as by a fault of the disk, is the one case the command does not catch before it starts from it.
- **An Engine a command starts** runs the command's script, as before, not the snapshot.
- **What reads differently in a command started from the snapshot:**
  - `process.execArgv` is `--snapshot-blob <blob>`;
  - stack traces of its code name `dist/snapshot.cjs` and its lines, not the bundle's chunk files;
  - with `NODE_DEBUG=semver`, the lines semver writes as it loads, of its own patterns, are not shown: those were written as the snapshot was built. Its lines of the command's own comparisons are shown as before.
- **The package** is 5.2 MB packed, against 3.8 MB, since it holds the snapshot's bundle, `dist/snapshot.cjs`, beside the command's.
