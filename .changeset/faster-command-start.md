---
"xrio-ai": patch
---

`xrio` starts faster: each command loads only its own modules, and Node's compile cache keeps the compiled modules between runs, in `xrio/node-compile-cache` in the user's folder for caches (`~/Library/Caches` on macOS, `XDG_CACHE_HOME` or `~/.cache` elsewhere, and `xrio\NodeCompileCache` in `LOCALAPPDATA` on Windows). `NODE_COMPILE_CACHE` names another folder, and `NODE_DISABLE_COMPILE_CACHE=1` turns the cache off.
