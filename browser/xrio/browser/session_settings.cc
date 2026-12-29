// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_settings.h"

#include <initializer_list>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/command_line.h"
#include "base/functional/bind.h"
#include "base/i18n/rtl.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "build/build_config.h"
#include "components/embedder_support/user_agent_utils.h"
#include "components/version_info/version_info.h"
#include "content/browser/child_process_launcher.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/storage_partition.h"
#include "net/http/http_util.h"
#include "services/network/public/mojom/network_context.mojom.h"
#include "third_party/blink/public/common/page/color_provider_color_maps.h"
#include "third_party/blink/public/common/renderer_preferences/renderer_preferences.h"
#include "third_party/blink/public/common/web_preferences/web_preferences.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/ui_base_switches.h"
#include "ui/display/screen_infos.h"
#include "ui/gfx/color_space.h"
#include "ui/gfx/display_color_spaces.h"
#include "ui/gfx/geometry/rect.h"
#include "xrio/browser/keyboard_layout.h"
#include "xrio/browser/session_fonts.h"
#include "xrio/browser/session_media.h"
#include "xrio/browser/session_system_colors.h"
#include "xrio/common/session_audio.h"
#include "xrio/common/session_field_trials.h"
#include "xrio/common/session_fonts.h"
#include "xrio/common/session_graphics.h"
#include "xrio/common/session_hardware.h"
#include "xrio/common/session_locale.h"
#include "xrio/common/session_locale_pack.h"
#include "xrio/common/session_media_devices.h"
#include "xrio/common/session_platform.h"
#include "xrio/common/session_timezone.h"

#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
#include <unistd.h>

#include "base/posix/eintr_wrapper.h"
#include "xrio/browser/linux_font_service.h"
#endif

