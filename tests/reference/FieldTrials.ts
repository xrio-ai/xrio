// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The field-trial state that Chrome's stable configuration gives every
 * Windows and Linux user of one milestone, for the features a page can see,
 * which Xrio Browser presents. Chrome for Testing otherwise runs with
 * Chromium's defaults, so the reference gets this state by switches, and the
 * harness compares like with like. It is chosen again for each milestone.
 */
export const fieldTrialMilestone = 159

/**
 * The hosts on which Chrome denied `unload` handlers, through the permissions
 * policy, before it denied them on every host. Chrome now denies them on the
 * rollout's share of hosts, which each Persona carries and which is every host
 * in this milestone, so the list adds none. A Persona with a smaller share
 * still denies them here. Without one, Xrio Browser takes the rollout's
 * defaults, which deny them on every host too, and so does the reference.
 */
const unloadHosts = [
  "a.com",
  "b.com",
  "c.com",
  "d.com",
  "e.com",
  "f.com",
  "web-platform.test",
  "www1.web-platform.test",
  "127.0.0.1",
  "example.test",
  "www.google.com",
  "www.youtube.com",
  "www.facebook.com",
  "www.pornhub.com",
  "www.xvideos.com",
  "twitter.com",
  "www.wikipedia.org",
  "www.instagram.com",
  "www.reddit.com",
  "www.amazon.com",
  "duckduckgo.com",
  "www.yahoo.com",
  "www.xnxx.com",
  "www.tiktok.com",
  "www.bing.com",
  "www.yahoo.co.jp",
  "weather.com",
  "www.whatsapp.com",
  "dzen.ru",
  "xhamster.com",
  "openai.com",
  "outlook.live.com",
  "www.microsoft.com",
  "microsoftonline.com",
  "www.microsoftonline.com",
  "www.linkedin.com",
  "www.quora.com",
  "www.twitch.tv",
  "www.naver.com",
  "netflix.com",
  "www.netflix.com",
  "www.office.com",
  "vk.com",
  "www.vk.com",
  "www.globo.com",
  "www.aliexpress.com",
  "www.cnn.com",
  "zoom.us",
  "www.zoom.us",
  "www.imdb.com",
  "x.com",
  "www.nytimes.com",
  "onlyfans.com",
  "www.espn.com",
  "www.amazon.co.jp",
  "www.pinterest.com",
  "www.uol.com.br",
  "www.ebay.com",
  "www.marca.com",
  "www.canva.com",
  "www.spotify.com",
  "www.bbc.com",
  "www.paypal.com",
  "www.apple.com"
]

/**
 * A feature parameter's value as `--enable-features` takes it, with the
 * characters it separates by, `%:/.,`, escaped.
 */
export const featureParameter = (value: string) =>
  value.replace(/[%:/.,]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)

/**
 * The features this state turns off: fenced frames; HTTPS-First's balanced
 * mode turning itself on, which Chromium does by default from 159 and Xrio
 * Browser does not, so that a fetch of an HTTP-only site gets no warning
 * page; and the minimum window size for a file picker, under which Chromium
 * suppresses the picker with a console warning, which Chrome's stable
 * configuration turns off for every Windows, macOS and Linux user.
 */
const disabledFeatures: ReadonlyArray<string> = [
  "FencedFrames",
  "HttpsFirstBalancedModeAutoEnable",
  "FileChooserMinWindowSize"
]

/**
 * The features this state turns on or sets: `navigator.globalPrivacyControl`,
 * and `unload` denied on the listed hosts and on the rollout's share of the
 * others.
 */
const enabledFeatures: ReadonlyArray<string> = [
  "GlobalPrivacyControlApi",
  "DeprecateUnload",
  `DeprecateUnloadByAllowList:allowlist/${featureParameter(unloadHosts.join(","))}`,
  "DeprecateUnloadByBucket"
]

/** The switches that give a browser this state: one of each, as Chromium keeps only the last. */
export const fieldTrialSwitches: ReadonlyArray<string> = [
  `--disable-features=${disabledFeatures.join(",")}`,
  `--enable-features=${enabledFeatures.join(",")}`
]
