// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_voices.h"

#include <string>
#include <utility>

#include "build/build_config.h"
#include "content/browser/speech/tts_controller_impl.h"
#include "content/public/browser/tts_controller.h"
#include "content/public/browser/tts_platform.h"
#include "net/base/network_change_notifier.h"
#include "xrio/browser/session_context.h"
#include "xrio/browser/session_settings.h"

namespace xrio {
namespace {

struct NetworkVoice {
  const char* name;
  const char* lang;
};

// The voices of Google Chrome's network speech extension, in the order of its
// manifest (chrome/browser/resources/network_speech_synthesis/mv3/
// manifest.json), which Chrome lists after the device's own. Two names
// separate "Google" with a no-break space, as the manifest does.
constexpr NetworkVoice kGoogleNetworkVoices[] = {
    {"Google Deutsch", "de-DE"},
    {"Google US English", "en-US"},
    {"Google UK English Female", "en-GB"},
    {"Google UK English Male", "en-GB"},
    {"Google español", "es-ES"},
    {"Google español de Estados Unidos", "es-US"},
    {"Google français", "fr-FR"},
    {"Google हिन्दी", "hi-IN"},
    {"Google Bahasa Indonesia", "id-ID"},
    {"Google italiano", "it-IT"},
    {"Google 日本語", "ja-JP"},
    {"Google 한국의", "ko-KR"},
    {"Google Nederlands", "nl-NL"},
    {"Google polski", "pl-PL"},
    {"Google português do Brasil", "pt-BR"},
    {"Google русский", "ru-RU"},
    {"Google\u00a0普通话（中国大陆）", "zh-CN"},
    {"Google\u00a0粤語（香港）", "zh-HK"},
    {"Google 國語（臺灣）", "zh-TW"},
};

content::VoiceData Voice(std::string name, std::string lang, bool remote) {
  content::VoiceData voice;
  voice.name = std::move(name);
  voice.lang = std::move(lang);
  voice.remote = remote;
  // No engine of the browser speaks these voices, so speech goes to the
  // controller's platform, as Chrome sends it for a voice name it does not
  // have. A Session's controller has no speech service (session_speech.h).
  voice.native = true;
  return voice;
}

// The platform the tests give in place of the machine's.
content::TtsPlatform* g_machine_speech_for_testing = nullptr;

// Only a build for Linux or ChromeOS applies a Persona; on any other system
// a Session without one presents the machine (session_context_handler.cc).
constexpr bool kBuildAppliesPersonas =
    BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS);

void AddNetworkVoices(bool allow_remote_voices,
                      std::vector<content::VoiceData>& voices) {
  // Chrome drops them twice: its extension engine lists none while the host
  // is offline, and the controller drops remote voices while its flag, read
  // from the connection when the controller is created and on each change,
  // says the host is offline or on a cellular connection
  // (TtsControllerImpl::OnNetworkChanged).
  if (allow_remote_voices && !net::NetworkChangeNotifier::IsOffline()) {
    for (const auto& voice : kGoogleNetworkVoices) {
      voices.push_back(Voice(voice.name, voice.lang, /*remote=*/true));
    }
  }
}

}  // namespace

content::TtsPlatform* MachineSpeechPlatform(
    const content::BrowserContext& context) {
  if (!IsSessionContext(context) ||
      SessionSettings::GetPresentedPersona(context)) {
    return nullptr;
  }
  if (g_machine_speech_for_testing) {
    return g_machine_speech_for_testing;
  }
  return kBuildAppliesPersonas ? nullptr : content::TtsPlatform::GetInstance();
}

bool MachineSpeechLoading(const content::BrowserContext& context) {
  content::TtsPlatform* machine = MachineSpeechPlatform(context);
  return machine && machine->PlatformImplSupported() &&
         !machine->PlatformImplInitialized();
}

void StartMachineSpeech() {
  if (!kBuildAppliesPersonas) {
    content::TtsControllerImpl::GetInstance()->SetTtsPlatform(
        content::TtsPlatform::GetInstance());
  }
}

ScopedMachineSpeechForTesting::ScopedMachineSpeechForTesting(
    content::TtsPlatform* platform)
    : previous_(g_machine_speech_for_testing) {
  g_machine_speech_for_testing = platform;
}

ScopedMachineSpeechForTesting::~ScopedMachineSpeechForTesting() {
  g_machine_speech_for_testing = previous_;
}

bool ListSessionVoices(const content::BrowserContext* context,
                       bool allow_remote_voices,
                       std::vector<content::VoiceData>& voices) {
  if (!context) {
    return false;
  }
  if (const auto* presented = SessionSettings::GetPresentedPersona(*context)) {
    for (const auto& voice : presented->persona.speech.voices) {
      voices.push_back(Voice(voice.name, voice.lang, /*remote=*/false));
    }
    AddNetworkVoices(allow_remote_voices, voices);
    return true;
  }
  content::TtsPlatform* machine = MachineSpeechPlatform(*context);
  if (!machine) {
    return false;
  }
  // As Chrome's controller lists them (TtsControllerImpl::GetVoices): the
  // platform's voices once it has read them, which it started doing as the
  // browser started (StartMachineSpeech), then Google Chrome's network
  // voices, in the platform's final order.
  if (machine->PlatformImplSupported() && machine->PlatformImplInitialized()) {
    machine->GetVoices(&voices);
  }
  AddNetworkVoices(allow_remote_voices, voices);
  machine->FinalizeVoiceOrdering(voices);
  return true;
}

}  // namespace xrio
