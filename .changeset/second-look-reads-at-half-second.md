---
"xrio-ai": patch
---

With `--complete-reads-in-auto` at `high`, `balanced` or `eager`, the second look now reads the page's HTML about 500 ms after the page's main document arrives on every page not yet returned that is still open to an early answer, also while the decision at the document's arrival is still being made, as the second look's score was measured. Before, a page that decision left to the second look only after 500 ms got no second look and went to the browser: in a live run on 2026-12-24, 82 of 1,375 Fetches (6.0%, 95% interval 4.8% to 7.3%). Such a page's second look now decides once that decision has ended, unless the browser's read comes first. A page that decision returns, or ends otherwise, after 500 ms leaves the read unused: at most 10 more of those Fetches (0.73%, 0.40% to 1.33%). The browser's read of the page still comes first where it asks for the page's DOM before or during that read. The switch stays off by default.
