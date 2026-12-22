---
"xrio-ai": patch
---

A Fetch now gives a document the page goes on to while it waits on the page's network a wait of its own. A page whose script loads another document during that wait, as a check page that loads its own address again does, had the new document given only what was left of the first one's wait: one that answered late in it was read before it had loaded, or at once once it had, before the data an app draws its content from came, and came back `ok` with only its frame. Such a document is now given time of its own to load, until 5 seconds from its first read or a quarter of the page's time left, whichever comes first, and then, once loaded, waited on until its network is idle within bounds set the same way from then, as the first document is. Neither wait ends sooner than it did before. A page that does not replace its document is waited on as before.
