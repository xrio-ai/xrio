// SPDX-License-Identifier: AGPL-3.0-only
// Included by content_unittests. Build chrome in the same output directory:
// the real Session language admission check needs its installed locale packs.
#include <algorithm>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/base_paths.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/json/json_reader.h"
#include "base/memory/read_only_shared_memory_region.h"
#include "base/path_service.h"
#include "base/run_loop.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/test/scoped_command_line.h"
#include "base/test/scoped_feature_list.h"
#include "base/test/scoped_path_override.h"
#include "base/test/test_future.h"
#include "base/version.h"
#include "build/build_config.h"
#include "components/version_info/version_info.h"
#include "content/browser/storage_partition_impl.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_manager_delegate.h"
#include "content/public/browser/site_instance.h"
#include "content/public/test/test_browser_context.h"
#include "content/public/test/test_devtools_protocol_client.h"
#include "content/test/test_web_contents.h"
#include "media/capabilities/in_memory_video_decode_stats_db_impl.h"
#include "media/mojo/mojom/media_types.mojom.h"
#include "media/mojo/services/video_decode_perf_history.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "services/metrics/public/cpp/ukm_source_id.h"
#include "services/network/public/cpp/features.h"
#include "services/network/public/cpp/network_switches.h"
#include "services/network/public/cpp/permissions_policy/permissions_policy_features_internal.h"
#include "services/network/test/test_network_context.h"
#include "testing/gmock/include/gmock/gmock.h"
#include "third_party/blink/public/common/page/color_provider_color_maps.h"
#include "third_party/blink/public/common/renderer_preferences/renderer_preferences.h"
#include "third_party/blink/public/common/user_agent/user_agent_metadata.h"
#include "third_party/blink/public/common/web_preferences/web_preferences.h"
#include "third_party/blink/public/mojom/font_access/font_access.mojom-shared.h"
#include "ui/base/ui_base_paths.h"
#include "ui/base/ui_base_switches.h"
#include "ui/display/screen_info.h"
#include "ui/display/screen_infos.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/switches.h"
#include "ui/gl/gl_switches.h"
#include "url/gurl.h"
#include "url/origin.h"
#include "xrio/browser/session_context.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/session_field_trials.h"
#include "xrio/common/session_locale.h"
#include "xrio/common/session_timezone.h"

namespace content {
namespace {

// What decode history is asked about: a 1080p VP9 video at 30 frames a
// second.
media::mojom::PredictionFeatures DecodedVideo() {
  media::mojom::PredictionFeatures features;
  features.profile = media::VP9PROFILE_PROFILE0;
  features.video_size = gfx::Size(1920, 1080);
  features.frames_per_sec = 30;
  return features;
}

// Stands for Chrome's off-the-record profile, whose decode history starts
// from the regular profile's: there, the video dropped half its frames, none
// decoded in a power-efficient way.
class SeededBrowserContext final : public TestBrowserContext {
 public:
  std::unique_ptr<media::VideoDecodePerfHistory> CreateVideoDecodePerfHistory()
      override;
};

std::unique_ptr<media::VideoDecodePerfHistory>
SeededBrowserContext::CreateVideoDecodePerfHistory() {
  auto history = std::make_unique<media::VideoDecodePerfHistory>(
      std::make_unique<media::InMemoryVideoDecodeStatsDBImpl>(
          /*seed_db_provider=*/nullptr));
  media::mojom::PredictionTargets targets;
  targets.frames_decoded = 1000;
  targets.frames_dropped = 500;
  targets.frames_power_efficient = 0;
  base::RunLoop saved;
  history->GetSaveCallback().Run(ukm::kInvalidSourceId,
                                 /*is_top_frame=*/true, DecodedVideo(), targets,
                                 /*player_id=*/1, saved.QuitClosure());
  saved.Run();
  return history;
}

class SessionContextProtocolClient final : public TestDevToolsProtocolClient {
 public:
  using TestDevToolsProtocolClient::error;
  using TestDevToolsProtocolClient::received_responses_count;
};

// The embedder supplies real test BrowserContexts; the protocol handlers and
// settings store run unchanged through Chromium's normal browser agent.
class SessionContextDelegate final : public DevToolsManagerDelegate {
 public:
  SessionContextDelegate();
  ~SessionContextDelegate() override;
  BrowserContext* CreateBrowserContext() override;
  std::vector<base::WeakPtr<BrowserContext>> GetBrowserContexts() override;
  BrowserContext* GetBrowserContext(const std::string& id) override;
  void DisposeBrowserContext(BrowserContext* context,
                             DisposeCallback callback) override;

 private:
  std::vector<std::unique_ptr<TestBrowserContext>> contexts_;
};

SessionContextDelegate::SessionContextDelegate() = default;
SessionContextDelegate::~SessionContextDelegate() = default;

BrowserContext* SessionContextDelegate::CreateBrowserContext() {
  contexts_.push_back(std::make_unique<SeededBrowserContext>());
  return contexts_.back().get();
}

std::vector<base::WeakPtr<BrowserContext>>
SessionContextDelegate::GetBrowserContexts() {
  std::vector<base::WeakPtr<BrowserContext>> result;
  for (const auto& context : contexts_) {
    result.push_back(context->GetWeakPtr());
  }
  return result;
}

BrowserContext* SessionContextDelegate::GetBrowserContext(
    const std::string& id) {
  for (const auto& context : contexts_) {
    if (context->UniqueId() == id) {
      return context.get();
    }
  }
  return nullptr;
}

void SessionContextDelegate::DisposeBrowserContext(BrowserContext* context,
                                                   DisposeCallback callback) {
  std::erase_if(contexts_, [context](const auto& owned) {
    return owned.get() == context;
  });
  std::move(callback).Run(true, "");
}

class SessionContextBrowserClient final : public ContentBrowserClient {
 public:
  std::unique_ptr<DevToolsManagerDelegate> CreateDevToolsManagerDelegate()
      override;
};

std::unique_ptr<DevToolsManagerDelegate>
SessionContextBrowserClient::CreateDevToolsManagerDelegate() {
  return std::make_unique<SessionContextDelegate>();
}

class SessionContextTest : public DevToolsManagerTest {
 public:
  void SetUp() override;
  void TearDown() override;

