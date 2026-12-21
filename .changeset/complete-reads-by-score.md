---
"xrio-ai": minor
---

With `completeReadsInAuto`, `auto` returns a page before the browser's read of it only when a score fitted on pairs of reads of real pages is confident that the early read holds the page. The score reads the served document, the page's requests and, at reads of the page's DOM at fixed moments after the document arrives, the DOM. Measured on 2026-12-21 on 3,402 pages of 1,240 sites it was not fitted on, 99.28% of the reads it returned early held at least half of a browser's read of the same page (95% interval 98.58% to 99.63%), and it returned 32.6% of reads early. With the switch on, the Engine reads the page at those fixed moments to decide, which is the switch's cost. The switch stays off by default, returns nothing early through a Proxy Source, and can still return a page whose text arrives late with nothing pending, about 1 in 140 early answers.
