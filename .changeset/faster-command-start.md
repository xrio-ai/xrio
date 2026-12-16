---
"xrio-ai": patch
---

`xrio` starts faster. A command line that starts with a command's name, and asks for none of help, the version, the wizard or completions, loads that command and the modules it imports alone, as `xrio batch` and `xrio crawl` import the job command's and `xrio serve` the fetch command's; the others that reach the command line's parsing, which read the whole command tree, load every command, as before, and one refused before it, as `xrio search --wizard=false`, loads none. Node's compile cache keeps the compiled modules between runs, in `xrio/node-compile-cache` in the user's folder for caches (`~/Library/Caches` on macOS, `XDG_CACHE_HOME` or `~/.cache` elsewhere, and `xrio\NodeCompileCache` in `LOCALAPPDATA` on Windows), made only from fully qualified folders. Where `NODE_COMPILE_CACHE` is set and not empty, or `NODE_DISABLE_COMPILE_CACHE` is set at all, even empty, Node's own reading of it holds, and `xrio` writes no cache of its own.