 private:
  SessionContextBrowserClient browser_client_;
  raw_ptr<ContentBrowserClient> old_client_ = nullptr;
};

void SessionContextTest::SetUp() {
  DevToolsManagerTest::SetUp();
  old_client_ = SetBrowserClientForTesting(&browser_client_);
}

void SessionContextTest::TearDown() {
  DevToolsManager::ShutdownForTests();
  SetBrowserClientForTesting(old_client_);
  DevToolsManagerTest::TearDown();
}

// A deliberate local copy of the schema-valid Windows acceptance fixture.
// Values are independent of the TypeScript fixture; update this copy when the
// schema changes. The running version is supplied below so a version update
// does not turn this ownership check into a refusal check. Numbers use the
// generated C++ codec's double representation.
constexpr char kSessionPersona[] = R"json({
  "schemaVersion": 1.0,
  "id": "acceptance-windows",
  "browserVersion": "1.0.0.0",
  "operatingSystem": {
    "name": "windows",
    "platformVersion": "19.0.0",
    "architecture": "x86",
    "bitness": "64",
    "wow64": false
  },
  "hardware": {
    "concurrency": 8.0,
    "deviceMemory": 8.0,
    "cpuPerformance": 2.0
  },
  "display": {
    "width": 1920.0,
    "height": 1080.0,
    "availableWidth": 1920.0,
    "availableHeight": 1032.0,
    "colorDepth": 24.0,
    "pixelDepth": 24.0,
    "devicePixelRatio": 1.0,
    "availableLeft": 0.0,
    "availableTop": 0.0,
    "colorGamut": "srgb",
    "highDynamicRange": false
  },
  "input": {
    "maxTouchPoints": 0.0,
    "pointer": "fine",
    "hover": true
  },
  "window": {
    "state": "maximized",
    "bookmarksBar": false
  },
  "preferences": {
    "colorScheme": "light",
    "reducedMotion": false,
    "reducedTransparency": false
  },
  "fonts": {
    "packs": [],
    "extraFamilies": []
  },
  "graphics": {
    "gpu": {
      "vendorId": 32902.0,
      "deviceId": 18056.0,
      "description": "Intel(R) UHD Graphics"
    },
    "webgl": {
      "maxSamples": 8.0
    },
    "webgpu": {
      "subgroupMinSize": 8.0,
      "subgroupMaxSize": 16.0,
      "optionalFeatures": [
        "timestamp-query",
        "shader-f16",
        "subgroups",
        "subgroup-size-control",
        "bgra8unorm-storage",
        "texture-formats-tier2"
      ]
    }
  },
  "audio": {
    "sampleRate": 48000.0,
    "maxChannelCount": 2.0,
    "periodFrames": 480.0,
    "outputLatencyMs": {
      "interactive": 48.0,
      "balanced": 40.0,
      "playback": 48.0
    }
  },
  "speech": {
    "voices": [
      {
        "name": "Microsoft David - English (United States)",
        "lang": "en-US"
      },
      {
        "name": "Microsoft Mark - English (United States)",
        "lang": "en-US"
      },
      {
        "name": "Microsoft Zira - English (United States)",
        "lang": "en-US"
      }
    ]
  },
  "fieldTrials": {
    "unloadBucket": 2.0,
    "unloadRolloutPercent": 80.0
  },
  "mediaDevices": {
    "audioInput": true,
    "videoInput": true,
    "audioOutput": true
  },
  "media": {
    "videoDecoders": [
      {
        "profile": "h264",
        "maxResolution": "4096x4096",
        "portrait": false
      },
      {
        "profile": "vp9Profile0",
        "maxResolution": "16384x16384",
        "portrait": false
      },
      {
        "profile": "vp9Profile2",
        "maxResolution": "16384x16384",
        "portrait": false
      },
      {
        "profile": "av1Main",
        "maxResolution": "16384x16384",
        "portrait": false
      },
      {
        "profile": "hevcMain",
        "maxResolution": "16384x16384",
        "portrait": false
      },
      {
        "profile": "hevcMain10",
        "maxResolution": "16384x16384",
        "portrait": false
      },
      {
        "profile": "hevcRangeExtensions",
        "maxResolution": "16384x16384",
        "portrait": false
      }
    ],
    "videoEncoders": []
  }
})json";

// Only a build for these systems applies a Persona, and native Session
// locale delivery is available on them alone.
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)

// The refusal of proxyCarriesUdp for a proxy a Session's UDP cannot use.
constexpr char kNoUdpProxy[] =
    "proxyCarriesUdp: requires a proxyServer whose proxy for UDP is one HTTP "
    "proxy given by its IP address, with no fallback after it";

// A headless launch, on the WebGL headless Chrome chooses for itself, which it
// names on its command line, as the driver's launch is.
void AppendHeadlessLaunch(base::test::ScopedCommandLine& command_line) {
  command_line.GetProcessCommandLine()->AppendSwitch(switches::kHeadless);
  command_line.GetProcessCommandLine()->AppendSwitchASCII(
      switches::kUseANGLE, gl::kANGLEImplementationSwiftShaderForWebGLName);
}

// Whether the context's decode history finds the video smooth, and power
// efficient.
std::pair<bool, bool> DecodePerfInfo(BrowserContext& context) {
  base::test::TestFuture<bool, bool> info;
  context.GetVideoDecodePerfHistory()->GetPerfInfo(DecodedVideo().Clone(),
                                                   info.GetCallback());
  return info.Get();
}

// Records the defaults a network context is given.
class RecordingNetworkContext final : public network::TestNetworkContext {
 public:
  RecordingNetworkContext();
  ~RecordingNetworkContext() override;

  void SetUserAgent(const std::string& user_agent) override;
  void SetAcceptLanguage(const std::string& accept_language) override;

  std::vector<std::string> user_agents;
  std::vector<std::string> accept_languages;
};

RecordingNetworkContext::RecordingNetworkContext() = default;
RecordingNetworkContext::~RecordingNetworkContext() = default;

void RecordingNetworkContext::SetUserAgent(const std::string& user_agent) {
  user_agents.push_back(user_agent);
}

void RecordingNetworkContext::SetAcceptLanguage(
    const std::string& accept_language) {
  accept_languages.push_back(accept_language);
}

