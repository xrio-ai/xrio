// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_DIRECT_LAUNCH_SCHEME_H_
#define XRIO_BROWSER_DIRECT_LAUNCH_SCHEME_H_

#include "content/public/browser/web_contents.h"
#include "url/gurl.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/direct_launch_scheme.h"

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

// Whether `url`, sent by a document of a page of `web_contents`, is an
// address of the direct-launch scheme that page's renderer registers in place
// of the build's: google-chrome:, for a page of a context that presents a
// Persona. That renderer refuses such an address before it sends anything,
// so one that arrives comes from a compromised renderer, or from a server's
// redirect of the page's own navigation, which the browser checks with the
// page's document as its initiator. Either way the browser ends that
// renderer, as Chromium does for the build's own scheme and Chrome for
// google-chrome:, whatever follows the scheme. The renderer registers the
// scheme only while Chrome's feature for it is on, so the caller checks that
// feature too.
inline bool IsRefusedByPageRenderer(content::WebContents* web_contents,
                                    const GURL& url) {
  return !HasBuildDirectLaunchScheme(web_contents) &&
         url.SchemeIs(kGoogleChromeDirectLaunchScheme);
}

}  // namespace xrio

#endif  // XRIO_BROWSER_DIRECT_LAUNCH_SCHEME_H_
