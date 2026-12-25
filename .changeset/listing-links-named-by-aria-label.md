---
"xrio-ai": patch
---

A Fetch's main content now finds a listing whose items link through a picture that shows no text and is named by its `aria-label`, with each item's title written beside it as plain text. Before, such a listing was not found, so a main content picked from one of its items was given without the other items. Such a link now counts as an item's title link when it stands outside any paragraph.