TEST_F(SessionContextTest, SettingsAttachedBeforeCommandReturns) {
  base::test::ScopedCommandLine command_line;
  AppendHeadlessLaunch(command_line);
  // Xrio Browser turns Chrome's unload rollout on at startup, in code
  // content_unittests does not run.
  base::test::ScopedFeatureList unload_deprecation;
  unload_deprecation.InitWithFeatures(
      {network::features::kDeprecateUnload,
       network::features::kDeprecateUnloadByBucket},
      {});
  // ContentTestSuite registers content paths, not ui::DIR_LOCALES. Supply
  // the installed packs without changing the real language admission check.
  const auto locale_directory =
      base::PathService::CheckedGet(base::DIR_ASSETS).AppendASCII("locales");
  ASSERT_TRUE(base::PathExists(locale_directory.AppendASCII("de.pak")))
      << "Build chrome in the same output directory for its locale packs";
  const base::ScopedPathOverride locales(ui::DIR_LOCALES, locale_directory);
  auto persona =
      base::JSONReader::ReadDict(kSessionPersona, base::JSON_PARSE_RFC);
  ASSERT_TRUE(persona);
  persona->Set("browserVersion", version_info::GetVersionNumber());
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));

  base::DictValue params;
  params.Set("persona", persona->Clone());
  params.Set("timezone", "Europe/Berlin");
  params.Set("languages", base::ListValue().Append("de-DE").Append("en-US"));
  const auto* result =
      client.SendCommandSync("Xrio.createSessionContext", std::move(params));
  ASSERT_TRUE(result) << (client.error() ? client.error()->DebugString()
                                         : "Missing protocol response");
  const auto* id = result->FindString("browserContextId");
  ASSERT_TRUE(id);
  const std::string first_id = *id;
  auto* delegate = DevToolsManager::GetInstance()->delegate();
  auto* context = delegate->GetBrowserContext(first_id);
  ASSERT_TRUE(context);
  const auto* settings = xrio::SessionSettings::Get(*context);
  ASSERT_TRUE(settings);
  ASSERT_TRUE(settings->presented);
  EXPECT_EQ(xrio::EncodePersona(settings->presented->persona),
            base::Value(persona->Clone()));
  EXPECT_EQ(settings->timezone, "Europe/Berlin");
  ASSERT_TRUE(settings->languages);
  EXPECT_EQ(*settings->languages, (std::vector<std::string>{"de-DE", "en-US"}));
  base::CommandLine renderer(base::CommandLine::NO_PROGRAM);
  xrio::SessionSettings::AppendFieldTrialSwitches(*context, renderer);
  EXPECT_EQ(renderer.GetSwitchValueASCII(xrio::kSessionUnloadBucketSwitch),
            "2");
  EXPECT_EQ(
      renderer.GetSwitchValueASCII(xrio::kSessionUnloadRolloutPercentSwitch),
      "80");

  persona->Set("id", "native-other-session");
  params = base::DictValue().Set("persona", persona->Clone());
  result =
      client.SendCommandSync("Xrio.createSessionContext", std::move(params));
  ASSERT_TRUE(result) << (client.error() ? client.error()->DebugString()
                                         : "Missing protocol response");
  id = result->FindString("browserContextId");
  ASSERT_TRUE(id);
  const std::string other_id = *id;
  auto* other_context = delegate->GetBrowserContext(other_id);
  ASSERT_TRUE(other_context);
  const auto* other_settings = xrio::SessionSettings::Get(*other_context);
  ASSERT_TRUE(other_settings);
  ASSERT_TRUE(other_settings->presented);
  EXPECT_EQ(xrio::EncodePersona(other_settings->presented->persona),
            base::Value(persona->Clone()));
  EXPECT_FALSE(other_settings->timezone);
  EXPECT_FALSE(other_settings->languages);

  result = client.SendCommandSync("Target.createBrowserContext");
  ASSERT_TRUE(result);
  id = result->FindString("browserContextId");
  ASSERT_TRUE(id);
  const std::string ordinary_id = *id;
  auto* ordinary = delegate->GetBrowserContext(ordinary_id);
  ASSERT_TRUE(ordinary);
  EXPECT_FALSE(xrio::SessionSettings::Get(*ordinary));
  base::CommandLine ordinary_renderer(base::CommandLine::NO_PROGRAM);
  xrio::SessionSettings::AppendFieldTrialSwitches(*ordinary, ordinary_renderer);
  EXPECT_TRUE(ordinary_renderer.GetSwitches().empty());

  const auto disposed = other_context->GetWeakPtr();
  EXPECT_TRUE(client.SendCommandSync(
      "Target.disposeBrowserContext",
      base::DictValue().Set("browserContextId", other_id)));
  EXPECT_FALSE(disposed);
  EXPECT_EQ(xrio::SessionSettings::Get(*context), settings);
  EXPECT_EQ(settings->timezone, "Europe/Berlin");
  EXPECT_EQ(settings->presented->persona.id, "acceptance-windows");
  for (const auto& owned_id : {first_id, ordinary_id}) {
    EXPECT_TRUE(client.SendCommandSync(
        "Target.disposeBrowserContext",
        base::DictValue().Set("browserContextId", owned_id)));
  }
}

// Xrio.setEarlyHintsIgnored takes either value for a context that exists, and
// refuses an id no context has, among them a context's once it is disposed.
TEST_F(SessionContextTest, SetEarlyHintsIgnoredNeedsAContext) {
  base::test::ScopedCommandLine command_line;
  AppendHeadlessLaunch(command_line);
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));

  const auto* created = client.SendCommandSync("Target.createBrowserContext");
  ASSERT_TRUE(created) << (client.error() ? client.error()->DebugString()
                                          : "Missing protocol response");
  const auto* created_id = created->FindString("browserContextId");
  ASSERT_TRUE(created_id);
  const std::string id = *created_id;
  for (const bool ignored : {true, false}) {
    EXPECT_TRUE(client.SendCommandSync(
        "Xrio.setEarlyHintsIgnored",
        base::DictValue().Set("browserContextId", id).Set("ignored", ignored)))
        << (client.error() ? client.error()->DebugString() : "");
  }
  EXPECT_TRUE(client.SendCommandSync(
      "Target.disposeBrowserContext",
      base::DictValue().Set("browserContextId", id)));

  for (const std::string& unknown : {id, std::string("no-such-context")}) {
    EXPECT_FALSE(client.SendCommandSync(
        "Xrio.setEarlyHintsIgnored", base::DictValue()
                                         .Set("browserContextId", unknown)
                                         .Set("ignored", true)));
    const auto* message =
        client.error() ? client.error()->FindString("message") : nullptr;
    ASSERT_TRUE(message);
    EXPECT_EQ(*message, "Failed to find browser context for id " + unknown);
  }
}

// A navigation sent through a page names the page by its target, a Session's
// page, and starts only from a DevTools session attached to it, to a valid
// http or https URL through another, valid https page without a fragment,
// from an http or https referrer: anything else is refused before anything
// starts.
TEST_F(SessionContextTest, NavigateThroughNeedsASessionsPageAndWebURLs) {
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));
  // A regular profile's page, and a Session's, which no DevTools session is
  // attached to.
  const std::string regular_page =
      DevToolsAgentHost::GetOrCreateFor(web_contents())->GetId();
  base::ScopedTempDir user_data_directory;
  ASSERT_TRUE(user_data_directory.CreateUniqueTempDir());
  TestBrowserContext session;
  session.set_is_off_the_record(true);
  xrio::MarkSessionContext(session, user_data_directory.GetPath());
  std::unique_ptr<WebContents> session_page =
      TestWebContents::Create(&session, SiteInstance::Create(&session));
  const std::string session_target =
      DevToolsAgentHost::GetOrCreateFor(session_page.get())->GetId();
  const std::string not_a_page_url = "The URL is not a valid http or https URL";
  const std::string not_an_https_page =
      "The page to send the navigation through is not a valid https URL "
      "without a fragment";
  const std::string google = "https://www.google.com/";
  struct Refusal {
    std::string target_id;
    std::string url;
    std::string through;
    std::optional<std::string> referrer;
    std::string message;
  };
  const Refusal refusals[] = {
      {"no-such-target", "https://a.test/", "https://b.test/goto", google,
       "No page with the given target id found"},
      {session_target, "https://", "https://b.test/goto", google,
       not_a_page_url},
      {session_target, "data:text/plain,x", "https://b.test/goto", google,
       not_a_page_url},
      {session_target, "https://a.test/", "data:text/plain,x", google,
       not_an_https_page},
      {session_target, "https://a.test/", "http://b.test/goto", google,
       not_an_https_page},
      {session_target, "https://a.test/", "https://b.test/goto#", google,
       not_an_https_page},
      {session_target, "https://b.test/goto#top", "https://b.test/goto",
       google, "The URL is the page to send the navigation through"},
      {session_target, "https://a.test/", "https://b.test/goto", std::nullopt,
       "Invalid parameters"},
      {session_target, "https://a.test/", "https://b.test/goto",
       "data:text/plain,x", "The referrer is not a valid http or https URL"},
      {regular_page, "https://a.test/", "https://b.test/goto", google,
       "The page is not in a Session's context"},
      {session_target, "https://a.test/", "https://b.test/goto", google,
       "No DevTools session is attached to the page"},
  };
  for (const Refusal& refusal : refusals) {
    SCOPED_TRACE(refusal.message);
    base::DictValue params = base::DictValue()
                                 .Set("targetId", refusal.target_id)
                                 .Set("url", refusal.url)
                                 .Set("through", refusal.through);
    if (refusal.referrer) {
      params.Set("referrer", *refusal.referrer);
    }
    EXPECT_FALSE(
        client.SendCommandSync("Xrio.navigateThrough", std::move(params)));
    const auto* message =
        client.error() ? client.error()->FindString("message") : nullptr;
    ASSERT_TRUE(message);
    EXPECT_EQ(*message, refusal.message);
  }
  session_page.reset();
}

