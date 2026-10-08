// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_SETTINGS_H_
#define XRIO_BROWSER_SESSION_SETTINGS_H_

#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/supports_user_data.h"
#include "content/common/content_export.h"
#include "xrio/common/persona.h"

namespace base {
class CommandLine;
}

namespace content {
class BrowserContext;
}

namespace xrio {

// Accepted settings belong to their BrowserContext and disappear with it.
class CONTENT_EXPORT SessionSettings final
    : public base::SupportsUserData::Data {
 public:
  // Takes the decoded Persona and the Session's optional locale settings.
  SessionSettings(Persona persona,
                  std::optional<std::string> timezone,
                  std::optional<std::vector<std::string>> languages);
  ~SessionSettings() override;

  // Returns null for contexts created without Session settings.
  static const SessionSettings* Get(const content::BrowserContext& context);

  // Attaches settings once, before returning the context to its caller.
  static void Attach(content::BrowserContext& context,
                     std::unique_ptr<SessionSettings> settings);

  // Sends only the assigned zone to a renderer owned by this context.
  static void AppendTimezoneSwitch(const content::BrowserContext& context,
                                   base::CommandLine& command_line);

  const Persona persona;
  const std::optional<std::string> timezone;
  const std::optional<std::vector<std::string>> languages;
};

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_SETTINGS_H_
