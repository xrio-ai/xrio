// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_PERMISSIONS_H_
#define XRIO_BROWSER_SESSION_PERMISSIONS_H_

class PrefService;

namespace xrio {

// Starts a Session without the regular profile's per-site permission rules and
// permission embargoes, whether a page's request or a person's site settings
// made them. Global defaults, other website settings and higher-priority
// providers retain their existing paths, and the Session's own decisions stay
// its own.
void InitializeSessionPermissionPreferences(PrefService& preferences);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_PERMISSIONS_H_