// A navigation sent through a page answers once: when the page's DevTools
// session goes before the navigation it started is answered, which drops that
// answer, the command is refused, once.
TEST_F(SessionContextTest, NavigateThroughAnswersOnceWhenThePagesSessionGoes) {
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));
  base::ScopedTempDir user_data_directory;
  ASSERT_TRUE(user_data_directory.CreateUniqueTempDir());
  TestBrowserContext session;
  session.set_is_off_the_record(true);
  xrio::MarkSessionContext(session, user_data_directory.GetPath());
  std::unique_ptr<WebContents> session_page =
      TestWebContents::Create(&session, SiteInstance::Create(&session));
  // The page's own session, whose Page.navigate starts the navigation.
  TestDevToolsProtocolClient page_client;
  page_client.AttachToWebContents(session_page.get());
  const int answered = client.received_responses_count();
  client.SendCommandAsync(
      "Xrio.navigateThrough",
      base::DictValue()
          .Set("targetId",
               DevToolsAgentHost::GetOrCreateFor(session_page.get())->GetId())
          .Set("url", "https://a.test/")
          .Set("through", "https://b.test/goto")
          .Set("referrer", "https://www.google.com/"));
  // Started, and in this harness never committed: not answered yet.
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(client.received_responses_count(), answered);
  page_client.DetachProtocolClient();
  base::RunLoop().RunUntilIdle();
  EXPECT_EQ(client.received_responses_count(), answered + 1);
  const auto* message =
      client.error() ? client.error()->FindString("message") : nullptr;
  ASSERT_TRUE(message);
  EXPECT_EQ(*message,
            "The page's DevTools session ended before the navigation was "
            "answered");
  session_page.reset();
}

// Whether a Session's proxy carries UDP reaches its renderers' preferences,
// and only a context with a proxy may say it does: the machine never carries
// a Session's UDP.
TEST_F(SessionContextTest, TellsTheRendererWhetherTheProxyCarriesUdp) {
  base::test::ScopedCommandLine command_line;
  AppendHeadlessLaunch(command_line);
  base::test::ScopedFeatureList unload_deprecation;
  unload_deprecation.InitWithFeatures(
      {network::features::kDeprecateUnload,
       network::features::kDeprecateUnloadByBucket},
      {});
  auto persona =
      base::JSONReader::ReadDict(kSessionPersona, base::JSON_PARSE_RFC);
  ASSERT_TRUE(persona);
  persona->Set("browserVersion", version_info::GetVersionNumber());
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));
  auto* delegate = DevToolsManager::GetInstance()->delegate();

  for (const bool carries : {true, false}) {
    const auto* result = client.SendCommandSync(
        "Xrio.createSessionContext",
        base::DictValue()
            .Set("persona", persona->Clone())
            .Set("proxyServer", "http://127.0.0.1:9")
            .Set("proxyCarriesUdp", carries));
    ASSERT_TRUE(result) << (client.error() ? client.error()->DebugString()
                                           : "Missing protocol response");
    const std::string id = *result->FindString("browserContextId");
    auto* context = delegate->GetBrowserContext(id);
    ASSERT_TRUE(context);
    const auto* settings = xrio::SessionSettings::Get(*context);
    ASSERT_TRUE(settings);
    EXPECT_EQ(settings->proxy_carries_udp, carries);
    blink::RendererPreferences preferences;
    preferences.webrtc_proxy_carries_udp = !carries;
    xrio::SessionSettings::ApplyRendererPreferences(*context, preferences);
    EXPECT_EQ(preferences.webrtc_proxy_carries_udp, carries);
    EXPECT_TRUE(client.SendCommandSync(
        "Target.disposeBrowserContext",
        base::DictValue().Set("browserContextId", id)));
  }

  EXPECT_FALSE(client.SendCommandSync(
      "Xrio.createSessionContext", base::DictValue()
                                       .Set("persona", persona->Clone())
                                       .Set("proxyCarriesUdp", true)));
  const auto* message =
      client.error() ? client.error()->FindString("message") : nullptr;
  ASSERT_TRUE(message);
  EXPECT_EQ(*message, kNoUdpProxy);
  EXPECT_TRUE(delegate->GetBrowserContexts().empty());
}

