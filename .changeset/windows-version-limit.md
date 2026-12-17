---
"xrio-ai": patch
---

On Windows, `xrio browser update` gives a browser a setting names 30 seconds, up from 10, to say its version, since reading it there starts the browser. A slow Windows machine no longer refuses a working browser as one that does not say its version; a browser that hangs is refused after 30 seconds. On Linux and macOS, where the version is asked without starting the browser, the limit stays 10 seconds.
