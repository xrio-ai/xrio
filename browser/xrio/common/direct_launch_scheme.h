// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_DIRECT_LAUNCH_SCHEME_H_
#define XRIO_COMMON_DIRECT_LAUNCH_SCHEME_H_

#include "xrio/common/session_platform.h"

namespace xrio {

inline constexpr char kGoogleChromeDirectLaunchScheme[] = "google-chrome";
inline constexpr char kChromiumDirectLaunchScheme[] = "chromium";

// The scheme a renderer registers as the browser's own direct-launch scheme,
// whose addresses a page may not navigate to. Chrome registers google-chrome:
// and a build without Chrome's branding chromium:. A renderer of a context
// that presents a Persona, whose brand lists name Google Chrome, registers
// Chrome's; any other renderer, whose brand lists are Chromium's own, keeps
// Chromium's. Both follow from the same switch, so the scheme always agrees
// with the brand lists the page reads. The browser's own check of a
// navigation to the scheme follows the same condition
// (xrio/browser/direct_launch_scheme.h), and the two must stay one.
inline const char* DirectLaunchScheme() {
  return GetSessionPlatform() ? kGoogleChromeDirectLaunchScheme
                              : kChromiumDirectLaunchScheme;
}

}  // namespace xrio

#endif  // XRIO_COMMON_DIRECT_LAUNCH_SCHEME_H_