namespace xrio {
namespace {
constexpr char kSessionSettingsKey[] = "xrio::SessionSettings";

std::string NavigatorPlatform(const PersonaOperatingSystem& operating_system) {
  if (operating_system.name == "windows") {
    return kWindowsNavigatorPlatform;
  }
  if (operating_system.name == "macos") {
    return kMacNavigatorPlatform;
  }
  // Chromium freezes desktop Linux to this platform on every architecture.
  return kLinuxNavigatorPlatform;
}

std::string UserAgent(const PersonaOperatingSystem& operating_system) {
  const std::string os_info =
      operating_system.name == "windows" ? "Windows NT 10.0; Win64; x64"
      : operating_system.name == "macos" ? "Macintosh; Intel Mac OS X 10_15_7"
                                         : "X11; Linux x86_64";
  return embedder_support::BuildUserAgentFromOSAndProduct(
      os_info, version_info::GetProductNameAndVersionForReducedUserAgent());
}

// The full version is the Persona's: a version of this browser's own build,
// which the admission holds it to, so its major version, the one the brands
// and the GREASE seed take, is this browser's.
blink::UserAgentMetadata UserAgentMetadata(const Persona& persona) {
  const auto& operating_system = persona.operating_system;
  blink::UserAgentMetadata metadata;
  const auto major = version_info::GetMajorVersionNumber();
  const auto& full = persona.browser_version;
  const int seed = version_info::GetMajorVersionNumberAsInt();
  // Chromium omits the Chrome brand in builds without Chrome's branding, as
  // ours are, official or not. Assigned Sessions use the headed Chrome target
  // with its existing GREASE and shuffle.
  metadata.brand_version_list = embedder_support::GenerateBrandVersionList(
      seed, "Google Chrome", major,
      blink::UserAgentBrandVersionType::kMajorVersion);
  metadata.brand_full_version_list = embedder_support::GenerateBrandVersionList(
      seed, "Google Chrome", full,
      blink::UserAgentBrandVersionType::kFullVersion);
  metadata.full_version = full;
  metadata.platform = operating_system.name == "windows" ? "Windows"
                      : operating_system.name == "macos" ? "macOS"
                                                         : "Linux";
  metadata.platform_version = operating_system.platform_version;
  metadata.architecture = operating_system.architecture;
  metadata.bitness = operating_system.bitness;
  metadata.wow64 = operating_system.wow64;
  metadata.form_factors = {blink::kDesktopFormFactor};
  return metadata;
}

// The schema admits only operating systems and vendors the encoding knows,
// so a decoded Persona always has graphics; Personas that tests build field
// by field may not, and get none, as a context outside a Session.
std::string Graphics(const Persona& persona) {
  const auto operating_system =
      SessionGraphics::OperatingSystemNamed(persona.operating_system.name);
  const auto vendor = SessionGraphics::VendorOf(
      static_cast<uint32_t>(persona.graphics.gpu.vendor_id));
  if (!operating_system || !vendor) {
    return std::string();
  }
  SessionGraphics graphics{
      .operating_system = *operating_system,
      .vendor = *vendor,
      .device_id = static_cast<uint32_t>(persona.graphics.gpu.device_id),
      .description = persona.graphics.gpu.description,
      .max_samples = static_cast<int>(persona.graphics.webgl.max_samples),
  };
  if (const auto* webgpu =
          std::get_if<PersonaGraphicsWebgpu>(&persona.graphics.webgpu)) {
    graphics.webgpu = SessionGraphics::WebGpu{
        .subgroup_min_size = static_cast<int>(webgpu->subgroup_min_size),
        .subgroup_max_size = static_cast<int>(webgpu->subgroup_max_size),
        .optional_features = webgpu->optional_features,
    };
  }
  // Admission refuses a Linux Persona without its desktop, whose display
  // server chooses ANGLE's backend.
  if (graphics.IsLinux()) {
    if (!persona.linux_desktop) {
      return std::string();
    }
    graphics.display_server = SessionGraphics::DisplayServerNamed(
        persona.linux_desktop->display_server);
  }
  return EncodeSessionGraphics(graphics);
}

// Whole numbers, which the schema guarantees, separated by commas.
std::string WholeNumbers(std::initializer_list<double> numbers) {
  std::vector<std::string> parts;
  for (const double number : numbers) {
    parts.push_back(base::NumberToString(static_cast<int>(number)));
  }
  return base::JoinString(parts, ",");
}

// The locale Chrome's interface has on the Persona's device: Windows is
// installed in the Session's first language, and Chrome follows it. Without
// languages, the Session keeps the browser's own.
std::string BrowserLocale(
    const std::optional<std::vector<std::string>>& languages) {
  if (languages && !languages->empty()) {
    if (const auto locale =
            l10n_util::CheckAndResolveLocale(languages->front())) {
      return *locale;
    }
  }
  return l10n_util::CheckAndResolveLocale(base::i18n::GetConfiguredLocale())
      .value_or(std::string());
}

gfx::DisplayColorSpaces DisplayColorSpaces(const PersonaDisplay& display) {
  const auto sdr = display.color_gamut == "p3"
                       ? gfx::ColorSpace::CreateDisplayP3D65()
                   : display.color_gamut == "rec2020"
                       ? gfx::ColorSpace(gfx::ColorSpace::PrimaryID::BT2020,
                                         gfx::ColorSpace::TransferID::BT2020_10)
                       : gfx::ColorSpace::CreateSRGB();
  return gfx::DisplayColorSpaces(sdr);
}

std::optional<SessionSettings::PresentedPersona> Present(
    std::optional<AdmittedPersona> admitted,
    const std::optional<std::vector<std::string>>& languages) {
  if (!admitted) {
    return std::nullopt;
  }
  return std::optional<SessionSettings::PresentedPersona>(
      std::in_place, std::move(*admitted), languages);
}
}  // namespace

SessionSettings::PresentedPersona::PresentedPersona(
    AdmittedPersona admitted,
    const std::optional<std::vector<std::string>>& languages)
    : persona(std::move(admitted.persona)),
      window(std::move(admitted.window)),
      navigator_platform_(NavigatorPlatform(persona.operating_system)),
      graphics_(Graphics(persona)),
      user_agent_(UserAgent(persona.operating_system)),
      user_agent_metadata_(UserAgentMetadata(persona)),
      fonts_(SessionFonts::Create(persona, BrowserLocale(languages))) {}

SessionSettings::PresentedPersona::~PresentedPersona() = default;

SessionSettings::SessionSettings(
    std::optional<AdmittedPersona> admitted,
    std::optional<std::string> timezone,
    std::optional<std::vector<std::string>> languages,
    base::File locale_pack,
    bool proxy_carries_udp)
    : timezone(std::move(timezone)),
      languages(std::move(languages)),
      proxy_carries_udp(proxy_carries_udp),
      presented(Present(std::move(admitted), this->languages)),
      locale_pack_(locale_pack.TakePlatformFile()) {}

SessionSettings::~SessionSettings() = default;

const SessionSettings* SessionSettings::Get(
    const content::BrowserContext& context) {
  return static_cast<const SessionSettings*>(
      context.GetUserData(kSessionSettingsKey));
}

// Every accessor in this file of a value a Persona sets reads it through
// this, so that a Session without a Persona gets Chrome's own values, as a
// context without settings does.
const SessionSettings::PresentedPersona* SessionSettings::GetPresentedPersona(
    const content::BrowserContext& context) {
  const auto* settings = Get(context);
  return settings && settings->presented ? &*settings->presented : nullptr;
}

void SessionSettings::Attach(content::BrowserContext& context,
                             std::unique_ptr<SessionSettings> settings) {
  CHECK(settings);
  CHECK(!Get(context));
  context.SetUserData(kSessionSettingsKey, std::move(settings));
  // Native profile initialization creates network contexts before attachment.
  // Keep their existing factories and update the native header defaults.
  context.ForEachLoadedStoragePartition(
      [&](content::StoragePartition* partition) {
        auto* network = partition->GetNetworkContext();
        if (const auto* presented = GetPresentedPersona(context)) {
          network->SetUserAgent(presented->user_agent_);
        }
        if (const auto header = GetAcceptLanguage(context)) {
          network->SetAcceptLanguage(*header);
        }
      });
}

void SessionSettings::AppendPlatformSwitch(
    const content::BrowserContext& context,
    base::CommandLine& command_line) {
  if (const auto* presented = GetPresentedPersona(context)) {
    command_line.AppendSwitchASCII(kSessionPlatformSwitch,
                                   presented->navigator_platform_);
  }
}

std::string SessionSettings::GetUserAgent(
    const content::BrowserContext& context,
    std::string native_value) {
  const auto* presented = GetPresentedPersona(context);
  return presented ? presented->user_agent_ : std::move(native_value);
}

blink::UserAgentMetadata SessionSettings::GetUserAgentMetadata(
    const content::BrowserContext& context,
    blink::UserAgentMetadata native_value) {
  const auto* presented = GetPresentedPersona(context);
  return presented ? presented->user_agent_metadata_ : std::move(native_value);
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
  if (const auto* presented = GetPresentedPersona(context)) {
    command_line.AppendSwitchASCII(
        kSessionConcurrencySwitch,
        base::NumberToString(
            static_cast<unsigned>(presented->persona.hardware.concurrency)));
    command_line.AppendSwitchASCII(
        kSessionMemorySwitch,
        base::NumberToString(static_cast<unsigned>(
            std::get<double>(presented->persona.hardware.device_memory))));
    if (const auto& reported = presented->persona.hardware.physical_memory) {
      command_line.AppendSwitchASCII(
          kSessionPhysicalMemorySwitch,
          base::NumberToString(static_cast<uint64_t>(*reported)));
    }
  }
}

std::string SessionSettings::GetGraphics(
    const content::BrowserContext& context) {
  const auto* presented = GetPresentedPersona(context);
  return presented ? presented->graphics_ : std::string();
}

void SessionSettings::AppendFieldTrialSwitches(
    const content::BrowserContext& context,
    base::CommandLine& command_line) {
  if (const auto* presented = GetPresentedPersona(context)) {
    const auto& field_trials = presented->persona.field_trials;
    command_line.AppendSwitchASCII(
        kSessionUnloadBucketSwitch,
        base::NumberToString(static_cast<int>(field_trials.unload_bucket)));
    command_line.AppendSwitchASCII(kSessionUnloadRolloutPercentSwitch,
                                   base::NumberToString(static_cast<int>(
                                       field_trials.unload_rollout_percent)));
  }
}

void SessionSettings::AppendMediaDevicesSwitch(
    const content::BrowserContext& context,
    base::CommandLine& command_line) {
  if (const auto* presented = GetPresentedPersona(context)) {
    const auto& devices = presented->persona.media_devices;
    std::vector<std::string_view> kinds;
    if (devices.audio_input) {
      kinds.push_back(kSessionMediaDeviceKinds[kAudioInputKind]);
    }
    if (devices.video_input) {
      kinds.push_back(kSessionMediaDeviceKinds[kVideoInputKind]);
    }
    if (devices.audio_output) {
      kinds.push_back(kSessionMediaDeviceKinds[kAudioOutputKind]);
    }
    command_line.AppendSwitchASCII(kSessionMediaDevicesSwitch,
                                   base::JoinString(kinds, ","));
  }
}

void SessionSettings::AppendMediaSwitches(
    const content::BrowserContext& context,
    base::CommandLine& command_line) {
  const auto* presented = GetPresentedPersona(context);
  if (!presented) {
    return;
  }
  if (const auto session_media = SessionMediaFor(presented->persona)) {
    AppendSessionMediaSwitches(*session_media, command_line);
  }
}

void SessionSettings::AppendAudioSwitches(
    const content::BrowserContext& context,
    base::CommandLine& command_line) {
  if (const auto* presented = GetPresentedPersona(context)) {
    const auto& audio = presented->persona.audio;
    command_line.AppendSwitchASCII(
        kSessionAudioDeviceSwitch,
        WholeNumbers(
            {audio.sample_rate, audio.max_channel_count, audio.period_frames}));
    const auto& latency = audio.output_latency_ms;
    command_line.AppendSwitchASCII(
        kSessionAudioOutputLatencySwitch,
        WholeNumbers(
            {latency.interactive, latency.balanced, latency.playback}));
  }
}

float SessionSettings::GetDeviceMemory(const content::BrowserContext& context,
                                       float native_value) {
  const auto* presented = GetPresentedPersona(context);
  return presented ? static_cast<float>(std::get<double>(
                         presented->persona.hardware.device_memory))
                   : native_value;
}

std::optional<int> SessionSettings::GetCpuPerformance(
    const content::BrowserContext& context) {
  const auto* presented = GetPresentedPersona(context);
  if (presented && presented->persona.hardware.cpu_performance) {
    return static_cast<int>(
        std::get<double>(*presented->persona.hardware.cpu_performance));
  }
  return std::nullopt;
}

void SessionSettings::ApplyWebPreferences(
    const content::BrowserContext& context,
    blink::web_pref::WebPreferences& preferences) {
  const auto* presented = GetPresentedPersona(context);
  if (!presented) {
    return;
  }
  using blink::mojom::HoverType;
  using blink::mojom::PointerType;
  const auto& input = presented->persona.input;
  const auto pointer = input.pointer == "fine" ? PointerType::kPointerFineType
                       : input.pointer == "coarse"
                           ? PointerType::kPointerCoarseType
                           : PointerType::kPointerNone;
  const auto hover =
      input.hover ? HoverType::kHoverHoverType : HoverType::kHoverNone;
  preferences.pointer_events_max_touch_points =
      static_cast<int>(input.max_touch_points);
  preferences.primary_pointer_type = pointer;
  preferences.available_pointer_types = static_cast<int>(pointer);
  // A touchscreen remains an available coarse pointer when a mouse or
  // touchpad is primary, as on a convertible desktop.
  if (input.max_touch_points > 0) {
    preferences.available_pointer_types &=
        ~static_cast<int>(PointerType::kPointerNone);
    preferences.available_pointer_types |=
        static_cast<int>(PointerType::kPointerCoarseType);
  }
  preferences.primary_hover_type = hover;
  preferences.available_hover_types = static_cast<int>(hover);
  preferences.prefers_reduced_motion =
      presented->persona.preferences.reduced_motion;
  preferences.prefers_reduced_transparency =
      presented->persona.preferences.reduced_transparency;
  presented->fonts()->ApplyWebPreferences(preferences);
}

void SessionSettings::ApplyRendererPreferences(
    const content::BrowserContext& context,
    blink::RendererPreferences& preferences) {
  const auto* settings = Get(context);
  if (!settings) {
    return;
  }
  preferences.webrtc_proxy_carries_udp = settings->proxy_carries_udp;
  const auto* presented = GetPresentedPersona(context);
  if (!presented) {
    return;
  }
  presented->fonts()->ApplyRendererPreferences(preferences);
  if (presented->persona.linux_desktop) {
    ApplyLinuxSelectionColors(presented->persona.linux_desktop->selection,
                              preferences);
  }
}

SessionSettings::LocalFontsReply SessionSettings::ListSessionFonts(
    const content::BrowserContext& context,
    LocalFontsReply reply) {
  const auto* presented = GetPresentedPersona(context);
  if (!presented) {
    return reply;
  }
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
  // A Linux Session lists its font set's faces, which only the sequence
  // that serves Session fonts reads.
  if (const std::string& font_set = presented->fonts()->linux_font_set();
      !font_set.empty()) {
    return base::BindOnce(
        [](std::string font_set, LocalFontsReply reply,
           blink::mojom::FontEnumerationStatus status,
           base::ReadOnlySharedMemoryRegion) {
          if (status != blink::mojom::FontEnumerationStatus::kOk) {
            std::move(reply).Run(status, base::ReadOnlySharedMemoryRegion());
            return;
          }
          ListLinuxFontSetFaces(font_set,
                                base::BindOnce(std::move(reply), status));
        },
        font_set, std::move(reply));
  }
#endif
  return base::BindOnce(
      [](base::ReadOnlySharedMemoryRegion session_fonts, LocalFontsReply reply,
         blink::mojom::FontEnumerationStatus status,
         base::ReadOnlySharedMemoryRegion) {
        std::move(reply).Run(status,
                             status == blink::mojom::FontEnumerationStatus::kOk
                                 ? std::move(session_fonts)
                                 : base::ReadOnlySharedMemoryRegion());
      },
      presented->fonts()->FaceTable(), std::move(reply));
}

void SessionSettings::AppendFontSwitches(const content::BrowserContext& context,
                                         base::CommandLine& command_line) {
  const auto* presented = GetPresentedPersona(context);
  // A Linux Session's renderers draw text as Chrome's on Linux do, with none
  // of the switch's Windows behavior.
  if (!presented || !presented->fonts()->linux_font_set().empty()) {
    return;
  }
  command_line.AppendSwitchASCII(kSessionFontsSwitch,
                                 presented->fonts()->ScaleSwitchValue());
}

std::optional<base::flat_map<std::string, std::string>>
SessionSettings::GetKeyboardLayoutMap(const content::BrowserContext& context) {
  const auto* presented = GetPresentedPersona(context);
  return presented ? KeyboardLayoutMap(presented->persona) : std::nullopt;
}

void SessionSettings::ApplyColorProviderColorMaps(
    const content::BrowserContext& context,
    blink::ColorProviderColorMaps& maps) {
  const auto* presented = GetPresentedPersona(context);
  if (presented && presented->persona.operating_system.name == "windows") {
    ApplyWindowsSystemColors(maps.light_colors_map);
  }
}

blink::mojom::PreferredColorScheme SessionSettings::GetColorScheme(
    const content::BrowserContext& context,
    blink::mojom::PreferredColorScheme native_value) {
  const auto* presented = GetPresentedPersona(context);
  return presented ? (presented->persona.preferences.color_scheme == "dark"
                          ? blink::mojom::PreferredColorScheme::kDark
                          : blink::mojom::PreferredColorScheme::kLight)
                   : native_value;
}

display::ScreenInfos SessionSettings::GetScreenInfos(
    const content::BrowserContext& context,
    display::ScreenInfos native_value) {
  const auto* presented = GetPresentedPersona(context);
  if (!presented) {
    return native_value;
  }
  const auto& display = presented->persona.display;
  // Keep the native ID for internal Screen lookups, but do not retain the
  // host's screen list, labels, cursor size or other unassigned properties.
  display::ScreenInfo screen;
  screen.display_id = native_value.current_display_id;
  screen.rect = gfx::Rect(0, 0, static_cast<int>(display.width),
                          static_cast<int>(display.height));
  screen.available_rect = gfx::Rect(static_cast<int>(display.available_left),
                                    static_cast<int>(display.available_top),
                                    static_cast<int>(display.available_width),
                                    static_cast<int>(display.available_height));
  screen.device_scale_factor = static_cast<float>(display.device_pixel_ratio);
  screen.text_scale_multiplier = 1.0f;
  screen.depth = static_cast<int>(display.color_depth);
  // Admission requires three 8-bit SDR components.
  screen.depth_per_component = 8;
  screen.display_color_spaces = DisplayColorSpaces(display);
  screen.orientation_type =
      display.width > display.height
          ? display::mojom::ScreenOrientation::kLandscapePrimary
          : display::mojom::ScreenOrientation::kPortraitPrimary;
  screen.is_primary = true;
  // The screen's name and whether it is built in, which pages granted window
  // management read, are the Persona's whatever screen the host has.
  screen.label = display.label.value_or(std::string());
  screen.is_internal = display.is_internal.value_or(false);
  display::ScreenInfos screens(screen);
  // Windows uses a 32-DIP default for SVG cursors without intrinsic dimensions.
  // Other desktop platforms supply an empty size and skip those cursor images.
  if (presented->persona.operating_system.name == "windows") {
    screens.system_cursor_size = gfx::Size(32, 32);
  }
  return screens;
}

double SessionSettings::GetDeviceScaleFactor(
    const content::BrowserContext& context,
    double native_value) {
  const auto* presented = GetPresentedPersona(context);
  // ScreenInfo carries a float. Match its precision in browser-generated
  // hints so a double-only value cannot disagree with the renderer's DPR.
  return presented
             ? static_cast<float>(presented->persona.display.device_pixel_ratio)
             : native_value;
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
