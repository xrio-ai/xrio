---
"xrio-ai": patch
---

Three fixes to how a page's content and its Verdict are read:

- In a browser Mode, the text of a `<noscript>`, such as a notice asking the reader to turn on JavaScript, no longer counts as content the page shows beside a modal dialog. A browser that runs the page's scripts shows none of it, but a long enough notice could make Xrio take the page hidden behind a sign-up dialog for nothing, and return the page's menu as its main content with the outcome `found`.
- A short notice that asks its visitor to click a button to continue is now read as one when its first words end in markup before the comma, as in "<strong>To continue</strong>, please click Next.", in English, German, French and Spanish. A site that sent the Fetch on to such a notice in place of the page asked for had it read `ok`, and the Fetch returned the notice instead of trying again.
- What a closed `<details>` folds no longer counts as text the page shows when its Verdict reads the page's main content, however the search for that content rearranges the page. A Fetch sent on by the site to a short help page whose folded answer said to click the button below to continue, with a button outside the page's menus, header, footer and side panels, read `blocked`.
