// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_EXTERNAL_PROTOCOL_H_
#define XRIO_BROWSER_EXTERNAL_PROTOCOL_H_

namespace xrio {

// What becomes of a page's address of a scheme the browser does not load
// itself, such as mailto:, once Chromium has not refused it outright.
enum class ExternalAddressStep {
  // Chromium's own step: ask the system which program handles the scheme,
  // then start it, or first show a prompt. NextExternalAddressStep never
  // returns it; it names the code a caller keeps for it.
  kAskSystem,
  // Go on as a launch. The launch starts no program (HandsAddressToSystem),
  // and still closes a tab opened for the address alone, so that window ends
  // closed as after a launch, though sooner, since no question to the system
  // comes first.
  kLaunch,
  // Refuse the address, with no prompt.
  kRefuse,
};

// The step for an address that Chromium would launch without asking anyone
// (`allowed` is true: allowed by default, as mailto: is, by policy or by a
// remembered choice) or only after a person accepts its prompt. The system is
// asked nothing and no prompt is shown, for any scheme: in a browser that an
// agent drives, nobody answers the prompt, and while it stands its tab takes
// no input, so any page could stop the tab from taking clicks or keys.
ExternalAddressStep NextExternalAddressStep(bool allowed);

// Whether a launch hands the address to the system's program for its scheme.
// It never does: a page's address starts no program outside the browser,
// however it reached the launch.
bool HandsAddressToSystem();

}  // namespace xrio

#endif  // XRIO_BROWSER_EXTERNAL_PROTOCOL_H_