// A Session without a Persona presents the machine itself. It is made with
// its own settings, its timezone, languages and whether its proxy carries
// UDP, which reach its renderers and requests as they do with a Persona,
// while every value a Persona sets is Chrome's own, as for a context without
// Session settings.
TEST_F(SessionContextTest, MakesASessionWithoutAPersona) {
  base::test::ScopedCommandLine command_line;
  AppendHeadlessLaunch(command_line);
  const auto locale_directory =
      base::PathService::CheckedGet(base::DIR_ASSETS).AppendASCII("locales");
  ASSERT_TRUE(base::PathExists(locale_directory.AppendASCII("de.pak")))
      << "Build chrome in the same output directory for its locale packs";
  const base::ScopedPathOverride locales(ui::DIR_LOCALES, locale_directory);
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));
  auto* delegate = DevToolsManager::GetInstance()->delegate();

  const auto* result = client.SendCommandSync(
      "Xrio.createSessionContext",
      base::DictValue()
          .Set("proxyServer", "http://127.0.0.1:9")
          .Set("proxyCarriesUdp", true)
          .Set("timezone", "Europe/Berlin")
          .Set("languages", base::ListValue().Append("de-DE").Append("en-US")));
  ASSERT_TRUE(result) << (client.error() ? client.error()->DebugString()
                                         : "Missing protocol response");
  const std::string id = *result->FindString("browserContextId");
  auto* context = delegate->GetBrowserContext(id);
  ASSERT_TRUE(context);
  const auto* settings = xrio::SessionSettings::Get(*context);
  ASSERT_TRUE(settings);
  EXPECT_FALSE(settings->presented);
  EXPECT_FALSE(xrio::SessionSettings::GetPresentedPersona(*context));
  EXPECT_EQ(settings->timezone, "Europe/Berlin");
  EXPECT_EQ(settings->languages, (std::vector<std::string>{"de-DE", "en-US"}));
  EXPECT_TRUE(settings->proxy_carries_udp);

  // Its decode history starts empty, while the history of a context made
  // without Session settings starts from the one its embedder seeds.
  EXPECT_EQ(DecodePerfInfo(*context), std::make_pair(true, true));
  const auto* ordinary = client.SendCommandSync("Target.createBrowserContext");
  ASSERT_TRUE(ordinary);
  const std::string ordinary_id = *ordinary->FindString("browserContextId");
  EXPECT_EQ(DecodePerfInfo(*delegate->GetBrowserContext(ordinary_id)),
            std::make_pair(false, false));
  EXPECT_TRUE(client.SendCommandSync(
      "Target.disposeBrowserContext",
      base::DictValue().Set("browserContextId", ordinary_id)));

  // Its renderers get the Session's switches, and none of a Persona's.
  base::CommandLine renderer(base::CommandLine::NO_PROGRAM);
  xrio::SessionSettings::AppendPlatformSwitch(*context, renderer);
  xrio::SessionSettings::AppendHardwareSwitches(*context, renderer);
  xrio::SessionSettings::AppendFieldTrialSwitches(*context, renderer);
  xrio::SessionSettings::AppendMediaDevicesSwitch(*context, renderer);
  xrio::SessionSettings::AppendMediaSwitches(*context, renderer);
  xrio::SessionSettings::AppendAudioSwitches(*context, renderer);
  xrio::SessionSettings::AppendFontSwitches(*context, renderer);
  xrio::SessionSettings::AppendTimezoneSwitch(*context, renderer);
  xrio::SessionSettings::AppendLanguageSwitch(*context, renderer);
  std::vector<std::string> switches;
  for (const auto& [name, value] : renderer.GetSwitches()) {
    switches.push_back(name);
  }
  EXPECT_THAT(switches, testing::UnorderedElementsAre(
                            xrio::kSessionTimezoneSwitch,
                            xrio::kSessionLocaleSwitch, ::switches::kLang));
  EXPECT_EQ(renderer.GetSwitchValueASCII(xrio::kSessionLocaleSwitch), "de-DE");

  // Whether its proxy carries UDP reaches its renderers' preferences, and
  // none of the text or selection preferences a Persona sets does.
  blink::RendererPreferences preferences;
  const blink::RendererPreferences chrome;
  xrio::SessionSettings::ApplyRendererPreferences(*context, preferences);
  EXPECT_TRUE(preferences.webrtc_proxy_carries_udp);
  EXPECT_EQ(preferences.system_font_family_name,
            chrome.system_font_family_name);
  EXPECT_EQ(preferences.should_antialias_text, chrome.should_antialias_text);
  EXPECT_EQ(preferences.hinting, chrome.hinting);
  EXPECT_EQ(preferences.subpixel_rendering, chrome.subpixel_rendering);
  EXPECT_EQ(preferences.active_selection_bg_color,
            chrome.active_selection_bg_color);
  EXPECT_EQ(preferences.active_selection_fg_color,
            chrome.active_selection_fg_color);

  // Its languages reach its requests, while everything a Persona sets is the
  // value Chrome gives.
  EXPECT_TRUE(xrio::SessionSettings::GetAcceptLanguage(*context));
  EXPECT_EQ(xrio::SessionSettings::GetUserAgent(*context, "Chrome's"),
            "Chrome's");
  EXPECT_EQ(xrio::SessionSettings::GetGraphics(*context), "");
  EXPECT_EQ(xrio::SessionSettings::GetDeviceMemory(*context, 4.0f), 4.0f);
  EXPECT_FALSE(xrio::SessionSettings::GetCpuPerformance(*context));
  EXPECT_EQ(xrio::SessionSettings::GetDeviceScaleFactor(*context, 1.25), 1.25);
  EXPECT_EQ(xrio::SessionSettings::GetColorScheme(
                *context, blink::mojom::PreferredColorScheme::kDark),
            blink::mojom::PreferredColorScheme::kDark);
  EXPECT_FALSE(xrio::SessionSettings::GetKeyboardLayoutMap(*context));
  blink::UserAgentMetadata metadata;
  metadata.platform = "Chrome's";
  metadata.full_version = std::string(version_info::GetVersionNumber());
  const auto given =
      xrio::SessionSettings::GetUserAgentMetadata(*context, metadata);
  EXPECT_EQ(given.platform, "Chrome's");
  EXPECT_EQ(given.full_version, version_info::GetVersionNumber());
  blink::web_pref::WebPreferences web_preferences;
  const blink::web_pref::WebPreferences chrome_web;
  xrio::SessionSettings::ApplyWebPreferences(*context, web_preferences);
  EXPECT_EQ(web_preferences.primary_pointer_type,
            chrome_web.primary_pointer_type);
  EXPECT_EQ(web_preferences.available_pointer_types,
            chrome_web.available_pointer_types);
  EXPECT_EQ(web_preferences.pointer_events_max_touch_points,
            chrome_web.pointer_events_max_touch_points);
  EXPECT_EQ(web_preferences.prefers_reduced_motion,
            chrome_web.prefers_reduced_motion);
  EXPECT_EQ(web_preferences.standard_font_family_map,
            chrome_web.standard_font_family_map);
  auto colors = blink::ColorProviderColorMaps::CreateDefault();
  const auto chrome_colors = colors.light_colors_map;
  xrio::SessionSettings::ApplyColorProviderColorMaps(*context, colors);
  EXPECT_EQ(colors.light_colors_map, chrome_colors);
  // Local Font Access passes the machine's faces through as Chrome lists them.
  auto machine_faces = base::ReadOnlySharedMemoryRegion::Create(8);
  ASSERT_TRUE(machine_faces.IsValid());
  const auto faces_id = machine_faces.region.GetGUID();
  base::test::TestFuture<blink::mojom::FontEnumerationStatus,
                         base::ReadOnlySharedMemoryRegion>
      listed;
  xrio::SessionSettings::ListSessionFonts(*context, listed.GetCallback())
      .Run(blink::mojom::FontEnumerationStatus::kOk,
           std::move(machine_faces.region));
  EXPECT_EQ(listed.Get<0>(), blink::mojom::FontEnumerationStatus::kOk);
  EXPECT_EQ(listed.Get<1>().GetGUID(), faces_id);
  display::ScreenInfo screen;
  screen.rect = gfx::Rect(0, 0, 2560, 1440);
  const display::ScreenInfos screens(screen);
  EXPECT_EQ(xrio::SessionSettings::GetScreenInfos(*context, screens), screens);
  EXPECT_TRUE(client.SendCommandSync(
      "Target.disposeBrowserContext",
      base::DictValue().Set("browserContextId", id)));

  // The Session's own settings are checked as with a Persona.
  const std::pair<base::DictValue, std::string> refusals[] = {
      {base::DictValue().Set("proxyCarriesUdp", true), kNoUdpProxy},
      {base::DictValue().Set("timezone", "Nowhere/Here"),
       "timezone: must be an IANA time zone"},
      {base::DictValue().Set("languages", base::ListValue()),
       "languages: must contain a first language"},
  };
  for (const auto& [params, expected] : refusals) {
    SCOPED_TRACE(params.DebugString());
    EXPECT_FALSE(
        client.SendCommandSync("Xrio.createSessionContext", params.Clone()));
    const auto* message =
        client.error() ? client.error()->FindString("message") : nullptr;
    ASSERT_TRUE(message);
    EXPECT_EQ(*message, expected);
  }
  EXPECT_TRUE(delegate->GetBrowserContexts().empty());
}

