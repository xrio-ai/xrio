---
"xrio-ai": patch
---

A Search's first results page read without a browser no longer carries the exit's language in its URL when the Search names no language: it asks with the exit's country, when it is known, and a language only where the Search names one, as a browser's request for the page does. With the exit's language in the URL, a site could send that request a smaller page, with no related searches and often with results about something other than the query, so that the Search fell back to a slower browser. The site now chooses the page's language for such a Search, which the Engine's client asks in US English. Wherever Sessions present the machine, as on macOS and Windows, a Session no longer reads the browser's own languages for this, so a Session whose check learned its Exit IP is enough for the next Search to read its first page without a browser.
