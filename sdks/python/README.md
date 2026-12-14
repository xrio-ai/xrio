# xrio

A client of the Xrio Engine's REST API, for Python 3.10 and later: Fetch, a Fetch of several URLs, Search, Map, Batch and Crawl jobs with their pages and events, the Engine's health, and the read and reset of a Site's Playbook, what the Engine has learned works there, with the same options, results and errors as every other interface of Xrio.

The full documentation is at https://xrio.com/docs.

```python
from xrio import Xrio

with Xrio("http://127.0.0.1:41231") as xrio:
    page = xrio.fetch("https://example.com/", formats=["markdown", "links"])
    print(page.data.markdown)
```

`AsyncXrio` has the same methods, awaited, and its `job_events` and `job_pages` are read with `async for`. An Engine on another machine needs its `api_key`. Without one, for a `base_url` whose host is a loopback address, such as `127.0.0.1`, not a name, a client reads the key of the Engine on this machine from its key file, `engine.key` in its state directory. Either key is held to the one form of an Engine's key, 32 bytes in base64url without padding, before anything is sent.

Licensed under the [MIT License](LICENSE).
