---
"xrio-ai": patch
---

A Search whose query is misspelled now returns the results the search engine shows for the corrected spelling, as a person typing that query sees them, where the engine's page names the correction, instead of ending `Blocked`. The results are judged against the corrected query only when it is a spelling of the query asked: as many words, each the same or a slip of at most two letters, and no more than a third of the word. A page that names no correction, or names a query that is not a spelling of the one asked, as a shortened one, is judged as before.
