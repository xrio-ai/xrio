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

enum class LinuxFamilyMatch;
class SessionSettings;

// Handles the Xrio domain's commands. Creating a Session's context validates
// its Persona before Chromium creates any context or target, and uses the
// owning DevTools session's existing proxy and disposal path.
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
      std::optional<bool> proxy_carries_udp,
      std::unique_ptr<CreateSessionContextCallback> callback) override;

  // Sets whether a context's navigations ignore Early Hints, for a context
  // that exists (xrio::SetIgnoresEarlyHints).
  content::protocol::Response SetEarlyHintsIgnored(
      const std::string& browser_context_id,
      bool ignored) override;

  // Navigates a page to `url` through `through`, whose request the browser
  // answers with a redirect to `url` (xrio::AnsweredRedirect): by Page.navigate
  // of a DevTools session attached to the page, which answers as it does, with
  // the redirect given to the navigation it starts.
  void NavigateThrough(
      const std::string& target_id,
      const std::string& url,
      const std::string& through,
      std::optional<std::string> referrer,
      std::optional<std::string> referrer_policy,
      std::unique_ptr<NavigateThroughCallback> callback) override;

 private:
  // Creates the context with settings loaded off the UI thread, or refuses
  // the command with the reason they could not be. A Linux Session's
  // context waits for its font set to load.
  void CreateContext(
      std::optional<std::string> proxy_server,
      std::optional<std::string> proxy_bypass_list,
      std::unique_ptr<CreateSessionContextCallback> callback,
      base::expected<std::unique_ptr<SessionSettings>, std::string> settings);
  // Creates a Linux Session's context once its font set has loaded, or
  // refuses it when the set could not be loaded or does not match its
  // system-ui family.
  void CreateLinuxContext(
      std::optional<std::string> proxy_server,
      std::optional<std::string> proxy_bypass_list,
      std::unique_ptr<CreateSessionContextCallback> callback,
      std::unique_ptr<SessionSettings> settings,
      LinuxFamilyMatch system_ui_family);
  void CreateBrowserContext(
      std::optional<std::string> proxy_server,
      std::optional<std::string> proxy_bypass_list,
      std::unique_ptr<CreateSessionContextCallback> callback,
      std::unique_ptr<SessionSettings> settings);

  base::WeakPtrFactory<SessionContextHandler> weak_factory_{this};
};

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_CONTEXT_HANDLER_H_
