---
"xrio-ai": patch
"xrio-contract": patch
---

A Search that names no backend no longer waits for its first backend to fail before it asks the other. Where the other backend's first results page can be read without a browser, the Search asks it beside the first once the first has not answered within a short wait, or at once when the first has to load its page in a Session. Whichever backend first returns a results page that passes the Search's checks answers, and the other's request is stopped. The other backend's page is loaded in a browser only when the first backend fails, as before. A Search that names its backend, or whose Engine settings name one, still asks that backend alone. A Search's `meta.cost` counts the requests that had ended when it answered: one stopped because the other backend answered first counts nothing.
