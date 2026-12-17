# xrio-ai

## 0.2.0

### Minor Changes

- a429a9b: Search answers sooner without a proxy. For most queries on the `bing` backend, the first results page is now read without a browser, by a client of the Engine's own, over one connection the Engine keeps open across Searches, and only up to the end of its results. The per-site interval applies to each such request when one is set, a quick follow-up included. On a Linux server, warm and without a proxy, over 50 varied queries asked one at a time 3 s apart with the default 1 s per-site interval, measured at `c7104e997`, before a quick follow-up lost its exemption from that interval, the 40 Searches answered this way took a median of 275 ms (p95 295 ms), and all 50 a median of 277 ms (p95 742 ms), the rest being read in a browser as the next paragraphs say.

  That client sends a normal desktop Chrome user agent of the installed browser's version, by Abed's choice: "We should send a normal browser user agent". It asks in US English, and the page's URL carries the exit's language and country as Bing's own settings (`setlang`, `cc`), where the Search names none of its own, so that a Search from France still gets Bing's French page. The Engine learns them from the Sessions that serve pages, with none of its own: until a Session has shown them, and where Sessions present the machine rather than a Persona, as on macOS and Windows, Searches are read in a browser, as before. Its TLS handshake and HTTP/2 settings are Node's, not a browser's, which a site can tell.

  It reads a Search that names no language, or an English one; a Search in another language is read in a browser, as before.

  On such a Search, no result has sitelinks, on any query; a result's snippet may quote another passage of its page than the page a browser gets quotes; the questions people also ask may be missing; on a query the classifier doesn't recognize as an answer-box kind, no answer box, as for a weather query in another language, such as `météo Paris`; and the related searches may be missing or empty. Queries the classifier recognizes as asking for a currency's conversion, the weather or a fact, queries that use search syntax, Searches with a country, Searches that want more than 10 results, later results pages, other backends, and Searches through a proxy are read in a browser, as before. A page the site refuses, or that cannot be read clean, is read in a browser within the same Search; after a page that is no results page, as a check the site asks a client to pass, first pages are read in a browser for ten minutes.

  For a first results page read this way, `meta` keeps its types but reads differently:

  - `meta.pages[0].session.id` is the id of the Engine's kept connection, not of a browser Session.
  - `meta.pages[0].session.os` is `windows`, the operating system the client's user agent presents, and there is no `exitCountry`.
  - `meta.pages[0]` has `mode: "http"`, `attempts: 1` and `verdict: "ok"`.
  - `meta.cost.browserMs` counts nothing for that page, and `meta.cost.bytes` counts its body up to where reading stopped.

### Patch Changes