// Google Chrome and Chromium are each in `list` once, at `version`.
void ExpectBrowserBrandsAt(const blink::UserAgentBrandList& list,
                           std::string_view version) {
  for (const std::string_view name : {"Google Chrome", "Chromium"}) {
    const auto found = std::ranges::count_if(
        list, [&](const auto& brand) { return brand.brand == name; });
    EXPECT_EQ(found, 1) << name;
    for (const auto& brand : list) {
      if (brand.brand == name) {
        EXPECT_EQ(brand.version, version) << name;
      }
    }
  }
}

// The version `patch` away from this browser's own, in its build: the patch
// before for -1, the patch after for 1.
std::string OtherPatch(int patch) {
  const auto& running = version_info::GetVersion().components();
  return base::StrCat({base::NumberToString(running[0]), ".",
                       base::NumberToString(running[1]), ".",
                       base::NumberToString(running[2]), ".",
                       base::NumberToString(running[3] + patch)});
}

// Chrome's stable channels release one build under another patch number on
// one system than on another, as 159.0.8154.112 on Linux and 159.0.8154.113
// on Windows and macOS. A Windows Persona still names this browser's own
// version: another patch of its build is refused as another build or
// milestone is, before any context is made, and its own version is admitted.
TEST_F(SessionContextTest, AdmitsAWindowsPersonaOfItsOwnVersionAlone) {
  base::test::ScopedCommandLine command_line;
  AppendHeadlessLaunch(command_line);
  base::test::ScopedFeatureList unload_deprecation;
  unload_deprecation.InitWithFeatures(
      {network::features::kDeprecateUnload,
       network::features::kDeprecateUnloadByBucket},
      {});
  const auto locale_directory =
      base::PathService::CheckedGet(base::DIR_ASSETS).AppendASCII("locales");
  ASSERT_TRUE(base::PathExists(locale_directory.AppendASCII("de.pak")))
      << "Build chrome in the same output directory for its locale packs";
  const base::ScopedPathOverride locales(ui::DIR_LOCALES, locale_directory);
  auto persona =
      base::JSONReader::ReadDict(kSessionPersona, base::JSON_PARSE_RFC);
  ASSERT_TRUE(persona);
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));
  auto* delegate = DevToolsManager::GetInstance()->delegate();

  const auto& running = version_info::GetVersion().components();
  ASSERT_EQ(running.size(), 4u);
  std::vector<std::string> refused = {
      OtherPatch(1),
      base::StrCat({base::NumberToString(running[0]), ".",
                    base::NumberToString(running[1]), ".",
                    base::NumberToString(running[2] + 1), ".",
                    base::NumberToString(running[3])}),
      base::StrCat({base::NumberToString(running[0] + 1), ".",
                    base::NumberToString(running[1]), ".",
                    base::NumberToString(running[2]), ".",
                    base::NumberToString(running[3])})};
  if (running[3] > 0) {
    refused.push_back(OtherPatch(-1));
  }
  for (const auto& browser_version : refused) {
    SCOPED_TRACE(browser_version);
    persona->Set("browserVersion", browser_version);
    EXPECT_FALSE(client.SendCommandSync(
        "Xrio.createSessionContext",
        base::DictValue().Set("persona", persona->Clone())));
    const auto* message =
        client.error() ? client.error()->FindString("message") : nullptr;
    ASSERT_TRUE(message);
    EXPECT_EQ(*message, base::StrCat({"browserVersion: must match ",
                                      version_info::GetVersionNumber()}));
    EXPECT_TRUE(delegate->GetBrowserContexts().empty());
  }

  persona->Set("browserVersion", version_info::GetVersionNumber());
  const auto* result = client.SendCommandSync(
      "Xrio.createSessionContext",
      base::DictValue().Set("persona", persona->Clone()));
  ASSERT_TRUE(result) << (client.error() ? client.error()->DebugString()
                                         : "Missing protocol response");
  auto* context =
      delegate->GetBrowserContext(*result->FindString("browserContextId"));
  ASSERT_TRUE(context);
  EXPECT_EQ(xrio::SessionSettings::GetUserAgentMetadata(
                *context, blink::UserAgentMetadata())
                .full_version,
            version_info::GetVersionNumber());
}

// Google Chrome and Chromium are each in `list` once, at `version`.
void ExpectBrowserBrandsAt(const blink::UserAgentBrandList& list,
                           std::string_view version) {
  for (const std::string_view name : {"Google Chrome", "Chromium"}) {
    const auto found = std::ranges::count_if(
        list, [&](const auto& brand) { return brand.brand == name; });
    EXPECT_EQ(found, 1) << name;
    for (const auto& brand : list) {
      if (brand.brand == name) {
        EXPECT_EQ(brand.version, version) << name;
      }
    }
  }
}

// A Linux Persona may name another version of this browser's build, as
// Chrome on Linux may serve another patch of it than Windows and macOS do. Its
// Session gives that version as its full version, with this browser's own
// major version in its brands.
TEST_F(SessionContextTest, PresentsALinuxPersonasVersionOfItsBuild) {
  std::vector<std::string> versions = {OtherPatch(1)};
  if (version_info::GetVersion().components()[3] > 0) {
    versions.push_back(OtherPatch(-1));
  }
  for (const auto& browser_version : versions) {
    SCOPED_TRACE(browser_version);
    xrio::Persona persona;
    persona.browser_version = browser_version;
    persona.operating_system.name = "linux";
    persona.linux_desktop = xrio::PersonaLinuxDesktop{
        .display_server = "wayland",
        .font_set = "ubuntu-26.04",
        .system_ui_family = "Ubuntu Sans",
        .frame = {.width = 24, .height = 112},
        .selection = {.background = "#f9ccbc", .foreground = "#000000"},
        .keyboard_layout = "us"};
    TestBrowserContext context;
    xrio::SessionSettings::Attach(
        context, std::make_unique<xrio::SessionSettings>(
                     xrio::AdmittedPersona{std::move(persona),
                                           xrio::SessionWindowGeometry()},
                     std::nullopt, std::vector<std::string>{"en-US"}));
    const auto metadata = xrio::SessionSettings::GetUserAgentMetadata(
        context, blink::UserAgentMetadata());
    EXPECT_EQ(metadata.full_version, browser_version);
    ExpectBrowserBrandsAt(metadata.brand_full_version_list, browser_version);
    ExpectBrowserBrandsAt(metadata.brand_version_list,
                          version_info::GetMajorVersionNumber());
  }
}

