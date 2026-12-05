// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_webauthn.h"

#include <algorithm>
#include <memory>
#include <optional>
#include <string>

#include "base/supports_user_data.h"
#include "content/public/browser/browser_context.h"
#include "xrio/browser/session_settings.h"

namespace xrio {
namespace {

// When a Windows Session first asked for its capabilities, which every call
// until its answer waits on.
struct FirstCapabilitiesCall final : base::SupportsUserData::Data {
  explicit FirstCapabilitiesCall(base::TimeTicks at) : at(at) {}
  const base::TimeTicks at;
};

const void* const kFirstCapabilitiesCallKey = &kFirstCapabilitiesCallKey;

// Whether the Session presents Windows or Linux; nullopt for a BrowserContext
// that presents no Persona. Admission refuses every other system.
std::optional<bool> PresentsWindows(const content::BrowserContext& context) {
  const SessionSettings* settings = SessionSettings::Get(context);
  if (!settings || !settings->persona) {
    return std::nullopt;
  }
  const std::string& name = settings->persona->operating_system.name;
  if (name == "windows") {
    return true;
  }
  if (name == "linux") {
    return false;
  }
  return std::nullopt;
}

}  // namespace

std::optional<bool> SessionPlatformAuthenticatorAvailable(
    const content::BrowserContext& context) {
  return PresentsWindows(context);
}

std::optional<bool> SessionHybridTransportSupported(
    const content::BrowserContext& context) {
  return PresentsWindows(context);
}

base::TimeDelta SessionCapabilitiesWait(content::BrowserContext& context) {
  const std::optional<bool> windows = PresentsWindows(context);
  if (!windows) {
    return base::TimeDelta();
  }
  const base::TimeTicks now = base::TimeTicks::Now();
  if (!*windows) {
    return std::max(
        SessionSettings::Get(context)->created + kLinuxCapabilitiesAge - now,
        base::TimeDelta());
  }
  auto* first = static_cast<FirstCapabilitiesCall*>(
      context.GetUserData(kFirstCapabilitiesCallKey));
  if (!first) {
    context.SetUserData(kFirstCapabilitiesCallKey,
                        std::make_unique<FirstCapabilitiesCall>(now));
    return kWindowsCapabilitiesDelay;
  }
  return std::max(first->at + kWindowsCapabilitiesDelay - now,
                  base::TimeDelta());
}

}  // namespace xrio
