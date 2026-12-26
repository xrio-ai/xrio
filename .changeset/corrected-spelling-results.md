---
"xrio-ai": patch
---

A Search whose query is misspelled now judges the results the search engine shows for the corrected spelling against that spelling, as a person typing that query reads them, where the engine's page says it shows results for that spelling and offers the query asked alone. Such results pass the same checks as any Search's and are returned when they do, instead of ending `Blocked` as results that are not about the query asked; a page with too few results, or that fails another check, still ends `Blocked`. The results are judged against the corrected query only when it is a spelling of the query asked: the same characters besides letters, digits and punctuation among them, and words that match in order, each the same, a slip of at most two letters and no more than a third of the word, or a word of letters alone written as two. A page that names no correction, or names a query that is not a spelling of the one asked, as a shortened one, is judged as before.
