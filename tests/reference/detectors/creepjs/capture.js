// SPDX-License-Identifier: AGPL-3.0-only
// Posts CreepJS's verdict, its headless and stealth flags and its lies, once
// the application has computed them, to the harness's fixture.
;(() => {
  const deadline = Date.now() + 60000
  const post = (body) =>
    fetch(`/detectors${location.search}&detector=creepjs`, { method: "POST", body: JSON.stringify(body) })
  const poll = () => {
    if (window.Fingerprint && window.Creep) {
      post({ headless: window.Fingerprint.headless, lies: window.Fingerprint.lies })
    } else if (Date.now() < deadline) setTimeout(poll, 50)
    else post({ error: "CreepJS computed no fingerprint in a minute" })
  }
  poll()
})()
