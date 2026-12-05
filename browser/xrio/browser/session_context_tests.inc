// SPDX-License-Identifier: AGPL-3.0-only
// Included by content_unittests. Build chrome in the same output directory:
// the real Session language admission check needs its installed locale packs.
#include <algorithm>
#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/base_paths.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/json/json_reader.h"
#include "base/path_service.h"
#include "base/test/scoped_command_line.h"
#include "base/test/scoped_feature_list.h"
#include "base/test/scoped_path_override.h"
#include "build/build_config.h"
#include "components/version_info/version_info.h"
#include "content/public/browser/devtools_manager_delegate.h"
#include "content/public/test/test_browser_context.h"
#include "content/public/test/test_devtools_protocol_client.h"
#include "services/network/public/cpp/features.h"
#include "services/network/public/cpp/network_switches.h"
#include "services/network/public/cpp/permissions_policy/permissions_policy_features_internal.h"
#include "third_party/blink/public/common/renderer_preferences/renderer_preferences.h"
#include "ui/base/ui_base_paths.h"
#include "ui/gfx/switches.h"
#include "ui/gl/gl_switches.h"
#include "url/gurl.h"
#include "url/origin.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/session_field_trials.h"

// Native Session locale delivery is currently available on these platforms.
#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
namespace content {
namespace {

// A headless launch, on the WebGL headless Chrome chooses for itself, which it
// names on its command line, as the driver's launch is.
void AppendHeadlessLaunch(base::test::ScopedCommandLine& command_line) {
  command_line.GetProcessCommandLine()->AppendSwitch(switches::kHeadless);
  command_line.GetProcessCommandLine()->AppendSwitchASCII(
      switches::kUseANGLE, gl::kANGLEImplementationSwiftShaderForWebGLName);
}

class SessionContextProtocolClient final : public TestDevToolsProtocolClient {
 public:
  using TestDevToolsProtocolClient::error;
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
  contexts_.push_back(std::make_unique<TestBrowserContext>());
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
  EXPECT_EQ(xrio::EncodePersona(settings->persona),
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
  EXPECT_EQ(xrio::EncodePersona(other_settings->persona),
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
  EXPECT_EQ(settings->persona.id, "acceptance-windows");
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
  EXPECT_EQ(*message, "proxyCarriesUdp: requires proxyServer");
  EXPECT_TRUE(delegate->GetBrowserContexts().empty());
}

// The protocol takes a Session without a Persona, which is refused by name
// until its settings hold without one, before any other check of the call,
// and no context is made for it.
TEST_F(SessionContextTest, RefusesASessionWithoutAPersonaByName) {
  SessionContextProtocolClient client;
  client.AttachToBrowserTarget();
  base::ScopedClosureRunner detach_client(
      base::BindOnce(&TestDevToolsProtocolClient::DetachProtocolClient,
                     base::Unretained(&client)));

  // The second call would otherwise be refused for its proxyCarriesUdp.
  base::DictValue calls[] = {base::DictValue().Set("timezone", "Europe/Berlin"),
                             base::DictValue().Set("proxyCarriesUdp", true)};
  for (auto& params : calls) {
    SCOPED_TRACE(params.DebugString());
    EXPECT_FALSE(
        client.SendCommandSync("Xrio.createSessionContext", std::move(params)));
    const auto* message =
        client.error() ? client.error()->FindString("message") : nullptr;
    ASSERT_TRUE(message);
    EXPECT_EQ(*message,
              "persona: a Session without a Persona is not supported yet");
  }
  EXPECT_TRUE(
      DevToolsManager::GetInstance()->delegate()->GetBrowserContexts().empty());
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
// without them refuses to create a Session, rather than leave its pages
// without fonts.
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
  EXPECT_TRUE(
      DevToolsManager::GetInstance()->delegate()->GetBrowserContexts().empty());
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

}  // namespace
}  // namespace content

#endif  // BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_CHROMEOS)