- 145bc30: An Engine that a command starts in the background now writes its log to `engine.log` in its state directory, at the `--log-level` of the command that started it, or warnings by default. The file is made readable by its user alone by its mode, and on Windows as its folder's access list gives, which in the state directory is that user's alone; it is rotated to `engine.log.1` past 5 MB. `xrio serve --log-file <path>` writes the log to a file the same way, and `xrio status` names the file. The log names the sites the Engine fetched from, each URL by its origin alone, and stays on this machine.
- 2f1f097: `xrio` starts faster. A command line that starts with a command's name, and asks for none of help, the version, the wizard or completions, loads that command and the modules it imports alone, as `xrio batch` and `xrio crawl` import the job command's and `xrio serve` the fetch command's; the others that reach the command line's parsing, which read the whole command tree, load every command, as before, and one refused before it, as `xrio search --wizard=false`, loads none. Node's compile cache keeps the compiled modules between runs, in `xrio/node-compile-cache` in the user's folder for caches (`~/Library/Caches` on macOS, `XDG_CACHE_HOME` or `~/.cache` elsewhere, and `xrio\NodeCompileCache` in `LOCALAPPDATA` on Windows), made only from fully qualified folders. Where `NODE_COMPILE_CACHE` is set and not empty, or `NODE_DISABLE_COMPILE_CACHE` is set at all, even empty, Node's own reading of it holds, and `xrio` writes no cache of its own.
- fc4e424: Search is faster when it runs one query after another without a proxy: with Xrio Browser, each search backend keeps the Session that read its first results page for its next Searches, so that the next Search can reuse its connection while that is still open. The per-site interval applies to every request when one is set, a quick follow-up Search included: its first results page waits for the interval since the site's last request began, as any request does, with no exemption. Searches that run side by side keep every per-site limit. Searches through a proxy are unchanged: each first results page takes a Fresh Session, with a sticky proxy session and an Exit IP check of its own, which the proxy may answer with an earlier Session's Exit IP. The Session's cookies and cache, and the storage of the results page's origin, are cleared before each page. The browser's record of each host's transport security (HSTS) carries over, as in any returning browser. A Session is renewed after a page that is refused, degraded or redirected, for another country, after 30 Searches and after 5 minutes. A Search that runs while another holds the Session takes a Fresh Session, as before.
- fd7957f: The Engine no longer stops serving every request after one page's WebRTC leaves the browser's network service stuck. Its browser check now also asks the network service, which loads every Session's pages. When the service does not answer within `--browser-answer-timeout-ms`, the browser is replaced and its open Sessions fail, as for a browser that stops answering. Before, the browser answered every check, while each request waited out its time and failed as a timeout of the site's.

  A request whose page gets no answer at all now asks the browser's network service at once, which has 5 seconds to answer, or longer while a long message from the browser is still arriving. When the service does not answer, the request fails with an `internal` error that says the Engine's browser stopped loading pages, instead of a timeout of the site's, and the browser is replaced, so the next request starts on a new one. When it answers, the site's timeout stands.

  `xrio status`, and `GET /v1/engine` as `lastBrowserCheck`, now say when the last browser check ran, which browser it checked and what it found.

  On macOS, the Relay no longer refuses some of the browser's own connections when it could not read all of the Engine's sockets in one try: it makes up to three reads in total, and refuses as before when none is whole.
- a429a9b: `xrio` starts sooner again. A command reads its settings without loading the Engine's runtime, the Engine, its Fetcher and Session Pool and the content package, which every command loaded before it ran: `xrio search` against a running Engine now loads 666 modules where it loaded 1,059. On a Linux server, with a warm Engine, a search's time from the command's start to its own first step, as its trace shows it, fell from a median of 134 ms to 114 ms. A command given a Proxy Source loads the Session Pool to check it, as before.
- 2a4f185: Xrio Browser no longer stops loading every Session's pages after a proxy resets the connection that carries one page's WebRTC UDP, as the Relay's refusal of a connection does. The browser reported that reset as one datagram's error, so WebRTC read the socket again at once, forever, on the thread that loads every Session's pages. The socket now reports such an end as closed, and WebRTC stops reading it.

## 0.1.1

### Patch Changes

- b27872a: `xrio browser install` and `xrio browser update` say what a Linux system lacks. Where the `xz` command is missing, they stop before downloading and name the package that provides it. Where Xrio Browser cannot start for missing shared libraries, they name each one, give the `apt-get` line that installs them, and point servers to the Docker image. A failed install says it kept the build `xrio` ran only where there was one.

## 0.1.0

### Minor Changes

- df52082: The first release of Xrio, for Linux x64 and macOS arm64. The `xrio` command runs the Engine, which fetches pages, searches the web, and maps and crawls sites in Xrio Browser 159.0.8154.59, the build `xrio browser install` installs. The Engine is reached through the command, its REST API, the TypeScript SDK `xrio-sdk` and the Python SDK `xrio`, and `xrio-contract` holds the schemas they share. The Engine reads the list of Xrio Browser releases once a day and warns while it names a newer security build; `--release-check false` turns that off.

### Patch Changes

- a88af0d: On macOS, a Session's first path over a canvas no longer stalls about 100 ms only when no other Session drew over a canvas of that format first, a difference by which one Session could tell whether another had.
