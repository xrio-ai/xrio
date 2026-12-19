---
"xrio-ai": patch
---

A Search that names no backend now asks its other backend for its first results page at the same time as the first backend, where that page can be read without a browser, instead of after a short wait. The first results page that passes the Search's checks still answers, and the other request is stopped. Where the first backend used to answer within that wait, each such Search now also sends one request to the other backend.
