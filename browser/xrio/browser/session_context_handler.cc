// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_context_handler.h"

#include <memory>
#include <optional>
#include <string_view>
#include <utility>
#include <vector>

#include "base/base_switches.h"
#include "base/check.h"
#include "base/command_line.h"
#include "base/feature_list.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/metrics/field_trial_params.h"
#include "base/strings/strcat.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/system/sys_info.h"
#include "base/task/thread_pool.h"
#include "base/values.h"
#include "build/build_config.h"
#include "components/embedder_support/user_agent_utils.h"
#include "components/language/core/common/language_experiments.h"
#include "components/version_info/version_info.h"
#include "content/browser/devtools/devtools_session.h"
#include "content/browser/devtools/devtools_agent_host_impl.h"
#include "content/browser/devtools/protocol/browser_handler.h"
#include "content/browser/devtools/protocol/page_handler.h"
#include "content/browser/devtools/protocol/target_handler.h"
#include "content/common/content_switches_internal.h"
#include "content/common/features.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/content_switches.h"
#include "gpu/config/gpu_finch_features.h"
#include "gpu/config/gpu_switches.h"
#include "net/proxy_resolution/proxy_config.h"
#include "services/network/public/cpp/features.h"
#include "services/network/public/cpp/network_switches.h"
#include "third_party/blink/public/common/device_memory/approximated_device_memory.h"
#include "third_party/blink/public/common/features.h"
#include "third_party/blink/public/common/switches.h"
#include "ui/base/l10n/l10n_util.h"
#include "ui/base/resource/data_pack.h"
#include "ui/base/resource/resource_bundle.h"
#include "ui/base/ui_base_switches.h"
#include "ui/display/display.h"
#include "ui/display/util/display_util.h"
#include "ui/gfx/switches.h"
#include "ui/gl/gl_switches.h"
#include "url/gurl.h"
#include "url/url_constants.h"
#include "xrio/browser/linux_fonts.h"
#include "xrio/browser/session_context.h"
#include "xrio/browser/session_fonts.h"
#include "xrio/browser/session_settings.h"
#include "xrio/browser/window_geometry.h"
#include "xrio/common/persona.h"
#include "xrio/common/session_graphics.h"
#include "xrio/common/session_hardware_validation.h"
#include "xrio/common/session_locale_validation.h"
#include "xrio/common/session_timezone_validation.h"
#include "xrio/network/udp_proxy.h"

#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
#include "xrio/browser/linux_font_service.h"
#endif

