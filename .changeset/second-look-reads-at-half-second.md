---
"xrio-ai": patch
---

With `completeReadsInAuto` set to `{ at: "bodyEndAndHalfSecond", level }`, the second look now reads the page's HTML about 500 ms after the page's main document arrives on every page not yet returned, also while the decision at the document's arrival is still being made, as the second look's score was measured. Before, a page whose first decision took longer than 500 ms got no second look and went to the browser: in a live run on 2026-12-24, 85 of 1,247 Fetches (6.8%, 95% interval 5.6% to 8.4%). Such a page's second look now decides once the first decision has ended, which on those Fetches came a median of 725 ms after the document arrived, and at most 1,331 ms. A page the first decision returns after 500 ms leaves that read unused. The switch stays off by default.
