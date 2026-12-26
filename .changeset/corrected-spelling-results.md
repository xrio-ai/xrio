---
"xrio-ai": patch
---

A Search whose query is misspelled now returns the results the search engine shows for the corrected spelling, as a person typing that query sees them, instead of ending `Blocked`, where the engine's page says it shows results for that spelling and offers the query asked alone. The results are judged against the corrected query only when it is a spelling of the query asked: the same characters besides letters, digits and punctuation among them, and words that match in order, each the same, a slip of at most two letters and no more than a third of the word, or one word written as two. A page that names no correction, or names a query that is not a spelling of the one asked, as a shortened one, is judged as before.
