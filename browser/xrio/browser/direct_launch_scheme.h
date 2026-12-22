// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_DIRECT_LAUNCH_SCHEME_H_
#define XRIO_BROWSER_DIRECT_LAUNCH_SCHEME_H_

#include "content/public/browser/web_contents.h"
#include "xrio/browser/session_settings.h"

namespace xrio {

// Whether a page of `web_contents` has the build's own direct-launch scheme,
// chromium:, which Chromium's browser checks a navigation against: an address
// of that scheme from a page is one the page's renderer should have refused,
// so Chromium ends that renderer as compromised. A page of a context that
// presents a Persona has Google Chrome's scheme, google-chrome:, which its
// renderer registers instead (xrio/common/direct_launch_scheme.h), so a
// chromium: address from it is one more scheme the browser does not load
// itself.
//
// This and the renderer's decision must stay one condition: the renderer
// reads the switch SessionSettings::AppendPlatformSwitch gives exactly the
// renderers of a context that presents a Persona, and this reads the same
// presented Persona. Were they to differ, a page's chromium: address would
// end its own renderer (tests/parity/DirectLaunchScheme.test.ts).
inline bool HasBuildDirectLaunchScheme(content::WebContents* web_contents) {
  return !web_contents || !SessionSettings::GetPresentedPersona(
                              *web_contents->GetBrowserContext());
}

}  // namespace xrio

#endif  // XRIO_BROWSER_DIRECT_LAUNCH_SCHEME_H_
