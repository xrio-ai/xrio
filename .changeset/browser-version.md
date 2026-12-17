---
"xrio-ai": minor
---

`xrio browser version` says which build of Xrio Browser an Engine started with these settings runs, so that two rebuilds of one version, which report the same version number, can be told apart. It reads the same settings as `xrio browser path`, reads files alone, starts no browser, asks no running Engine and makes no request. It writes, one line each:

- **the build:** its version, the release it came from, as `159.0.8154.59, from browser-159.0.8154.59-2`, its build's identifier, and its path. The release is read from the release list last read on the state directory, by the release check, `xrio browser install` or `xrio browser update`, for the release list these settings name; with none read there, it is left out. A browser a setting names is read from the `xrio-build.json` beside it, and is said not to be a build `xrio` installed; one with no such file, as Chrome, is named by its path alone.
- **how it stands against this release:** whether it is the build this release of `xrio` pins, newer than that build, as one `xrio browser update` installed, or neither, and then that `xrio browser install` installs the pinned build.
- **a newer security build,** where the release list last read names one that this release runs, other than the pinned one: `xrio browser update` installs it.

With `--json`, the envelope's `data` holds `path`, `installed`, `version`, `build`, `release`, `pinned`, `isPinned`, `newerThanPinned`, `newer` and `next`, the command to run or `null`. It exits with 0 once it has written, and with 2, as an invalid request, where no browser is named or installed, as `xrio browser path` does.
