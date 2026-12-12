// SPDX-License-Identifier: AGPL-3.0-only
// Included after Chromium's controller fixture, whose platform and engine
// stand in for the host's voices.
#include <cstddef>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/files/scoped_temp_dir.h"
#include "base/run_loop.h"
#include "net/base/mock_network_change_notifier.h"
#include "net/base/network_change_notifier.h"
#include "xrio/browser/session_context.h"
#include "xrio/browser/session_settings.h"
#include "xrio/browser/session_voices.h"
#include "xrio/common/persona.h"

namespace content {

namespace {

constexpr char kDavid[] = "Microsoft David - English (United States)";
constexpr char kHedda[] = "Microsoft Hedda - German (Germany)";
constexpr char kJon[] = "Microsoft Jon - Norwegian (Bokmål)";

// Google Chrome's network voices. The acceptance tests compare their names,
// languages and order with Chrome on Windows'.
constexpr size_t kNetworkVoices = 19;

std::unique_ptr<TestBrowserContext> CreateSpeakingSession(
    std::vector<xrio::PersonaSpeechVoicesItem> voices) {
  xrio::Persona persona;
  persona.speech.voices = std::move(voices);
  auto context = std::make_unique<TestBrowserContext>();
  xrio::SessionSettings::Attach(
      *context, std::make_unique<xrio::SessionSettings>(
                    xrio::AdmittedPersona{std::move(persona),
                                          xrio::SessionWindowGeometry()},
                    std::nullopt, std::nullopt));
  return context;
}

// A Session without a Persona, marked as Chrome marks one: on a build that
// applies no Persona, it presents the machine.
std::unique_ptr<TestBrowserContext> CreateMachineSession(
    const base::FilePath& user_data_directory) {
  auto context = std::make_unique<TestBrowserContext>();
  context->set_is_off_the_record(true);
  xrio::MarkSessionContext(*context, user_data_directory);
  return context;
}

// What a page reads of each voice, besides whether it is the default.
struct ListedVoice {
  std::string name;
  std::string lang;
  bool remote;

