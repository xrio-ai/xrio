// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_SETTINGS_H_
#define XRIO_BROWSER_SESSION_SETTINGS_H_

#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/containers/flat_map.h"
#include "base/files/file.h"
#include "base/files/platform_file.h"
#include "base/functional/callback.h"
#include "base/memory/read_only_shared_memory_region.h"
#include "base/memory/scoped_refptr.h"
#include "base/supports_user_data.h"
#include "base/time/time.h"
#include "content/common/content_export.h"
#include "third_party/blink/public/common/user_agent/user_agent_metadata.h"
#include "third_party/blink/public/mojom/css/preferred_color_scheme.mojom-shared.h"
#include "third_party/blink/public/mojom/font_access/font_access.mojom-shared.h"
#include "xrio/browser/window_geometry.h"
#include "xrio/common/persona.h"

namespace base {
class CommandLine;
}

namespace content {
class BrowserContext;
struct ChildProcessLauncherFileData;
}  // namespace content

namespace display {
struct ScreenInfos;
}

namespace blink {
struct ColorProviderColorMaps;
struct RendererPreferences;
namespace web_pref {
struct WebPreferences;
}
}  // namespace blink

namespace xrio {

class SessionFonts;

// A decoded Persona the browser can present, with the window laid out from
// it.
struct AdmittedPersona {
  Persona persona;
  SessionWindowGeometry window;
};

// The BrowserContext owns these settings so other Sessions cannot read them.
// Hardware validation excludes null APIs before construction.
//
// A Session without a Persona presents the machine itself: every value a
// Persona sets is Chrome's own, as for a context without Session settings,
// but for speech voices, which it lists through its own speech controller,
// none of the machine's (session_speech.h). The Session's own settings, its
// timezone, languages and whether its proxy carries UDP, apply as they do
// with a Persona.
class CONTENT_EXPORT SessionSettings final
    : public base::SupportsUserData::Data {
 public:
  // The Persona a Session presents, with the window laid out from it and the
  // values the browser takes from it once. A Session holds all of it or none
  // of it, so whether a Session presents a Persona has one answer: whether it
  // holds one of these.
  class CONTENT_EXPORT PresentedPersona final {
   public:
    // The Session's languages choose the locale of Chrome's interface,
    // which the Persona's fonts follow.
    PresentedPersona(AdmittedPersona admitted,
                     const std::optional<std::vector<std::string>>& languages);
    ~PresentedPersona();

    // The fonts the Session's pages find, which its renderers' font services
    // read. Never null.
    const scoped_refptr<const SessionFonts>& fonts() const { return fonts_; }

    const Persona persona;
    const SessionWindowGeometry window;

   private:
    friend class SessionSettings;

    const std::string navigator_platform_;
    const std::string graphics_;
    const std::string user_agent_;
    const blink::UserAgentMetadata user_agent_metadata_;
    const scoped_refptr<const SessionFonts> fonts_;
  };

  // Takes the admitted Persona, or none for a Session that presents the
  // machine, the Session's optional locale settings, and whether its proxy
  // carries UDP.
  SessionSettings(std::optional<AdmittedPersona> admitted,
                  std::optional<std::string> timezone,
                  std::optional<std::vector<std::string>> languages,
                  base::File locale_pack = base::File(),
                  bool proxy_carries_udp = false);
  ~SessionSettings() override;

  // Returns null for contexts created without Session settings.
  static const SessionSettings* Get(const content::BrowserContext& context);

  // The Persona the context's Session presents; null for a Session without
  // one and for a context without Session settings. Code that holds a
  // context asks whether its Session presents a Persona here, and only here.
  static const PresentedPersona* GetPresentedPersona(
      const content::BrowserContext& context);

  // Attaches settings once, before returning the context to its caller.
  static void Attach(content::BrowserContext& context,
                     std::unique_ptr<SessionSettings> settings);

  // Sends only the assigned zone to a renderer owned by this context.
  static void AppendTimezoneSwitch(const content::BrowserContext& context,
                                   base::CommandLine& command_line);

  // Delivers the frozen desktop platform before any renderer code runs.
  static void AppendPlatformSwitch(const content::BrowserContext& context,
                                   base::CommandLine& command_line);

  // Native defaults for pages, workers and requests; explicit overrides win.
  static std::string GetUserAgent(const content::BrowserContext& context,
                                  std::string native_value);
  static blink::UserAgentMetadata GetUserAgentMetadata(
      const content::BrowserContext& context,
      blink::UserAgentMetadata native_value);

  // Supplies native hardware and isolate sizing before renderer startup.
  static void AppendHardwareSwitches(const content::BrowserContext& context,
                                     base::CommandLine& command_line);

  // Supplies the Persona's per-installation unload bucket and rollout
  // percent, which process-wide feature parameters cannot carry for one
  // Session.
  static void AppendFieldTrialSwitches(const content::BrowserContext& context,
                                       base::CommandLine& command_line);

  // Supplies the kinds of media device the Persona has, which the renderer
  // lists in place of the host's.
  static void AppendMediaDevicesSwitch(const content::BrowserContext& context,
                                       base::CommandLine& command_line);

  // The Persona's GPU, encoded for the GPU service, which presents it to the
  // WebGL and WebGPU contexts of the context's renderers. Empty for contexts
  // that present no Persona.
  static std::string GetGraphics(const content::BrowserContext& context);

  // Supplies what the Persona's GPU and operating system decode and encode,
  // which the renderer answers from in place of the host's GPU.
  static void AppendMediaSwitches(const content::BrowserContext& context,
                                  base::CommandLine& command_line);

  // Supplies the Persona's audio output device and the output latency it
  // reports for each latency hint, which Web Audio presents in the renderer.
  static void AppendAudioSwitches(const content::BrowserContext& context,
                                  base::CommandLine& command_line);

  // Uses the assigned bucket on browser-generated Client Hints as well.
  static float GetDeviceMemory(const content::BrowserContext& context,
                               float native_value);

  // An omitted tier keeps the browser's native preference and measurement.
  static std::optional<int> GetCpuPerformance(
      const content::BrowserContext& context);

  // Replaces host input and accessibility preferences, and Chrome's default
  // fonts, for assigned Sessions.
  static void ApplyWebPreferences(const content::BrowserContext& context,
                                  blink::web_pref::WebPreferences& preferences);

  // Replaces the host's system font and text layout with the Persona's, and,
  // for a Linux Persona, the selection colors with its desktop theme's. Tells
  // the renderer whether the Session's proxy carries UDP, with a Persona or
  // without.
  static void ApplyRendererPreferences(const content::BrowserContext& context,
                                       blink::RendererPreferences& preferences);

  // Marks the renderer as a Session's, whose fonts come from the Session,
  // and supplies the faces it draws wider than their fonts' design, so that
  // a bundled font's advance is the presented font's.
  static void AppendFontSwitches(const content::BrowserContext& context,
                                 base::CommandLine& command_line);

  // A Local Font Access reply that gives a Session's pages the table of its
  // faces in place of the host's, once they may list fonts; the reply
  // itself for contexts that present no Persona.
  using LocalFontsReply =
      base::OnceCallback<void(blink::mojom::FontEnumerationStatus,
                              base::ReadOnlySharedMemoryRegion)>;
  static LocalFontsReply ListSessionFonts(
      const content::BrowserContext& context,
      LocalFontsReply reply);

  // The keyboard layout map a Session's pages read, in place of the host's:
  // its Persona's layout's, as Chrome on the Persona's operating system gives
  // it; nullopt for any other context, whose pages read the host's.
  static std::optional<base::flat_map<std::string, std::string>>
  GetKeyboardLayoutMap(const content::BrowserContext& context);

  // Gives a Windows Session's pages the CSS system colors of Chrome on
  // Windows, in place of those Chromium gives on the host.
  static void ApplyColorProviderColorMaps(
      const content::BrowserContext& context,
      blink::ColorProviderColorMaps& maps);

  // Keeps initial loads, navigation updates and preference hints in agreement.
  static blink::mojom::PreferredColorScheme GetColorScheme(
      const content::BrowserContext& context,
      blink::mojom::PreferredColorScheme native_value);

  // Keeps native rendering and screen APIs on one assigned display snapshot.
  static display::ScreenInfos GetScreenInfos(
      const content::BrowserContext& context,
      display::ScreenInfos native_value);

  // Browser requests use the same scale as the renderer, before page zoom.
  static double GetDeviceScaleFactor(const content::BrowserContext& context,
                                     double native_value);

  // Supplies only an assigned renderer locale, after the browser's default.
  static void AppendLanguageSwitch(const content::BrowserContext& context,
                                   base::CommandLine& command_line);

  // Returns the assigned preference list without the incognito rewrite.
  static std::optional<std::string> GetLanguageList(
      const content::BrowserContext& context);

  // Uses native expansion and quality weights for the assigned HTTP default.
  static std::optional<std::string> GetAcceptLanguage(
      const content::BrowserContext& context);

  // Gives the launcher an owned duplicate of the accepted native locale pack.
  static void AppendLocaleFile(const content::BrowserContext& context,
                               content::ChildProcessLauncherFileData& files);

  const std::optional<std::string> timezone;
  const std::optional<std::vector<std::string>> languages;
  // Whether the context's proxy carries UDP, answering bound UDP proxying on
  // its own address: under a WebRTC IP handling policy without non-proxied
  // UDP, the Session's pages then send WebRTC's UDP through it.
  const bool proxy_carries_udp;
  // When the Session began, which a Linux Session's WebAuthn capabilities
  // wait on. Declared before `presented`, so that it is taken before the
  // browser derives the Persona's values, whose time the wait counts.
  const base::TimeTicks created = base::TimeTicks::Now();
  // The Persona the Session presents; nullopt for a Session that presents
  // the machine, whose pages find its fonts and its window.
  const std::optional<PresentedPersona> presented;

 private:
  const base::ScopedPlatformFile locale_pack_;
};

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_SETTINGS_H_
