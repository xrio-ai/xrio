---
"xrio-ai": patch
---

On Windows, `xrio browser update` gives a browser a setting names 30 seconds, up from 10, to start and say its version, since reading it there starts the browser. It now accepts a browser that says its version within 30 seconds, where a slow Windows machine took past 10, and refuses one that has not said it by then; closing the browser after it has said it can take some seconds more before the command goes on. On Linux and macOS, where the version is asked without starting the browser, the limit stays 10 seconds.