  bool operator==(const ListedVoice&) const = default;
};

// The first `count` voices, as a page reads them.
std::vector<ListedVoice> Listed(const std::vector<VoiceData>& voices,
                                size_t count) {
  std::vector<ListedVoice> listed;
  for (size_t i = 0; i < count && i < voices.size(); ++i) {
    listed.push_back({voices[i].name, voices[i].lang, voices[i].remote});
  }
  return listed;
}

std::vector<ListedVoice> Listed(const std::vector<VoiceData>& voices) {
  return Listed(voices, voices.size());
}

// Expects Chrome's network voices, all remote, after the first `own` voices.
void ExpectNetworkVoicesAfter(const std::vector<VoiceData>& voices,
                              size_t own) {
  ASSERT_EQ(voices.size(), own + kNetworkVoices);
  for (size_t i = own; i < voices.size(); ++i) {
    EXPECT_TRUE(voices[i].remote) << voices[i].name;
  }
}

// The host's own voices: one from its speech platform, one remote voice of
// an extension engine.
void GiveTheHostVoices(MockTtsPlatformImpl& platform,
                       MockTtsEngineDelegate& engine) {
  VoiceData platform_voice;
  platform_voice.name = "eSpeak English";
  platform_voice.lang = "en";
  platform_voice.native = true;
  platform.set_voices({platform_voice});
  VoiceData engine_voice;
  engine_voice.name = "Extension Voice";
  engine_voice.lang = "en-US";
  engine_voice.engine_id = "extension";
  engine_voice.remote = true;
  engine.set_voices({engine_voice});
}

// Delivers a change of the host's connection as the host's notifier does.
void ChangeTheHostsConnection(net::test::MockNetworkChangeNotifier& notifier,
                              net::NetworkChangeNotifier::ConnectionType type) {
  notifier.SetConnectionType(type);
  net::NetworkChangeNotifier::NotifyObserversOfNetworkChangeForTests(type);
  base::RunLoop().RunUntilIdle();
}

}  // namespace

TEST_F(TtsControllerTest, XrioSessionListsItsVoicesInsteadOfTheHosts) {
  GiveTheHostVoices(*platform_impl(), *engine_delegate());
  auto session = CreateSpeakingSession(
      {{kHedda, "de-DE"}, {kDavid, "en-US"}, {kJon, "nb-NO"}});

  std::vector<VoiceData> voices;
  controller()->GetVoices(session.get(), GURL(), &voices);

  EXPECT_EQ(Listed(voices, 3),
            (std::vector<ListedVoice>{{kHedda, "de-DE", false},
                                      {kDavid, "en-US", false},
                                      {kJon, "nb-NO", false}}));
  ExpectNetworkVoicesAfter(voices, 3);

  // A context without Session settings, and a Session without a Persona, list
  // what the controller they are given lists: here the host's. A Session's
  // own controller has no speech service, so it lists none.
  TestBrowserContext machine;
  xrio::SessionSettings::Attach(machine,
                                std::make_unique<xrio::SessionSettings>(
                                    std::nullopt, std::nullopt, std::nullopt));
  for (BrowserContext* context :
       {static_cast<BrowserContext*>(browser_context()),
        static_cast<BrowserContext*>(&machine)}) {
    std::vector<VoiceData> host_voices;
    controller()->GetVoices(context, GURL(), &host_voices);
    EXPECT_EQ(Listed(host_voices),
              (std::vector<ListedVoice>{{"eSpeak English", "en", false},
                                        {"Extension Voice", "en-US", true}}));
  }
}

TEST_F(TtsControllerTest, XrioSessionWithoutVoicesListsTheNetworkVoices) {
  GiveTheHostVoices(*platform_impl(), *engine_delegate());
  auto session = CreateSpeakingSession({});

  std::vector<VoiceData> voices;
  controller()->GetVoices(session.get(), GURL(), &voices);

  ASSERT_NO_FATAL_FAILURE(ExpectNetworkVoicesAfter(voices, 0));
  // The first is the page's default.
  EXPECT_EQ(voices.front().name, "Google Deutsch");
}

// The tests cannot take the host offline, so the host's notifier reports it.
TEST_F(TtsControllerTest, XrioSessionDropsTheNetworkVoicesWhileOffline) {
  net::test::ScopedMockNetworkChangeNotifier notifier;
  auto session = CreateSpeakingSession({{kDavid, "en-US"}});
  const std::vector<ListedVoice> own = {{kDavid, "en-US", false}};

  ChangeTheHostsConnection(*notifier.mock_network_change_notifier(),
                           net::NetworkChangeNotifier::CONNECTION_NONE);
  std::vector<VoiceData> offline;
  controller()->GetVoices(session.get(), GURL(), &offline);
  EXPECT_EQ(Listed(offline), own);

  // Windows reports a connection of an unknown type whenever it is online.
  ChangeTheHostsConnection(*notifier.mock_network_change_notifier(),
                           net::NetworkChangeNotifier::CONNECTION_UNKNOWN);
  std::vector<VoiceData> online;
  controller()->GetVoices(session.get(), GURL(), &online);
  EXPECT_EQ(Listed(online, 1), own);
  ExpectNetworkVoicesAfter(online, 1);
}

// Chrome's network engine reads the connection when it lists its voices,
// before the controller hears of a change.
TEST_F(TtsControllerTest, XrioSessionReadsTheConnectionWhenListing) {
  net::test::ScopedMockNetworkChangeNotifier notifier;
  auto session = CreateSpeakingSession({{kDavid, "en-US"}});

  notifier.mock_network_change_notifier()->SetConnectionType(
      net::NetworkChangeNotifier::CONNECTION_NONE);
  std::vector<VoiceData> voices;
  controller()->GetVoices(session.get(), GURL(), &voices);

  EXPECT_EQ(Listed(voices),
            (std::vector<ListedVoice>{{kDavid, "en-US", false}}));
}

// The controller reads the connection when it is created, so a browser
// started offline lists no network voices until it hears it is online.
TEST_F(TtsControllerTest, XrioSessionStartedOfflineListsNoNetworkVoices) {
  net::test::ScopedMockNetworkChangeNotifier notifier;
  notifier.mock_network_change_notifier()->SetConnectionType(
      net::NetworkChangeNotifier::CONNECTION_NONE);
  TestTtsControllerImpl started_offline;
  auto session = CreateSpeakingSession({{kDavid, "en-US"}});

  // Online again, which the engine reads but the controller has not heard.
  notifier.mock_network_change_notifier()->SetConnectionType(
      net::NetworkChangeNotifier::CONNECTION_UNKNOWN);
  std::vector<VoiceData> voices;
  started_offline.GetVoices(session.get(), GURL(), &voices);
  EXPECT_EQ(Listed(voices),
            (std::vector<ListedVoice>{{kDavid, "en-US", false}}));

  ChangeTheHostsConnection(*notifier.mock_network_change_notifier(),
                           net::NetworkChangeNotifier::CONNECTION_UNKNOWN);
  std::vector<VoiceData> online;
  started_offline.GetVoices(session.get(), GURL(), &online);
  ExpectNetworkVoicesAfter(online, 1);
}

// A Session that presents the machine lists the machine's voices, as Chrome
// on it does, then Google Chrome's network voices, as a Persona's Session
// does; never an extension engine's. The tests give the platform on every
// system, as a build that applies no Persona finds it.
TEST_F(TtsControllerTest, XrioSessionPresentingTheMachineListsItsVoices) {
  GiveTheHostVoices(*platform_impl(), *engine_delegate());
  xrio::ScopedMachineSpeechForTesting machine(platform_impl());
  base::ScopedTempDir user_data;
  ASSERT_TRUE(user_data.CreateUniqueTempDir());
  auto session = CreateMachineSession(user_data.GetPath());

  std::vector<VoiceData> voices;
  controller()->GetVoices(session.get(), GURL(), &voices);
  EXPECT_EQ(Listed(voices, 1),
            (std::vector<ListedVoice>{{"eSpeak English", "en", false}}));
  ASSERT_NO_FATAL_FAILURE(ExpectNetworkVoicesAfter(voices, 1));
  EXPECT_EQ(voices[1].name, "Google Deutsch");

  // Until the platform has read the machine's voices, it lists the network
  // voices alone, as Chrome does.
  platform_impl()->SetPlatformImplInitialized(false);
  std::vector<VoiceData> before;
  controller()->GetVoices(session.get(), GURL(), &before);
  ExpectNetworkVoicesAfter(before, 0);

  // The regular profile lists the host's, as before.
  platform_impl()->SetPlatformImplInitialized(true);
  std::vector<VoiceData> regular;
  controller()->GetVoices(browser_context(), GURL(), &regular);
  EXPECT_EQ(Listed(regular),
            (std::vector<ListedVoice>{{"eSpeak English", "en", false},
                                      {"Extension Voice", "en-US", true}}));
}

TEST_F(TtsControllerTest,
       XrioSessionPresentingTheMachineDropsTheNetworkVoicesWhileOffline) {
  net::test::ScopedMockNetworkChangeNotifier notifier;
  GiveTheHostVoices(*platform_impl(), *engine_delegate());
  xrio::ScopedMachineSpeechForTesting machine(platform_impl());
  base::ScopedTempDir user_data;
  ASSERT_TRUE(user_data.CreateUniqueTempDir());
  auto session = CreateMachineSession(user_data.GetPath());

  ChangeTheHostsConnection(*notifier.mock_network_change_notifier(),
                           net::NetworkChangeNotifier::CONNECTION_NONE);
  std::vector<VoiceData> offline;
  controller()->GetVoices(session.get(), GURL(), &offline);
  EXPECT_EQ(Listed(offline),
            (std::vector<ListedVoice>{{"eSpeak English", "en", false}}));
}

// Speaking with a Session's voice reaches its controller's platform, as
// speaking with a voice the browser lacks does, rather than an extension
// engine. A Session's own controller has a platform without a speech service.
TEST_F(TtsControllerTest, XrioSessionSpeaksItsVoicesOnThePlatform) {
  GiveTheHostVoices(*platform_impl(), *engine_delegate());
  auto session = CreateSpeakingSession({{kDavid, "en-US"}});

  for (const char* name : {kDavid, "Google Deutsch"}) {
    auto utterance = std::make_unique<TtsUtteranceImpl>(session.get(), nullptr);
    utterance->SetVoiceName(name);
    controller()->SpeakOrEnqueue(std::move(utterance));

    EXPECT_EQ(platform_impl()->get_utterance_voice().name, name);
    EXPECT_TRUE(platform_impl()->get_utterance_voice().native);
    platform_impl()->StartSpeaking(true);
    platform_impl()->FinishSpeaking();
  }

  EXPECT_FALSE(TtsControllerCurrentUtterance());
  EXPECT_EQ(engine_delegate()->utterance_id(), -1);
}

}  // namespace content
