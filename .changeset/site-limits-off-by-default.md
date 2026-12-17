---
"xrio-ai": minor
---

**The per-Site rate limits are now off by default.** Unless you set a limit, the Engine leaves no time between the starts of a Site's requests, puts no cap on how many run at once, and holds a Site after errors for no time. Before, each Site had at most 2 requests in flight, 1 second between starts, and a backoff of 1 second after an error, doubled for each further error in a row, up to 60 seconds. The change applies to Search, Fetch, Map, Crawl and Batch alike.

To keep the old limits, set all three. Use the flags:

```sh
xrio serve --site-max-in-flight 2 --site-interval-ms 1000 --site-backoff-ms 1000
```

or the variables `XRIO_SITE_MAX_IN_FLIGHT=2`, `XRIO_SITE_INTERVAL_MS=1000` and `XRIO_SITE_BACKOFF_MS=1000`, or your own config file, `~/.config/xrio/xrio.yaml` on Linux, or one named with `--config` (an `xrio.yaml` that is only found in the working directory may not set these keys):

```yaml
siteLimits:
  maxInFlight: 2
  intervalMs: 1000
  backoffMs: 1000
```

`--site-max-backoff-ms` still caps a backoff at 60 seconds by default, once `--site-backoff-ms` is set. Following `Retry-After` stays opt-in. Map and Crawl still obey robots.txt by default, and `--ignore-robots-txt` still turns that off.
