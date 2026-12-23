---
"xrio-ai": patch
---

The Docker image now runs Node.js 26.15.1, the newest 26.15 release, in place of 26.13.1, and the source bundle published with the image carries Node.js 26.15.1's source. Xrio runs the same on both versions. The one difference a user could see, the reason given when the state directory cannot be made on a read-only file system, already reads the same on every Node version.
