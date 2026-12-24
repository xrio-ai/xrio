---
"xrio-ai": patch
---

With `completeReadsInAuto` set to `{ at: "bodyEndAndHalfSecond", level }`, the second look now reads the page's HTML about 500 ms after the page's main document arrives on every page not yet returned, also while the decision at the document's arrival is still being made, as the second look's score was measured. Before, a page that decision left to the second look only after 500 ms got no second look and went to the browser: in a live run on 2026-12-24, 82 of 1,247 Fetches (6.6%, 95% interval 5.3% to 8.1%). Such a page's second look now decides once that decision has ended, which on those 82 Fetches came a median of 725 ms after the document arrived, and at most 1,331 ms. A page that decision returns after 500 ms leaves the read unused: at most 3 more of those Fetches (0.24%, 0.08% to 0.70%). The browser's read of the page still comes first where it asks for the page's DOM before or during that read. The switch stays off by default.
