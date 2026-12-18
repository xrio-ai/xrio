# Network requests and updates

## Browser security checks

By default, the Engine checks Xrio Browser's public release list and warns you when a newer security build is available. It checks at most once a day for each release list and state directory. The request uses your machine's own connection, so the server hosting the list sees your machine's IP address, even when you use a proxy for pages.

Use `--release-check false` to turn off this check. See [Configuration](https://xrio.com/docs/configuration#the-release-check).

## IP address lookup

To learn the IP address websites see (the Exit IP), a Session asks [ip.xrio.com](https://ip.xrio.com) over the same connection route it uses for pages. The endpoint sees that IP address and details the browser presents, including its user agent and languages. Use `--echo-endpoint` to choose another endpoint.

- **With a proxy**, each Session checks through its own proxy.
- **Without a proxy**, a Session reuses an Exit IP learned without a proxy in the last hour. It checks when no recent address is available, including on the first Session or after an unsuccessful lookup. Use `--direct-exit-ip-max-age-ms` to change that interval in milliseconds. Set it to `0` to check every time.

The release check and IP lookup send no page URLs or search queries from your work.

## Updating Xrio

For an installation made with the install script or `npm install -g`, run `xrio update`. The command asks [the npm registry](https://registry.npmjs.org/) for the latest `xrio-ai` release's manifest. If the release is newer, it downloads the package to see which build of Xrio Browser it requires.

- `xrio update --check` makes the same checks and reports what's available without installing it.
- `xrio update` checks that your Node version can run the new release before it stops the Engine, installs the package with npm and installs the matching browser.
- `xrio update --browser-only` installs the browser for your current release without reading the npm registry.
