// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_context_handler.h"

#include <utility>
#include <vector>

#include "base/check.h"
#include "base/strings/strcat.h"
#include "base/values.h"
#include "components/version_info/version_info.h"
#include "content/browser/devtools/devtools_session.h"
#include "content/browser/devtools/protocol/browser_handler.h"
#include "content/browser/devtools/protocol/target_handler.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/persona.h"
#include "xrio/common/session_timezone_validation.h"

namespace xrio {
namespace {
using content::protocol::Response;

class ContextCreated final
    : public content::protocol::Target::Backend::CreateBrowserContextCallback {
 public:
  ContextCreated(
      std::unique_ptr<SessionSettings> settings,
      std::unique_ptr<SessionContextHandler::CreateSessionContextCallback>
          callback)
      : settings_(std::move(settings)), callback_(std::move(callback)) {}

  void sendSuccess(const std::string& context_id) override {
    content::BrowserContext* context = nullptr;
    const Response response =
        content::protocol::BrowserHandler::FindBrowserContext(context_id,
                                                              &context);
    // The native creator completes synchronously while its context is owned
    // by the delegate. Lookup is a programmer invariant in this pinned build.
    CHECK(response.IsSuccess());
    CHECK(context);
    SessionSettings::Attach(*context, std::move(settings_));
    callback_->sendSuccess(context_id);
  }

  void sendFailure(const Response& response) override {
    callback_->sendFailure(response);
  }

  void fallThrough() override { callback_->fallThrough(); }

 private:
  std::unique_ptr<SessionSettings> settings_;
  std::unique_ptr<SessionContextHandler::CreateSessionContextCallback>
      callback_;
};
}  // namespace

SessionContextHandler::SessionContextHandler()
    : DevToolsDomainHandler(content::protocol::Xrio::Metainfo::domainName) {}

SessionContextHandler::~SessionContextHandler() = default;

void SessionContextHandler::Wire(
    content::protocol::UberDispatcher* dispatcher) {
  content::protocol::Xrio::Dispatcher::wire(dispatcher, this);
}

void SessionContextHandler::CreateSessionContext(
    std::unique_ptr<content::protocol::DictionaryValue> persona,
    std::optional<std::string> proxy_server,
    std::optional<std::string> proxy_bypass_list,
    std::optional<std::string> timezone,
    std::unique_ptr<content::protocol::Array<std::string>> languages,
    std::unique_ptr<CreateSessionContextCallback> callback) {
  auto decoded = DecodePersona(base::Value(std::move(*persona)));
  if (!decoded.has_value()) {
    callback->sendFailure(Response::InvalidParams(
        base::StrCat({decoded.error().path, ": ", decoded.error().reason})));
    return;
  }
  if (decoded->browser_version != version_info::GetVersionNumber()) {
    callback->sendFailure(Response::InvalidParams(base::StrCat(
        {"browserVersion: must match ", version_info::GetVersionNumber()})));
    return;
  }

  if (timezone && !IsValidSessionTimezone(*timezone)) {
    callback->sendFailure(
        Response::InvalidParams("timezone: must be an IANA time zone"));
    return;
  }

  std::optional<std::vector<std::string>> language_list;
  if (languages) {
    language_list = std::move(*languages);
  }
  auto settings = std::make_unique<SessionSettings>(
      std::move(*decoded), std::move(timezone), std::move(language_list));
  // An absent Session proxy means direct even when the browser has a default.
  // An explicitly empty native config has no PAC or proxy rules.
  if (!proxy_server) {
    proxy_server.emplace();
  }
  // Resolve the peer only during a command; domain teardown can destroy it
  // before this handler, so retaining its address would outlive ownership.
  const auto target = session()->handlers().find(
      content::protocol::Target::Metainfo::domainName);
  CHECK(target != session()->handlers().end());
  static_cast<content::protocol::TargetHandler*>(target->second.get())
      ->CreateBrowserContext(std::nullopt, std::move(proxy_server),
                             std::move(proxy_bypass_list), nullptr,
                             std::make_unique<ContextCreated>(
                                 std::move(settings), std::move(callback)));
}

}  // namespace xrio
