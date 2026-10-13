// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_CONTEXT_HANDLER_H_
#define XRIO_BROWSER_SESSION_CONTEXT_HANDLER_H_

#include <memory>
#include <optional>
#include <string>

#include "base/memory/weak_ptr.h"
#include "base/types/expected.h"
#include "content/browser/devtools/protocol/devtools_domain_handler.h"
#include "content/browser/devtools/protocol/xrio.h"

namespace xrio {

class SessionSettings;

// Validates the Persona before Chromium creates any context or target.
// Uses the owning DevTools session's existing proxy and disposal path.
class SessionContextHandler final
    : public content::protocol::DevToolsDomainHandler,
      public content::protocol::Xrio::Backend {
 public:
  SessionContextHandler();
  ~SessionContextHandler() override;

  // Wires Xrio while Chromium's handler retains Target ownership.
  void Wire(content::protocol::UberDispatcher* dispatcher) override;

  // Decodes and attaches immutable settings before exposing the new context.
  void CreateSessionContext(
      std::unique_ptr<content::protocol::DictionaryValue> persona,
      std::optional<std::string> proxy_server,
      std::optional<std::string> proxy_bypass_list,
      std::optional<std::string> timezone,
      std::unique_ptr<content::protocol::Array<std::string>> languages,
      std::unique_ptr<CreateSessionContextCallback> callback) override;

 private:
  // Creates the context with settings loaded off the UI thread, or refuses
  // the command with the reason they could not be.
  void CreateContext(
      std::optional<std::string> proxy_server,
      std::optional<std::string> proxy_bypass_list,
      std::unique_ptr<CreateSessionContextCallback> callback,
      base::expected<std::unique_ptr<SessionSettings>, std::string> settings);

  base::WeakPtrFactory<SessionContextHandler> weak_factory_{this};
};

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_CONTEXT_HANDLER_H_
