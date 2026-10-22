// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_SITE_SETTINGS_H_
#define XRIO_BROWSER_SESSION_SITE_SETTINGS_H_

class PrefService;

namespace xrio {

// Starts a Session without the regular profile's site settings, the per-site
// entries of every type Chromium registers: its permission rules and
// embargoes, its other site settings, such as cookies, scripts and pop-ups,
// and what the browser recorded about each site, such as its engagement and
// certificate error decisions. Global defaults and higher-priority providers
// retain their existing paths, and the Session's own settings stay its own.
void InitializeSessionSiteSettings(PrefService& preferences);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_SITE_SETTINGS_H_
