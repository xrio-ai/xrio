---
"xrio-ai": patch
---

A Search that names no backend now asks its other backend for its first results page at the same time as the first backend, instead of after a short wait, where that page can be read without a browser and the first backend's results page for the query needs nothing only a browser shows. The first results page that passes the Search's checks still answers, and the other request is stopped. Where the first backend answers within that wait, a Search may now also send a request to the other backend. More Searches may be answered by the other backend, whose results page read without a browser can show fewer fields, such as site names or related searches.
