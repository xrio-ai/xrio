---
"xrio-ai": patch
---

A Search that names no backend answers sooner where the first backend the Engine tries keeps sending it to the other. When two such Searches in a row are tried once more on the other backend, as one is when the first backend's site refuses it or its results page can't be read or doesn't answer the query, Searches that name no backend start on the other backend for ten minutes, then on the first again. Meanwhile the first backend is still their second try: a Search the other backend ends without results, for any reason but an error of the Engine's own, is tried there while it has time left. A Search that fell only because its site's limits held its page, as an interval set between a site's requests can, doesn't count toward a hold. A Search whose request or whose Engine's settings name a backend is never held, and doesn't count toward a hold. `meta.backend` names the backend that answered, as before.
