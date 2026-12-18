---
"xrio-ai": patch
---

Xrio no longer warns "Could not look at what a launch's close moved aside" when another Xrio process, starting at the same time, has already removed the directory a closing browser used, which the close had moved aside to remove. The directory was gone, so the warning named nothing left behind. The close now counts such a directory as removed. A close that cannot look at its directory for any other reason still warns.
