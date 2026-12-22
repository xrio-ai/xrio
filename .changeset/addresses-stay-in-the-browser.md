---
"xrio-ai": patch
---

Xrio Browser no longer hands a page's address for another program to the system: a `mailto:` link, or an address of any scheme the browser does not load itself, starts no program and opens no prompt, in a Session and in the regular profile, whether the page's script or a click asked for it. Before, an address an administrator's allowlist names went straight to the scheme's program; for any other it did not refuse outright, the browser asked the system which program handles the scheme, then, unless that was the browser itself, started that program for a scheme allowed by default, as `mailto:` is, by an administrator's policy or by a remembered choice, and for most other schemes raised a prompt that no one was there to answer and that kept the tab from taking clicks or keys until it closed.
