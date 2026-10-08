// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_settings.h"

#include <utility>

#include "base/check.h"
#include "base/command_line.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "build/build_config.h"
#include "content/browser/child_process_launcher.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/storage_partition.h"
#include "net/http/http_util.h"
#include "services/network/public/mojom/network_context.mojom.h"
#include "ui/base/ui_base_switches.h"
#include "xrio/common/session_hardware.h"
#include "xrio/common/session_locale.h"
#include "xrio/common/session_locale_pack.h"
#include "xrio/common/session_timezone.h"

#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
#include <unistd.h>

#include "base/posix/eintr_wrapper.h"
#endif

namespace xrio {
namespace {
constexpr char kSessionSettingsKey[] = "xrio::SessionSettings";
}  // namespace

SessionSettings::SessionSettings(
    Persona persona,
    std::optional<std::string> timezone,
    std::optional<std::vector<std::string>> languages,
    base::File locale_pack)
    : persona(std::move(persona)),
      timezone(std::move(timezone)),
      languages(std::move(languages)),
      locale_pack_(locale_pack.TakePlatformFile()) {}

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
  if (const auto header = GetAcceptLanguage(context)) {
    // Native profile initialization can create partitions before attachment.
    context.ForEachLoadedStoragePartition(
        [&](content::StoragePartition* partition) {
          partition->GetNetworkContext()->SetAcceptLanguage(*header);
        });
  }
}

void SessionSettings::AppendTimezoneSwitch(
    const content::BrowserContext& context,
    base::CommandLine& command_line) {
  const auto* settings = Get(context);
  if (settings && settings->timezone) {
    command_line.AppendSwitchASCII(kSessionTimezoneSwitch, *settings->timezone);
  }
}

void SessionSettings::AppendLanguageSwitch(
    const content::BrowserContext& context,
    base::CommandLine& command_line) {
  const auto* settings = Get(context);
  if (settings && settings->languages && !settings->languages->empty()) {
    const auto& locale = settings->languages->front();
    command_line.AppendSwitchASCII(kSessionLocaleSwitch, locale);
    command_line.AppendSwitchASCII(switches::kLang, locale);
  }
}

void SessionSettings::AppendHardwareSwitches(
    const content::BrowserContext& context,
    base::CommandLine& command_line) {
  // Hardware admission excludes unavailable APIs before these settings exist.
  if (const auto* settings = Get(context)) {
    command_line.AppendSwitchASCII(
        kSessionConcurrencySwitch,
        base::NumberToString(
            static_cast<unsigned>(settings->persona.hardware.concurrency)));
    command_line.AppendSwitchASCII(
        kSessionMemorySwitch,
        base::NumberToString(static_cast<unsigned>(
            std::get<double>(settings->persona.hardware.device_memory))));
  }
}

float SessionSettings::GetDeviceMemory(const content::BrowserContext& context,
                                       float native_value) {
  const auto* settings = Get(context);
  return settings ? static_cast<float>(std::get<double>(
                        settings->persona.hardware.device_memory))
                  : native_value;
}

std::optional<int> SessionSettings::GetCpuPerformance(
    const content::BrowserContext& context) {
  const auto* settings = Get(context);
  if (settings && settings->persona.hardware.cpu_performance) {
    return static_cast<int>(
        std::get<double>(*settings->persona.hardware.cpu_performance));
  }
  return std::nullopt;
}

std::optional<std::string> SessionSettings::GetLanguageList(
    const content::BrowserContext& context) {
  const auto* settings = Get(context);
  if (!settings || !settings->languages) {
    return std::nullopt;
  }
  return base::JoinString(*settings->languages, ",");
}

std::optional<std::string> SessionSettings::GetAcceptLanguage(
    const content::BrowserContext& context) {
  return GetLanguageList(context).transform([](const std::string& languages) {
    return net::HttpUtil::GenerateAcceptLanguageHeader(
        net::HttpUtil::ExpandLanguageList(languages));
  });
}

void SessionSettings::AppendLocaleFile(
    const content::BrowserContext& context,
    content::ChildProcessLauncherFileData& files) {
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
  const auto* settings = Get(context);
  if (settings && settings->locale_pack_.is_valid()) {
    base::ScopedFD duplicate(HANDLE_EINTR(dup(settings->locale_pack_.get())));
    CHECK(duplicate.is_valid());
    files.files_to_preload.emplace(kSessionLocalePackFileKey,
                                   std::move(duplicate));
  }
#endif
}

}  // namespace xrio
