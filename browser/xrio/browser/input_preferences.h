// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_INPUT_PREFERENCES_H_
#define XRIO_BROWSER_INPUT_PREFERENCES_H_

namespace blink::web_pref {
struct WebPreferences;
}

namespace xrio {

// Gives a headless desktop its mouse capability when the host has no input
// devices. Call only in headless mode; explicit device preferences are preserved.
void ApplyHeadlessDesktopInput(blink::web_pref::WebPreferences& preferences);

}  // namespace xrio

#endif  // XRIO_BROWSER_INPUT_PREFERENCES_H_
