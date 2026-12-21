---
"xrio-ai": patch
---

On Windows, a file downloaded in the browser's own profile, outside any Session, is saved whole. The download folder in that profile's settings was written with a `/` in its path, which Chromium on Windows refused when it moved the download's file to its name, so every such download ended interrupted and its file was removed. The folder is now written as a Windows path. A Session's downloads, whose folder the browser sets itself, are unchanged.
