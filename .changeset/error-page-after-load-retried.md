---
"xrio-ai": patch
---

A page fetched in a browser Mode that loads and then sends itself, by its script, to an address the browser cannot load now ends its attempt as a page that could not be loaded, so the Retry Rules can try it again. The browser shows its own error page in such a page's place. When the page's first navigation ended on that error page, the Fetch failed with `Internal`, which no Retry Rule acts on, so the page was not tried again. This happens, for example, when a proxy opens no tunnel to the address the page goes on to. Now the attempt's Verdict is `error`. By default its rule takes a new Session on another exit, when Sessions leave through a Proxy Source. A Fetch that ends with such an attempt ends with `NavigationFailed` and that address's network error, such as `ERR_TUNNEL_CONNECTION_FAILED`. A page that went on to such an address later, while it was being read, already ended its attempt this way.
