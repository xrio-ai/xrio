---
"xrio-ai": patch
---

`xrio browser install` and `xrio browser update` on Windows no longer leave the unpacked folder of a build they refuse, `.installing-<hex>` in the browser directory, behind when another program, such as a virus scanner, briefly holds a file in it. The install's removal of that folder, and of its download, now waits out such a hold for up to 10 seconds, as its rename of the folder already did, where before it gave up at once with a warning naming the folder for the user to delete. A stopped install still ends at once.
