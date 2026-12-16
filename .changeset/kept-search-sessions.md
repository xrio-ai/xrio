---
"xrio-ai": patch
---

Search is faster when it runs one query after another: with Xrio Browser, each search backend keeps the Session that read its first results page for its next Searches, so that the next page goes out on a connection already open. Its cookies, cache and the results page's storage are cleared before each page. The browser's record of each host's transport security (HSTS) carries over, as in any returning browser. A Session is renewed after a page that is refused, degraded or redirected, for another country, after 30 Searches and after 5 minutes. A Search that runs while another holds the Session takes a Fresh Session, as before.
