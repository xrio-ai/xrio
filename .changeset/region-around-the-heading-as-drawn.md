---
"xrio-ai": patch
---

The part of a page around the page's own heading, which a Fetch's main content gives beside a short block found under it in the Modes that run a browser, now leaves out what the browser does not draw there: text a stylesheet hides with `display: none` or `visibility: hidden`, on the element or one around it, as a notice hidden by a class, is no longer given with that part. The browser is asked what it drew only of a page where that part may be given, once its main content is found, so that other pages are read as before. Where the browser cannot say, as when the page has gone on to another document, its layout is too large to read, or its HTML does not parse back into the page the browser drew, the block found is given alone, as before that part was given. Text the page moves off the screen, clips, makes transparent or folds by `content-visibility` is still given with that part.
