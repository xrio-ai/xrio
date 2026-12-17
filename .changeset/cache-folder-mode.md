---
"xrio-ai": patch
---

`xrio` starts from its startup snapshot where its own `xrio` folder for caches was group-writable, as Node's compile cache makes it under a umask of 002. Before the snapshot's checks, the command takes group and other write off that folder, `xrio/startup-snapshot`'s parent in the user's folder for caches, keeping its other permissions: only where the user owns it and it is a folder, not a link, and only where every folder above it passes the checks. It changes no folder above it, none another account owns, and none a link leads to. Where it cannot change it, the command runs as before.