// Settings attached to a context whose network context already exists give
// it the Session's defaults: its languages, and the Persona's User-Agent only
// when it has a Persona; without one, the network context keeps Chrome's.
TEST_F(SessionContextTest, AttachSetsLoadedNetworkContextsDefaults) {
  for (const bool with_persona : {true, false}) {
    SCOPED_TRACE(with_persona ? "with a Persona" : "without a Persona");
    TestBrowserContext context;
    RecordingNetworkContext network;
    mojo::Receiver<network::mojom::NetworkContext> receiver(&network);
    static_cast<StoragePartitionImpl*>(context.GetDefaultStoragePartition())
        ->SetNetworkContextForTesting(receiver.BindNewPipeAndPassRemote());
    xrio::SessionSettings::Attach(
        context, std::make_unique<xrio::SessionSettings>(
                     with_persona ? std::make_optional(xrio::AdmittedPersona())
                                  : std::nullopt,
                     std::nullopt, std::vector<std::string>{"de-DE", "en-US"}));
    receiver.FlushForTesting();
    if (with_persona) {
      ASSERT_EQ(network.user_agents.size(), 1u);
      EXPECT_FALSE(network.user_agents.front().empty());
    } else {
      EXPECT_TRUE(network.user_agents.empty());
    }
    // de-DE,en-US with their base languages, each after its region's.
    EXPECT_THAT(network.accept_languages,
                testing::ElementsAre("de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7"));
  }
}

// A Session's pages send UDP only through one HTTP proxy given by its IP
// address, so a Session may say its proxy carries UDP only when that is the
// proxy its proxyServer and proxyBypassList choose for UDP. Every other
// configuration is refused, with a Persona or without, as it would leave its
// pages' WebRTC failing every UDP socket.
TEST_F(SessionContextTest, ProxyCarriesUdpOnlyThroughAProxyUdpCanUse) {
  base::test::ScopedCommandLine command_line;
  AppendHeadlessLaunch(command_line);
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));
  auto* delegate = DevToolsManager::GetInstance()->delegate();

  const char* const refused[][2] = {
      // A direct connection, empty or named.
      {"", nullptr},
      {"direct://", nullptr},
      // A proxy given by name, which would be looked up to reach it.
      {"http://relay.example:8080", nullptr},
      // Proxies that do not speak HTTP/1.1 to the browser.
      {"socks5://127.0.0.1:1080", nullptr},
      {"https://127.0.0.1:9", nullptr},
      // A proxy that only other schemes' requests go through.
      {"http=127.0.0.1:9", nullptr},
      // A proxy that the bypass list leaves UDP out of.
      {"http://127.0.0.1:9", "*.invalid"},
      // A usable proxy with a fallback, which the association would take
      // once the first is marked bad: another proxy, or the machine itself.
      {"http://127.0.0.1:9,socks5://127.0.0.1:1080", nullptr},
      {"http://127.0.0.1:9,direct://", nullptr},
      // A proxy with no host, which the parser drops, leaving a list of no
      // proxy at all.
      {"http://", nullptr},
  };
  for (const auto& [server, bypass] : refused) {
    auto params = base::DictValue()
                      .Set("proxyServer", server)
                      .Set("proxyCarriesUdp", true);
    if (bypass) {
      params.Set("proxyBypassList", bypass);
    }
    SCOPED_TRACE(params.DebugString());
    EXPECT_FALSE(
        client.SendCommandSync("Xrio.createSessionContext", std::move(params)));
    // Not an assertion, so that a configuration admitted by mistake still
    // leaves the ones after it checked.
    const auto* message =
        client.error() ? client.error()->FindString("message") : nullptr;
    EXPECT_EQ(message ? *message : std::string(), kNoUdpProxy);
  }
  EXPECT_TRUE(delegate->GetBrowserContexts().empty());

  // An HTTP proxy given by its IP address, with loopback sent through it:
  // the Engine's own form, its Relay on 127.0.0.1, and the same by an IPv6
  // address, which the browser accepts too.
  for (const char* server : {"http://127.0.0.1:9", "http://[::1]:9"}) {
    const auto* result = client.SendCommandSync(
        "Xrio.createSessionContext", base::DictValue()
                                         .Set("proxyServer", server)
                                         .Set("proxyBypassList", "<-loopback>")
                                         .Set("proxyCarriesUdp", true));
    ASSERT_TRUE(result) << (client.error() ? client.error()->DebugString()
                                           : "Missing protocol response");
    EXPECT_TRUE(client.SendCommandSync(
        "Target.disposeBrowserContext",
        base::DictValue().Set("browserContextId",
                              *result->FindString("browserContextId"))));
  }
}

TEST_F(SessionContextTest, UnloadBucketNeedsTheUnloadRollout) {
  base::test::ScopedCommandLine command_line;
  AppendHeadlessLaunch(command_line);
  auto persona =
      base::JSONReader::ReadDict(kSessionPersona, base::JSON_PARSE_RFC);
  ASSERT_TRUE(persona);
  persona->Set("browserVersion", version_info::GetVersionNumber());
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));
  auto* delegate = DevToolsManager::GetInstance()->delegate();
  // Whether the command refuses the Persona for its field trials, and so
  // creates nothing, under the launch's feature state.
  const auto refused =
      [&](const std::vector<base::test::FeatureRef>& enabled,
          const std::vector<base::test::FeatureRef>& disabled) {
        base::test::ScopedFeatureList features;
        features.InitWithFeatures(enabled, disabled);
        const auto* result = client.SendCommandSync(
            "Xrio.createSessionContext",
            base::DictValue().Set("persona", persona->Clone()));
        if (result) {
          const auto* id = result->FindString("browserContextId");
          EXPECT_TRUE(id);
          if (id) {
            EXPECT_TRUE(client.SendCommandSync(
                "Target.disposeBrowserContext",
                base::DictValue().Set("browserContextId", *id)));
          }
          return false;
        }
        const auto* message =
            client.error() ? client.error()->FindString("message") : nullptr;
        EXPECT_TRUE(message && message->starts_with("fieldTrials: "));
        EXPECT_TRUE(delegate->GetBrowserContexts().empty());
        return true;
      };
  const auto& deprecate = network::features::kDeprecateUnload;
  const auto& by_bucket = network::features::kDeprecateUnloadByBucket;
  EXPECT_FALSE(refused({deprecate, by_bucket}, {}));
  EXPECT_TRUE(refused({deprecate}, {by_bucket}));
  EXPECT_TRUE(refused({by_bucket}, {deprecate}));
  // The enterprise switch allows unload everywhere, whatever the features.
  command_line.GetProcessCommandLine()->AppendSwitch(
      network::switches::kForcePermissionPolicyUnloadDefaultEnabled);
  EXPECT_TRUE(refused({deprecate, by_bucket}, {}));
}

