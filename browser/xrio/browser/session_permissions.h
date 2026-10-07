// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_PERMISSIONS_H_
#define XRIO_BROWSER_SESSION_PERMISSIONS_H_

class PrefService;

namespace xrio {

// Starts a Session without the regular profile's per-site notification rules.
// Global defaults and higher-priority providers retain their existing paths.
void InitializeSessionNotificationPreferences(PrefService& preferences);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_PERMISSIONS_H_
