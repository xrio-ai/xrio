---
"xrio-ai": patch
---

With an OpenTelemetry export (`--otlp-endpoint`), the spans of a Search's first results page read without a browser are renamed, since that page can now go through a proxy too: `Searcher.readDirect` is now `Searcher.readWithoutBrowser`, `Searcher.directPageOf` is now `Searcher.pageWithoutBrowserOf`, and `Searcher.directPages` is now `Searcher.pagesWithoutBrowser`. The "A results page was degraded" log line gives such a page's `ask` as `withoutBrowser` where it gave `direct`. A dashboard or alert that filters on the old names needs the new ones. Nothing else changes.
