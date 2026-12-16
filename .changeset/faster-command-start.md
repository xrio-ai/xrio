---
"xrio-ai": patch
---

`xrio` starts faster. A command line that starts with a command's name, and asks for none of help, the version, the wizard or completions, loads that command's modules alone; the others, which read the whole command tree, load every command, as before. Node's compile cache keeps the compiled modules between runs, in `xrio/node-compile-cache` in the user's folder for caches (`~/Library/Caches` on macOS, `XDG_CACHE_HOME` or `~/.cache` elsewhere, and `xrio\NodeCompileCache` in `LOCALAPPDATA` on Windows), made only from fully qualified folders. Where `NODE_COMPILE_CACHE` or `NODE_DISABLE_COMPILE_CACHE` is set, Node's own reading of it holds, and `xrio` writes no cache of its own.
