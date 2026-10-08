// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_settings.h"

#include <utility>

#include "base/check.h"
#include "base/command_line.h"
#include "content/public/browser/browser_context.h"
#include "xrio/common/session_timezone.h"

namespace xrio {
namespace {
constexpr char kSessionSettingsKey[] = "xrio::SessionSettings";
}  // namespace

SessionSettings::SessionSettings(
    Persona persona,
    std::optional<std::string> timezone,
    std::optional<std::vector<std::string>> languages)
    : persona(std::move(persona)),
      timezone(std::move(timezone)),
      languages(std::move(languages)) {}

SessionSettings::~SessionSettings() = default;

const SessionSettings* SessionSettings::Get(
    const content::BrowserContext& context) {
  return static_cast<const SessionSettings*>(
      context.GetUserData(kSessionSettingsKey));
}

void SessionSettings::Attach(content::BrowserContext& context,
                             std::unique_ptr<SessionSettings> settings) {
  CHECK(settings);
  CHECK(!Get(context));
  context.SetUserData(kSessionSettingsKey, std::move(settings));
}

void SessionSettings::AppendTimezoneSwitch(
    const content::BrowserContext& context,
    base::CommandLine& command_line) {
  const auto* settings = Get(context);
  if (settings && settings->timezone) {
    command_line.AppendSwitchASCII(kSessionTimezoneSwitch, *settings->timezone);
  }
}

}  // namespace xrio