namespace xrio {
namespace {
using content::protocol::Response;

// Identity alone is insufficient: each accepted operating system must have
// its native surface derivations before any context can use the Persona. A
// Linux desktop on another operating system's Persona can never be presented,
// and ignoring it would present a different Persona from the one asked for;
// a Linux Persona without one has no display server, frame or font set.
std::optional<std::string_view> ValidateOperatingSystem(
    const Persona& persona) {
  const PersonaOperatingSystem& operating_system = persona.operating_system;
  if (persona.linux_desktop && operating_system.name != "linux") {
    return "linuxDesktop: only a Linux Persona holds a Linux desktop";
  }
  if (operating_system.name == "windows") {
    return std::nullopt;
  }
  if (operating_system.name == "macos") {
    return "operatingSystem: macos Personas cannot apply window geometry, "
           "fonts, graphics, audio, media and system colors";
  }
  if (operating_system.name == "linux") {
    if (!persona.linux_desktop) {
      return "linuxDesktop: a Linux Persona must hold its desktop";
    }
    return std::nullopt;
  }
  return "operatingSystem: surface delivery is not supported";
}

// What Chrome on Linux, started without switches, does not give pages, which
// a Linux Persona cannot claim: a voice of the device's, which Chrome there
// reaches only when started with a switch; a hardware video decoder or
// encoder, as it decodes and encodes in software unless started with
// switches; and an audio period other than the 512 frames it asks PulseAudio
// for.
std::optional<std::string_view> ValidateLinuxSpeechMediaAndAudio(
    const Persona& persona) {
  if (persona.operating_system.name != "linux") {
    return std::nullopt;
  }
  if (!persona.speech.voices.empty()) {
    return "speech/voices: Chrome on Linux reaches no voice of the device's "
           "unless started with a switch";
  }
  if (!persona.media.video_decoders.empty() ||
      !persona.media.video_encoders.empty()) {
    return "media: Chrome on Linux decodes and encodes video in software "
           "unless started with switches";
  }
  if (persona.audio.period_frames != 512) {
    return "audio/periodFrames: Chrome on Linux asks PulseAudio for 512 "
           "frames";
  }
  return std::nullopt;
}

// Chrome on Linux's WebGL is presented for the GPUs and display servers
// SessionGraphics::PresentsOnLinux names, to none of which Chrome on Linux
// gives a WebGPU adapter, so a Linux Persona holding another GPU, display
// server or an adapter cannot be presented. ValidateOperatingSystem has made
// sure a Linux Persona holds its desktop.
std::optional<std::string_view> ValidateLinuxGraphics(const Persona& persona) {
  if (persona.operating_system.name != "linux") {
    return std::nullopt;
  }
  const auto vendor = SessionGraphics::VendorOf(
      static_cast<uint32_t>(persona.graphics.gpu.vendor_id));
  const auto display_server = SessionGraphics::DisplayServerNamed(
      persona.linux_desktop->display_server);
  if (!vendor || !display_server ||
      !SessionGraphics::PresentsOnLinux(
          *vendor, static_cast<uint32_t>(persona.graphics.gpu.device_id),
          *display_server)) {
    return "graphics/gpu: Chrome on Linux's WebGL is presented for Intel's "
           "Gen9 big cores and Gen11, and NVIDIA's Turing to Blackwell under "
           "X11, only";
  }
  if (std::holds_alternative<PersonaGraphicsWebgpu>(persona.graphics.webgpu)) {
    return "graphics/webgpu: a WebGPU adapter on Linux cannot be presented";
  }
  return std::nullopt;
}

// A Linux Persona's fonts are its desktop's font set alone, which must be
// one the browser presents: bundled, with values measured on its
// distribution. ValidateOperatingSystem has made sure a Linux Persona holds
// its desktop.
std::optional<std::string_view> ValidateLinuxFonts(const Persona& persona) {
  if (persona.operating_system.name != "linux") {
    return std::nullopt;
  }
  if (!IsPresentedLinuxFontSet(persona.linux_desktop->font_set)) {
    return "linuxDesktop/fontSet: names a font set the browser does not "
           "present";
  }
  if (!persona.fonts.packs.empty() || !persona.fonts.extra_families.empty()) {
    return "fonts: a Linux Persona's fonts are its desktop's font set alone";
  }
  return std::nullopt;
}

// A Linux Persona's screen and work area as Chrome there reports them: under
// X11 the work area is the display's; Wayland tells Chrome no work area, so
// its whole screen is available, and only the compositor keeps one, inside
// the screen, which a maximized window fills. ValidateOperatingSystem has
// made sure a Linux Persona holds its desktop.
std::optional<std::string_view> ValidateLinuxDisplay(const Persona& persona) {
  if (persona.operating_system.name != "linux") {
    return std::nullopt;
  }
  const PersonaDisplay& display = persona.display;
  const auto& work_area = persona.linux_desktop->wayland_work_area;
  if (persona.linux_desktop->display_server != "wayland") {
    if (work_area) {
      return "linuxDesktop/waylandWorkArea: under X11 the display holds the "
             "work area";
    }
    return std::nullopt;
  }
  if (display.available_width != display.width ||
      display.available_height != display.height ||
      display.available_left != 0 || display.available_top != 0) {
    return "display: Chrome under Wayland reports no work area, so its whole "
           "screen is available";
  }
  if (work_area && (work_area->width > display.width ||
                    work_area->height > display.height)) {
    return "linuxDesktop/waylandWorkArea: lies outside the screen";
  }
  return std::nullopt;
}

bool FeatureSwitchContains(const char* switch_name, std::string_view name) {
  for (const auto& feature : content::FeaturesFromSwitch(
           *base::CommandLine::ForCurrentProcess(), switch_name)) {
    if (feature == name) {
      return true;
    }
  }
  return false;
}

// Explicit Blink lists override the base feature state in each renderer.
bool IsLaunchFeatureEnabled(const base::Feature& feature,
                            std::string_view name) {
  if (FeatureSwitchContains(switches::kDisableBlinkFeatures, name)) {
    return false;
  }
  if (FeatureSwitchContains(switches::kEnableBlinkFeatures, name)) {
    return true;
  }
  return base::FeatureList::IsEnabled(feature);
}

#if BUILDFLAG(IS_LINUX)
// A Windows Session's renderers draw its fonts from the font data service,
// which keeps each face's place on a variable font's axes. Without it, they
// draw every such face at the font file's default, regular for a bold one.
std::optional<std::string_view> ValidateLaunchFonts(const Persona& persona) {
  if (persona.operating_system.name != "linux" &&
      !base::FeatureList::IsEnabled(features::kFontDataServiceLinux)) {
    return "fonts: the launch turns off the font data service the Persona's "
           "fonts are drawn from";
  }
  return std::nullopt;
}
#endif

// The field trial whose parameters Chrome gives renderers as Blink settings
// when the launch names none.
constexpr char kBlinkSettingsFieldTrial[] =
    "DisallowFetchForDocWrittenScriptsInMainFrame";

// Blink applies these settings to each page after its preferences, and they
// reach most of what a Persona decides there: pointer, hover and touch
// points, color scheme and motion, forced colors and dark mode, font sizes,
// the screen's size and WebGL. Blink skips empty entries.
bool HasLaunchBlinkSettings() {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (command_line.HasSwitch(blink::switches::kBlinkSettings)) {
    return !base::SplitStringPiece(
                command_line.GetSwitchValueASCII(blink::switches::kBlinkSettings),
                ",", base::KEEP_WHITESPACE, base::SPLIT_WANT_NONEMPTY)
                .empty();
  }
  base::FieldTrialParams params;
  return base::GetFieldTrialParams(kBlinkSettingsFieldTrial, &params);
}

std::optional<std::string_view> ValidateLaunchApis() {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (HasLaunchBlinkSettings()) {
    return "persona: the launch's Blink settings replace the Persona's page "
           "settings";
  }
  // Forced colors give pages this machine's palette instead of the Persona's
  // system colors.
  if (command_line.HasSwitch(switches::kForceHighContrast)) {
    return "systemColors: the launch forces high contrast colors";
  }
  // Font enumeration also requires the browser-side base feature.
  if (!base::FeatureList::IsEnabled(blink::features::kFontAccess) ||
      !IsLaunchFeatureEnabled(blink::features::kFontAccess, "FontAccess")) {
    return "fonts: the launch disables the local font access API";
  }
  // The explicit Blink disable list takes precedence over its enable list.
  if (FeatureSwitchContains(switches::kDisableBlinkFeatures,
                            "ScriptedSpeechSynthesis") ||
      (command_line.HasSwitch(switches::kDisableSpeechAPI) &&
       !FeatureSwitchContains(switches::kEnableBlinkFeatures,
                              "ScriptedSpeechSynthesis"))) {
    return "speech: the launch disables the Persona's speech synthesis API";
  }
  return std::nullopt;
}

// A Session's graphics are presented over SwiftShader through ANGLE, which
// the driver names on the command line on Linux, since headless Chrome turns
// the GPU off without a GL switch from Chromium 159. Another one leaves pages
// no WebGL on a machine without a GPU, and on one with a GPU would put that
// GPU under the Persona's values.
std::optional<std::string_view> ValidateLaunchGraphics(const Persona& persona) {
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (command_line.HasSwitch(switches::kDisable3DAPIs) ||
      command_line.HasSwitch(switches::kDisableWebGL)) {
    return "graphics: the launch disables WebGL required by the Persona";
  }
  if (command_line.HasSwitch(switches::kDisableWebGL2)) {
    return "graphics: the launch disables WebGL 2 required by the Persona";
  }
  const std::string angle =
      command_line.GetSwitchValueASCII(switches::kUseANGLE);
  if ((angle != gl::kANGLEImplementationSwiftShaderForWebGLName &&
       angle != gl::kANGLEImplementationSwiftShaderName) ||
      (command_line.HasSwitch(switches::kUseGL) &&
       command_line.GetSwitchValueASCII(switches::kUseGL) !=
           gl::kGLImplementationANGLEName) ||
      command_line.HasSwitch(switches::kDisableSoftwareRasterizer)) {
    return "graphics: the Persona's graphics require WebGL on SwiftShader";
  }
  // Implicit antialiasing needs an extension SwiftShader lacks, so no WebGL
  // context starts.
  if (command_line.GetSwitchValueASCII(switches::kWebglAntialiasingMode) ==
      "implicit") {
    return "graphics: the launch's WebGL antialiasing mode leaves no WebGL";
  }
  // Draft extensions come from this machine's ANGLE, not the Persona's GPU.
  if (command_line.HasSwitch(switches::kEnableWebGLDraftExtensions)) {
    return "graphics: the launch adds this machine's draft WebGL extensions";
  }
  // WebGL on WebGPU is drawn in the renderer, where the Persona's WebGL is not.
  if (IsLaunchFeatureEnabled(blink::features::kWebGLOnWebGPU,
                             "WebGLOnWebGPU")) {
    return "graphics: the launch draws WebGL over WebGPU";
  }
  if (!std::holds_alternative<PersonaGraphicsWebgpu>(persona.graphics.webgpu)) {
    return std::nullopt;
  }
  // The GPU service creates no adapter without WebGPU, as Chrome computes it.
  if (!command_line.HasSwitch(switches::kEnableUnsafeWebGPU) &&
      !base::FeatureList::IsEnabled(features::kWebGPUService)) {
    return "graphics/webgpu: the launch disables WebGPU required by the "
           "Persona";
  }
  // A forced power preference refuses SwiftShader's adapter, and the
  // compatibility mode gives devices this machine's compatibility limits.
  const std::string power =
      command_line.GetSwitchValueASCII(switches::kUseWebGPUPowerPreference);
  if (power == "force-low-power" || power == "force-high-performance") {
    return "graphics/webgpu: the launch's power preference leaves no adapter";
  }
  if (command_line.HasSwitch(switches::kForceWebGPUCompat)) {
    return "graphics/webgpu: the launch limits devices to WebGPU's "
           "compatibility mode";
  }
  // Developer features add adapter details the Persona holds no value for,
  // and blank its description. The disable list wins over the switch and the
  // enable list.
  if (!FeatureSwitchContains(switches::kDisableBlinkFeatures,
                             "WebGPUDeveloperFeatures") &&
      (command_line.HasSwitch(switches::kEnableWebGPUDeveloperFeatures) ||
       FeatureSwitchContains(switches::kEnableBlinkFeatures,
                             "WebGPUDeveloperFeatures"))) {
    return "graphics/webgpu: the launch's WebGPU developer features describe "
           "an adapter the Persona does not";
  }
  return std::nullopt;
}

std::optional<std::string_view> ValidateDisplay(const PersonaDisplay& display) {
  if (display.high_dynamic_range) {
    return "display/highDynamicRange: HDR output is not supported";
  }
  if (display.text_scale.value_or(1.0) != 1.0) {
    return "display/textScale: non-default text size is not supported";
  }
  if (display.available_left + display.available_width > display.width ||
      display.available_top + display.available_height > display.height) {
    return "display: the work area must fit inside the screen";
  }
  // The codec requires equal color and pixel depths. The measured SDR path
  // has three 8-bit color components.
  if (display.color_depth != 24) {
    return "display/colorDepth: only 24-bit SDR is supported";
  }
  if (display::Display::HasForceRasterColorProfile() ||
      display::HasForceDisplayColorProfile()) {
    return "display/colorGamut: conflicts with the browser's forced color "
           "profile";
  }
  return std::nullopt;
}

std::optional<std::string_view> ValidateHardware(
    const PersonaHardware& hardware) {
  // Native machine bounds include CPU affinity, not container quotas or a
  // reservation for this Session.
  if (hardware.concurrency > base::SysInfo::NumberOfProcessors()) {
    return "hardware/concurrency: exceeds the host's available processors";
  }
  if (std::holds_alternative<std::monostate>(hardware.device_memory)) {
    return "hardware/deviceMemory: an unavailable API cannot be presented";
  }
  // A Persona's reported memory sizes its renderers' heaps, and Chrome rounds
  // the same amount to `deviceMemory`, so an amount that rounds to another
  // bucket describes no real device.
  if (hardware.physical_memory &&
      DesktopDeviceMemory(static_cast<uint64_t>(*hardware.physical_memory)) !=
          std::get<double>(hardware.device_memory)) {
    return "hardware/physicalMemory: Chrome rounds it to another deviceMemory";
  }
  if (hardware.cpu_performance &&
      std::holds_alternative<std::monostate>(*hardware.cpu_performance)) {
    return "hardware/cpuPerformance: an unavailable API cannot be presented";
  }
  const auto& command_line = *base::CommandLine::ForCurrentProcess();
  if (command_line.HasSwitch(switches::kEnableLowEndDeviceMode)) {
    return "hardware/deviceMemory: low-end simulation cannot apply the "
           "assigned capacity";
  }
  blink::ApproximatedDeviceMemory::Initialize();
  if (std::get<double>(hardware.device_memory) >
      blink::ApproximatedDeviceMemory::GetApproximatedDeviceMemory()) {
    return "hardware/deviceMemory: exceeds the host's native memory bucket";
  }
  // Direct protocol callers can start this browser without the Engine's fixed
  // launcher. V8 accepts arbitrary flags, aliases, parameters and implications.
  // Supporting only a heap-flag allowlist would duplicate its parser without
  // proving that the remaining configuration preserves assigned constraints.
  // Until custom configurations are measured, refuse them without changing
  // regular profiles. Read effective overrides, including trials, as V8 does.
  std::string enabled, disabled;
  base::FeatureList::GetInstance()->GetFeatureOverrides(&enabled, &disabled);
  const auto has_v8_override = [](const std::string& features) {
    for (const auto feature : base::SplitStringPiece(
             features, ",", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
      if (feature.starts_with("V8Flag_")) {
        return true;
      }
    }
    return false;
  };
  if (!command_line.GetSwitchValueASCII("js-flags").empty() ||
      has_v8_override(enabled) || has_v8_override(disabled)) {
    return "hardware/deviceMemory: the browser's custom V8 settings are "
           "unsupported for assigned memory";
  }
  if (hardware.cpu_performance) {
    // Chrome's tier is an asynchronously refined capability class, not a
    // schedulable capacity. Matching device evidence remains admission work.
    if (!IsLaunchFeatureEnabled(blink::features::kCpuPerformance,
                                "CpuPerformance")) {
      return "hardware/cpuPerformance: conflicts with the disabled native "
             "API";
    }
  }
  return std::nullopt;
}

// The Persona's bucket and rollout percent only choose where Chrome's own
// `unload` rollout applies, so they need that rollout on. An allowlist with
// no hosts denies `unload` on every host, and the opt-out keeps it on every
// page, whatever the bucket.
std::optional<std::string_view> ValidateFieldTrials() {
  if (!base::FeatureList::IsEnabled(network::features::kDeprecateUnload) ||
      !base::FeatureList::IsEnabled(
          network::features::kDeprecateUnloadByBucket) ||
      (base::FeatureList::IsEnabled(
           network::features::kDeprecateUnloadByAllowList) &&
       network::features::kDeprecateUnloadAllowlist.Get().empty()) ||
      IsLaunchFeatureEnabled(blink::features::kDeprecateUnloadOptOut,
                             "DeprecateUnloadOptOut") ||
      base::CommandLine::ForCurrentProcess()->HasSwitch(
          network::switches::kForcePermissionPolicyUnloadDefaultEnabled)) {
    return "fieldTrials: the unload bucket and rollout percent require the "
           "native unload deprecation, which the launch settings turn off";
  }
  return std::nullopt;
}

// Whether the context's proxy, read as CreateBrowserContext reads it, is one
// its pages' UDP sockets can send through. Without one, or with an empty one,
// the context connects directly.
bool UdpSocketsCanUseProxy(
    const std::optional<std::string>& proxy_server,
    const std::optional<std::string>& proxy_bypass_list) {
  if (!proxy_server) {
    return false;
  }
  net::ProxyConfig::ProxyRules rules;
  rules.ParseFromString(*proxy_server);
  if (proxy_bypass_list) {
    rules.bypass_rules.ParseFromString(*proxy_bypass_list);
  }
  return ProxyRulesCarryUdp(rules);
}

// A browser version less its patch number, its build: "159.0.8154" of
// "159.0.8154.113". The Persona schema admits four numbers alone.
std::string_view BuildOf(std::string_view version) {
  return version.substr(0, version.rfind('.'));
}

// Decodes a Persona and checks that this browser, as launched, presents all
// of it, or names the first field it cannot.
base::expected<AdmittedPersona, std::string> AdmitPersona(base::Value value) {
  auto decoded = DecodePersona(std::move(value));
  if (!decoded.has_value()) {
    return base::unexpected(
        base::StrCat({decoded.error().path, ": ", decoded.error().reason}));
  }
  // Chrome's stable channels release one build under another patch number on
  // one system than on another, as 159.0.8154.112 on Linux and 159.0.8154.113
  // on Windows and macOS. A Linux Persona may name any version of this
  // browser's build, which its Session then gives as its full version; a
  // Persona of another system names this browser's own version.
  const std::string_view running = version_info::GetVersionNumber();
  if (decoded->operating_system.name != "linux" &&
      decoded->browser_version != running) {
    return base::unexpected(
        base::StrCat({"browserVersion: must match ", running}));
  }
  if (BuildOf(decoded->browser_version) != BuildOf(running)) {
    return base::unexpected(base::StrCat(
        {"browserVersion: must be a version of build ", BuildOf(running)}));
  }

  if (const auto error = ValidateOperatingSystem(*decoded)) {
    return base::unexpected(std::string(*error));
  }
  if (const auto error = ValidateLinuxSpeechMediaAndAudio(*decoded)) {
    return base::unexpected(std::string(*error));
  }
  if (const auto error = ValidateLinuxGraphics(*decoded)) {
    return base::unexpected(std::string(*error));
  }
  if (const auto error = ValidateLinuxFonts(*decoded)) {
    return base::unexpected(std::string(*error));
  }
  if (const auto error = ValidateLaunchApis()) {
    return base::unexpected(std::string(*error));
  }
#if BUILDFLAG(IS_LINUX)
  if (const auto error = ValidateLaunchFonts(*decoded)) {
    return base::unexpected(std::string(*error));
  }
#endif
  if (const auto error = ValidateLaunchGraphics(*decoded)) {
    return base::unexpected(std::string(*error));
  }

  // The supported desktop identity is Chrome's reduced default. Custom launch
  // identity is left available to ordinary contexts, not silently ignored.
  if (embedder_support::GetUserAgentFromCommandLine().has_value() ||
      !base::FeatureList::IsEnabled(
          blink::features::kReduceUserAgentMinorVersion)) {
    return base::unexpected(
        "operatingSystem: assigned identity requires the reduced native "
        "User-Agent without a custom launch override");
  }

  if (const auto error = ValidateHardware(decoded->hardware)) {
    return base::unexpected(std::string(*error));
  }

  if (const auto error = ValidateDisplay(decoded->display)) {
    return base::unexpected(std::string(*error));
  }
  if (const auto error = ValidateLinuxDisplay(*decoded)) {
    return base::unexpected(std::string(*error));
  }

  if (const auto error = ValidateFieldTrials()) {
    return base::unexpected(std::string(*error));
  }

  auto window = ComputeSessionWindow(*decoded);
  if (!window.has_value()) {
    return base::unexpected(std::string(window.error()));
  }
  return AdmittedPersona{std::move(*decoded), std::move(*window)};
}

#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
std::unique_ptr<SessionSettings> LoadLanguageSettings(
    std::optional<AdmittedPersona> admitted,
    std::optional<std::string> timezone,
    std::optional<std::vector<std::string>> languages,
    bool proxy_carries_udp) {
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
      std::move(admitted), std::move(timezone), std::move(languages),
      std::move(locale_pack), proxy_carries_udp);
}
#endif

// Loads a Session's settings, which reads its locale pack, and checks that
// the browser has the fonts the Session presents: its pages find no other,
// so without them they would find none. A Session without a Persona presents
// the machine's fonts.
base::expected<std::unique_ptr<SessionSettings>, std::string> LoadSettings(
    std::optional<AdmittedPersona> admitted,
    std::optional<std::string> timezone,
    std::optional<std::vector<std::string>> languages,
    bool proxy_carries_udp) {
  std::unique_ptr<SessionSettings> settings;
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
  if (languages) {
    settings = LoadLanguageSettings(std::move(admitted), std::move(timezone),
                                    std::move(languages), proxy_carries_udp);
    if (!settings) {
      return base::unexpected(
          "languages: first language requires a readable native locale pack");
    }
  }
#endif
  if (!settings) {
    settings = std::make_unique<SessionSettings>(
        std::move(admitted), std::move(timezone), std::nullopt, base::File(),
        proxy_carries_udp);
  }
  if (!settings->presented) {
    return settings;
  }
  // A Linux Session's font set is checked as it loads, in CreateContext.
  const base::FilePath directory = SessionFonts::Directory();
  for (const auto& file : settings->presented->fonts()->files()) {
    if (!base::PathExists(directory.AppendASCII(file))) {
      return base::unexpected(
          base::StrCat({"fonts: the browser's bundled fonts are missing from ",
                        directory.AsUTF8Unsafe()}));
    }
  }
  return settings;
}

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

// Page.navigate's answer for a navigation sent through a page, given as
// Xrio.navigateThrough's. A session that goes before it answers, which drops
// the answer, refuses the command instead.
class AnsweredNavigation final
    : public content::protocol::Page::Backend::NavigateCallback {
 public:
  explicit AnsweredNavigation(
      std::unique_ptr<content::protocol::Xrio::Backend::NavigateThroughCallback>
          callback)
      : callback_(std::move(callback)) {}
  AnsweredNavigation(const AnsweredNavigation&) = delete;
  AnsweredNavigation& operator=(const AnsweredNavigation&) = delete;
  ~AnsweredNavigation() override {
    if (callback_) {
      callback_->sendFailure(Response::ServerError(
          "The page's DevTools session ended before the navigation was "
          "answered"));
    }
  }

  void sendSuccess(const std::string& frame_id,
                   std::optional<std::string> loader_id,
                   std::optional<std::string> error_text,
                   std::optional<bool> is_download) override {
    std::exchange(callback_, nullptr)
        ->sendSuccess(frame_id, std::move(loader_id), std::move(error_text),
                      is_download);
  }
  void sendFailure(const Response& response) override {
    std::exchange(callback_, nullptr)->sendFailure(response);
  }
  void fallThrough() override {
    std::exchange(callback_, nullptr)
        ->sendFailure(Response::ServerError("The page could not navigate"));
  }

 private:
  std::unique_ptr<content::protocol::Xrio::Backend::NavigateThroughCallback>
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
    std::optional<bool> proxy_carries_udp,
    std::unique_ptr<CreateSessionContextCallback> callback) {
  // Only a build for Linux or ChromeOS applies a Persona. Elsewhere a Session
  // presents the machine itself, so a Persona given there is refused rather
  // than accepted and left unapplied, which would tell the caller a device is
  // presented. It is refused before the command's other checks, so that a
  // request with one hears why whatever its other settings ask; only
  // DevTools' decoding of the parameters' types comes before it.
#if !BUILDFLAG(IS_LINUX) && !BUILDFLAG(IS_CHROMEOS)
  if (persona) {
    callback->sendFailure(Response::InvalidParams(
        "persona: this build applies no Persona; a Session on this system "
        "presents the machine itself, so make it without one"));
    return;
  }
#endif
  // Only a proxy can carry the context's UDP, the machine never does, and
  // only one its pages' UDP sockets can use.
  if (proxy_carries_udp.value_or(false) &&
      !UdpSocketsCanUseProxy(proxy_server, proxy_bypass_list)) {
    callback->sendFailure(Response::InvalidParams(
        "proxyCarriesUdp: requires a proxyServer whose proxy for UDP is one "
        "HTTP proxy given by its IP address, with no fallback after it"));
    return;
  }
  // Without a Persona, the Session presents the machine itself, and only its
  // own settings are checked.
  std::optional<AdmittedPersona> admitted;
  if (persona) {
    auto admission = AdmitPersona(base::Value(std::move(*persona)));
    if (!admission.has_value()) {
      callback->sendFailure(Response::InvalidParams(admission.error()));
      return;
    }
    admitted = std::move(*admission);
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
    // The limit language::GetLanguagesWithMaxCount cuts the list to.
    const int max_count = language::kMaxAcceptLanguage.Get();
    if (base::FeatureList::IsEnabled(language::kReduceAcceptLanguageCount) &&
        max_count > 0 &&
        language_list->size() > static_cast<size_t>(max_count)) {
      callback->sendFailure(Response::InvalidParams(
          "languages: exceeds the native language count limit"));
      return;
    }
#endif
  }
  // Reading the locale pack and checking the fonts must not block other
  // commands or delay browser shutdown. A weak reply also drops the request
  // if its DevTools owner has gone away.
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE,
      {base::MayBlock(), base::TaskShutdownBehavior::CONTINUE_ON_SHUTDOWN},
      base::BindOnce(&LoadSettings, std::move(admitted), std::move(timezone),
                     std::move(language_list),
                     proxy_carries_udp.value_or(false)),
      base::BindOnce(&SessionContextHandler::CreateContext,
                     weak_factory_.GetWeakPtr(), std::move(proxy_server),
                     std::move(proxy_bypass_list), std::move(callback)));
}

void SessionContextHandler::CreateContext(
    std::optional<std::string> proxy_server,
    std::optional<std::string> proxy_bypass_list,
    std::unique_ptr<CreateSessionContextCallback> callback,
    base::expected<std::unique_ptr<SessionSettings>, std::string> settings) {
  if (!settings.has_value()) {
    callback->sendFailure(Response::InvalidParams(settings.error()));
    return;
  }
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
  if (const auto& presented = (*settings)->presented;
      presented && !presented->fonts()->linux_font_set().empty()) {
    const auto& fonts = presented->fonts();
    const std::string font_set = fonts->linux_font_set();
    const std::string family = fonts->system_ui_family();
    MatchLinuxSystemUiFamily(
        font_set, family,
        base::BindOnce(&SessionContextHandler::CreateLinuxContext,
                       weak_factory_.GetWeakPtr(), std::move(proxy_server),
                       std::move(proxy_bypass_list), std::move(callback),
                       std::move(*settings)));
    return;
  }
#endif
  CreateBrowserContext(std::move(proxy_server), std::move(proxy_bypass_list),
                       std::move(callback), std::move(*settings));
}

#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
void SessionContextHandler::CreateLinuxContext(
    std::optional<std::string> proxy_server,
    std::optional<std::string> proxy_bypass_list,
    std::unique_ptr<CreateSessionContextCallback> callback,
    std::unique_ptr<SessionSettings> settings,
    LinuxFamilyMatch system_ui_family) {
  switch (system_ui_family) {
    case LinuxFamilyMatch::kSetNotLoaded:
      callback->sendFailure(Response::InvalidParams(base::StrCat(
          {"fonts: the browser cannot load its bundled font set from ",
           SessionFonts::Directory()
               .AppendASCII(settings->presented->fonts()->linux_font_set())
               .value()})));
      return;
    case LinuxFamilyMatch::kNotMatched:
      callback->sendFailure(Response::InvalidParams(
          "linuxDesktop/systemUiFamily: Chrome on Linux names system-ui only "
          "by a family its desktop's font set matches"));
      return;
    case LinuxFamilyMatch::kMatched:
      break;
  }
  CreateBrowserContext(std::move(proxy_server), std::move(proxy_bypass_list),
                       std::move(callback), std::move(settings));
}
#endif

void SessionContextHandler::CreateBrowserContext(
    std::optional<std::string> proxy_server,
    std::optional<std::string> proxy_bypass_list,
    std::unique_ptr<CreateSessionContextCallback> callback,
    std::unique_ptr<SessionSettings> settings) {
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

Response SessionContextHandler::SetEarlyHintsIgnored(
    const std::string& browser_context_id,
    bool ignored) {
  content::BrowserContext* context = nullptr;
  const Response response =
      content::protocol::BrowserHandler::FindBrowserContext(browser_context_id,
                                                            &context);
  if (!response.IsSuccess()) {
    return response;
  }
  SetIgnoresEarlyHints(*context, ignored);
  return Response::Success();
}

void SessionContextHandler::NavigateThrough(
    const std::string& target_id,
    const std::string& url,
    const std::string& through,
    const std::string& referrer,
    std::optional<std::string> referrer_policy,
    std::unique_ptr<NavigateThroughCallback> callback) {
  scoped_refptr<content::DevToolsAgentHost> host =
      content::DevToolsAgentHost::GetForId(target_id);
  content::WebContents* web_contents =
      host && host->GetType() == content::DevToolsAgentHost::kTypePage
          ? host->GetWebContents()
          : nullptr;
  if (!web_contents) {
    callback->sendFailure(
        Response::InvalidParams("No page with the given target id found"));
    return;
  }
  const GURL to(url);
  if (!to.is_valid() || !to.SchemeIsHTTPOrHTTPS()) {
    callback->sendFailure(
        Response::InvalidParams("The URL is not a valid http or https URL"));
    return;
  }
  // An https page alone: an http one could be upgraded to https before it is
  // sent, which would make its request one the network service does not
  // answer.
  const GURL from(through);
  if (!from.is_valid() || !from.SchemeIs(url::kHttpsScheme) ||
      from.has_ref()) {
    callback->sendFailure(Response::InvalidParams(
        "The page to send the navigation through is not a valid https URL "
        "without a fragment"));
    return;
  }
  // Another page than the one sent through: a redirect to that page itself
  // would lead to a later request for it, which the network service does not
  // answer.
  if (to.GetWithoutRef() == from) {
    callback->sendFailure(Response::InvalidParams(
        "The URL is the page to send the navigation through"));
    return;
  }
  // A referring page, as a link that leads through a redirecting page has:
  // the navigation starts from its origin, and takes the place of the blank
  // page a new tab shows, as that link opened in a new tab does.
  if (const GURL referring(referrer);
      !referring.is_valid() || !referring.SchemeIsHTTPOrHTTPS()) {
    callback->sendFailure(Response::InvalidParams(
        "The referrer is not a valid http or https URL"));
    return;
  }
  // A Session's page alone, whose navigations from DevTools start as a link
  // on their referrer's page does.
  if (!IsSessionContext(*web_contents->GetBrowserContext())) {
    callback->sendFailure(
        Response::InvalidParams("The page is not in a Session's context"));
    return;
  }
  std::vector<content::protocol::PageHandler*> pages =
      content::protocol::PageHandler::ForAgentHost(
          static_cast<content::DevToolsAgentHostImpl*>(host.get()));
  if (pages.empty()) {
    callback->sendFailure(Response::InvalidParams(
        "No DevTools session is attached to the page"));
    return;
  }
  // The navigation Page.navigate starts takes the redirect as it starts, in
  // this call, so no other navigation can take it, and none is left after.
  ScopedAnsweredRedirect answered(*web_contents, {from, to});
  pages.front()->Navigate(
      from.spec(), referrer, /*transition_type=*/std::nullopt,
      /*frame_id=*/std::nullopt, std::move(referrer_policy),
      std::make_unique<AnsweredNavigation>(std::move(callback)));
}

}  // namespace xrio