// A Session's pages find only the fonts the browser bundles, so a browser
// without them refuses to create a Session with a Persona, rather than leave
// its pages without fonts. A Session without a Persona finds the machine's
// fonts, so it is made.
TEST_F(SessionContextTest, RefusesWithoutTheBundledFonts) {
  base::test::ScopedCommandLine command_line;
  AppendHeadlessLaunch(command_line);
  base::test::ScopedFeatureList unload_deprecation;
  unload_deprecation.InitWithFeatures(
      {network::features::kDeprecateUnload,
       network::features::kDeprecateUnloadByBucket},
      {});
  base::ScopedTempDir assets;
  ASSERT_TRUE(assets.CreateUniqueTempDir());
  const base::ScopedPathOverride no_fonts(base::DIR_ASSETS, assets.GetPath());
  auto persona =
      base::JSONReader::ReadDict(kSessionPersona, base::JSON_PARSE_RFC);
  ASSERT_TRUE(persona);
  persona->Set("browserVersion", version_info::GetVersionNumber());
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));
  EXPECT_FALSE(client.SendCommandSync(
      "Xrio.createSessionContext",
      base::DictValue().Set("persona", persona->Clone())));
  const auto* message =
      client.error() ? client.error()->FindString("message") : nullptr;
  ASSERT_TRUE(message);
  EXPECT_TRUE(message->starts_with("fonts: ")) << *message;
  auto* delegate = DevToolsManager::GetInstance()->delegate();
  EXPECT_TRUE(delegate->GetBrowserContexts().empty());

  const auto* result =
      client.SendCommandSync("Xrio.createSessionContext", base::DictValue());
  ASSERT_TRUE(result) << (client.error() ? client.error()->DebugString()
                                         : "Missing protocol response");
  const std::string id = *result->FindString("browserContextId");
  EXPECT_TRUE(client.SendCommandSync(
      "Target.disposeBrowserContext",
      base::DictValue().Set("browserContextId", id)));
}

// A Session's renderer decides the hosts outside Chrome's list by its
// Persona's bucket and rollout percent. Other processes keep the process-wide
// parameters, whose defaults deny every host.
TEST(SessionFieldTrialsTest, RendererDecidesUnloadByItsSessionsBucket) {
  base::test::ScopedFeatureList unload_deprecation;
  unload_deprecation.InitWithFeatures(
      {network::features::kDeprecateUnload,
       network::features::kDeprecateUnloadByBucket},
      {});
  // Bucket 0 puts localhost in an 80 percent rollout, and bucket 2 leaves it
  // out: Chromium's hash, as tests/persona/FieldTrials.ts computes it.
  const auto host = url::Origin::Create(GURL("https://localhost/"));
  base::test::ScopedCommandLine command_line;
  auto& process = *command_line.GetProcessCommandLine();
  process.AppendSwitchASCII(xrio::kSessionUnloadBucketSwitch, "2");
  process.AppendSwitchASCII(xrio::kSessionUnloadRolloutPercentSwitch, "80");
  EXPECT_TRUE(network::UnloadDeprecationAllowedForOrigin(host));

  process.AppendSwitchASCII("type", "renderer");
  EXPECT_FALSE(network::UnloadDeprecationAllowedForOrigin(host));
  process.AppendSwitchASCII(xrio::kSessionUnloadBucketSwitch, "0");
  EXPECT_TRUE(network::UnloadDeprecationAllowedForOrigin(host));
  process.AppendSwitchASCII(xrio::kSessionUnloadBucketSwitch, "2");
  process.AppendSwitchASCII(xrio::kSessionUnloadRolloutPercentSwitch, "100");
  EXPECT_TRUE(network::UnloadDeprecationAllowedForOrigin(host));

  // A renderer of a context without a Persona has no switches, and keeps the
  // defaults.
  process.AppendSwitchASCII(xrio::kSessionUnloadRolloutPercentSwitch, "80");
  EXPECT_FALSE(network::UnloadDeprecationAllowedForOrigin(host));
  process.RemoveSwitch(xrio::kSessionUnloadBucketSwitch);
  process.RemoveSwitch(xrio::kSessionUnloadRolloutPercentSwitch);
  EXPECT_TRUE(network::UnloadDeprecationAllowedForOrigin(host));
}

#else

// The refusal of a Persona by a build that applies none.
constexpr char kNoPersonaApplied[] =
    "persona: this build applies no Persona; a Session on this system "
    "presents the machine itself, so make it without one";

// A build for any other system applies no Persona: a Session there presents
// the machine itself. It refuses every Persona it is given, a valid Windows
// one among them, and makes no context for it, rather than accept it and
// apply nothing, while a Session without a Persona is made. The Persona is
// refused before the command's other checks, so that a request with one
// hears why whatever its other settings ask, as one whose proxyCarriesUdp no
// proxy could carry.
TEST_F(SessionContextTest, RefusesEveryPersonaWhereNoneIsApplied) {
  auto persona =
      base::JSONReader::ReadDict(kSessionPersona, base::JSON_PARSE_RFC);
  ASSERT_TRUE(persona);
  persona->Set("browserVersion", version_info::GetVersionNumber());
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));
  auto* delegate = DevToolsManager::GetInstance()->delegate();
  const base::DictValue requests[] = {
      base::DictValue().Set("persona", persona->Clone()),
      base::DictValue()
          .Set("persona", persona->Clone())
          .Set("proxyCarriesUdp", true),
  };
  for (const auto& request : requests) {
    SCOPED_TRACE(request.DebugString());
    EXPECT_FALSE(
        client.SendCommandSync("Xrio.createSessionContext", request.Clone()));
    const auto* message =
        client.error() ? client.error()->FindString("message") : nullptr;
    ASSERT_TRUE(message);
    EXPECT_EQ(*message, kNoPersonaApplied);
    EXPECT_TRUE(delegate->GetBrowserContexts().empty());
  }

  const auto* result =
      client.SendCommandSync("Xrio.createSessionContext", base::DictValue());
  ASSERT_TRUE(result) << (client.error() ? client.error()->DebugString()
                                         : "Missing protocol response");
  const std::string id = *result->FindString("browserContextId");
  auto* context = delegate->GetBrowserContext(id);
  ASSERT_TRUE(context);
  const auto* settings = xrio::SessionSettings::Get(*context);
  ASSERT_TRUE(settings);
  EXPECT_FALSE(xrio::SessionSettings::GetPresentedPersona(*context));
  EXPECT_TRUE(client.SendCommandSync(
      "Target.disposeBrowserContext",
      base::DictValue().Set("browserContextId", id)));
}

#endif  // BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)

}  // namespace
}  // namespace content
