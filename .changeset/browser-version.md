---
"xrio-ai": minor
---

`xrio browser version` says which build of Xrio Browser an Engine started with these settings runs, so that two rebuilds of one version, which report the same version number, can be told apart. It reads the same settings as `xrio browser path`. It reads files alone, starts no browser, asks no running Engine and makes no request. It opens the state directory's database read-only, and changes nothing in it; where no Engine has it open, SQLite makes its shared-memory file and an empty log beside it, as for any reader. It writes, one line each:

- **the build:** its version, the release it came from, as `159.0.8154.59, from browser-159.0.8154.59-2`, its build's identifier, and its path. The release is read from the release list kept on the state directory for the release list these settings name: of the lists the release check, `xrio browser install` and `xrio browser update` read there, the newest this release of `xrio` verifies. With none kept there, it is left out. A browser a setting names is read from the `xrio-build.json` beside it, and is said not to be a build `xrio` installed; one with no such file, as Chrome, is named by its path alone.
- **how it stands against this release:** the build this release of `xrio` pins, newer than that build, as one `xrio browser update` installed, older, or another build of the pinned version whose order the kept list does not give. For the build installed, where it is older and the kept list names no security build newer than the pinned one, it names `xrio browser install`, which installs the pinned build.
- **a newer security build,** for the build installed, where the kept list names one that this release runs and that is newer than the pinned build too: `xrio browser update` installs it.

With `--json`, the envelope's `data` holds `path`, `installed`, `version`, `build`, `release`, `pinned`, `standing` (`pinned`, `newer`, `older`, `unknown` or `null`), `newer` and `next`, the command to run or `null`. It exits with 0 once it has written, and with 2, as an invalid request, where no browser is named or installed, as `xrio browser path` does.
