---
"xrio-ai": patch
---

Xrio Browser no longer hands a page's address for another program to the system: a `mailto:` link, or an address of any scheme the browser does not load itself, starts no program and opens no prompt, in a Session and in the regular profile, whether the page's script or a click asked for it. Before, a `mailto:` address went to the system's mail program, and any other scheme raised a prompt that no one was there to answer and that kept the tab from taking clicks or keys until it closed. A page reads what Chrome shows on a machine with no program for the scheme.
