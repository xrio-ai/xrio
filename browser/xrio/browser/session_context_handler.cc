// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_context_handler.h"

#include <utility>
#include <vector>

#include "base/check.h"
#include "base/feature_list.h"
#include "base/functional/bind.h"
#include "base/strings/strcat.h"
#include "base/strings/string_util.h"
#include "base/task/thread_pool.h"
#include "base/values.h"
#include "build/build_config.h"
#include "components/version_info/version_info.h"
#include "content/browser/devtools/devtools_session.h"
#include "content/browser/devtools/protocol/browser_handler.h"
#include "content/browser/devtools/protocol/target_handler.h"
#include "content/public/browser/reduce_accept_language_utils.h"
#include "services/network/public/cpp/features.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/resource/data_pack.h"
#include "ui/base/resource/resource_bundle.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/persona.h"
#include "xrio/common/session_locale_validation.h"
#include "xrio/common/session_timezone_validation.h"

namespace xrio {
namespace {
using content::protocol::Response;

#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
std::unique_ptr<SessionSettings> LoadLanguageSettings(
    Persona persona,
    std::optional<std::string> timezone,
    std::optional<std::vector<std::string>> languages) {
  const auto resolved = l10n_util::CheckAndResolveLocale(languages->front());
  if (!resolved) {
    return nullptr;
  }
  // Assigned contexts use the installed native pack, not a test bundle
  // override.
  base::File locale_pack(ui::ResourceBundle::GetLocaleFilePath(*resolved),
                         base::File::FLAG_OPEN | base::File::FLAG_READ);
  ui::DataPack pack(ui::k100Percent);
  if (!locale_pack.IsValid() || !pack.LoadFromFile(locale_pack.Duplicate()) ||
      pack.GetTextEncodingType() == ui::ResourceHandle::BINARY) {
    return nullptr;
  }
  return std::make_unique<SessionSettings>(
      std::move(persona), std::move(timezone), std::move(languages),
      std::move(locale_pack));
}
#endif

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
#if !BUILDFLAG(IS_LINUX) && !BUILDFLAG(IS_CHROMEOS)
    callback->sendFailure(
        Response::InvalidParams("languages: native locale pack delivery is "
                                "unavailable on this platform"));
    return;
#else
    language_list = std::move(*languages);
    if (base::FeatureList::IsEnabled(
            network::features::kReduceAcceptLanguage) ||
        base::FeatureList::IsEnabled(
            network::features::kReduceAcceptLanguageHTTP)) {
      callback->sendFailure(Response::InvalidParams(
          "languages: requires native language reduction to be disabled"));
      return;
    }
    if (language_list->empty()) {
      callback->sendFailure(
          Response::InvalidParams("languages: must contain a first language"));
      return;
    }
    for (const auto& language : *language_list) {
      if (!ParseSessionLocale(language)) {
        callback->sendFailure(
            Response::InvalidParams("languages: each entry must be convertible "
                                    "from a BCP 47 tag to a native locale"));
        return;
      }
    }
    const auto joined = base::JoinString(*language_list, ",");
    if (content::ReduceAcceptLanguageUtils::GetLanguagesWithMaxCount(joined) !=
        joined) {
      callback->sendFailure(Response::InvalidParams(
          "languages: exceeds the native language count limit"));
      return;
    }
#endif
  }
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
  if (language_list) {
    // File validation must not block other commands or delay browser shutdown.
    // A weak reply also drops the request if its DevTools owner has gone away.
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE,
        {base::MayBlock(), base::TaskShutdownBehavior::CONTINUE_ON_SHUTDOWN},
        base::BindOnce(&LoadLanguageSettings, std::move(*decoded),
                       std::move(timezone), std::move(language_list)),
        base::BindOnce(&SessionContextHandler::CreateContext,
                       weak_factory_.GetWeakPtr(), std::move(proxy_server),
                       std::move(proxy_bypass_list), std::move(callback)));
    return;
  }
#endif
  CreateContext(std::move(proxy_server), std::move(proxy_bypass_list),
                std::move(callback),
                std::make_unique<SessionSettings>(
                    std::move(*decoded), std::move(timezone), std::nullopt));
}

void SessionContextHandler::CreateContext(
    std::optional<std::string> proxy_server,
    std::optional<std::string> proxy_bypass_list,
    std::unique_ptr<CreateSessionContextCallback> callback,
    std::unique_ptr<SessionSettings> settings) {
  if (!settings) {
    callback->sendFailure(Response::InvalidParams(
        "languages: first language requires a readable native locale pack"));
    return;
  }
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
