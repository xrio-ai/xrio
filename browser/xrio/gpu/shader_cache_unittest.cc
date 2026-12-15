// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/gpu/shader_cache.h"

#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "base/base64.h"
#include "base/callback_list.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/memory_pressure_listener_registry.h"
#include "base/memory_coordinator/memory_coordinator_features.h"
#include "base/memory_coordinator/memory_pressure_source.h"
#include "base/memory_coordinator/test_memory_consumer_registry.h"
#include "base/memory_coordinator/utils.h"
#include "base/run_loop.h"
#include "base/test/bind.h"
#include "base/test/scoped_feature_list.h"
#include "base/test/task_environment.h"
#include "base/unguessable_token.h"
#include "gpu/command_buffer/service/passthrough_program_cache.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

using Key = BrowserContextShaders::Key;
using Value = BrowserContextShaders::Value;
using DiskCallback =
    base::RepeatingCallback<void(const std::string&, const std::string&)>;

constexpr size_t kBudget = 1000;

Key MakeKey(char name) {
  return Key(20, static_cast<uint8_t>(name));
}

Value MakeValue(size_t size) {
  return Value(size, 7);
}

bool Holds(BrowserContextShaders& shaders,
           const base::UnguessableToken& browser_context,
           char name) {
  return shaders.Read(browser_context, MakeKey(name), nullptr, 0) > 0;
}

// A GPU channel, as the GPU channel manager's release reads one: the
// BrowserContext the browser named when it established the channel.
struct Channel {
  const base::UnguessableToken& browser_context_token() const { return token; }
  base::UnguessableToken token;
};

TEST(BrowserContextShadersTest, EachBrowserContextEvictsOnlyItsOwnEntries) {
  BrowserContextShaders shaders;
  const auto a = base::UnguessableToken::Create();
  const auto b = base::UnguessableToken::Create();
  EXPECT_TRUE(shaders.Write(b, MakeKey('b'), MakeValue(400), kBudget));
  for (char name : {'1', '2', '3', '4', '5'}) {
    EXPECT_TRUE(shaders.Write(a, MakeKey(name), MakeValue(400), kBudget));
  }
  // A's last two fit its budget; B's entry is outside it.
  EXPECT_FALSE(Holds(shaders, a, '3'));
  EXPECT_TRUE(Holds(shaders, a, '4'));
  EXPECT_TRUE(Holds(shaders, a, '5'));
  EXPECT_TRUE(Holds(shaders, b, 'b'));
  // Neither finds the other's entries.
  EXPECT_FALSE(Holds(shaders, a, 'b'));
  EXPECT_FALSE(Holds(shaders, b, '5'));
}

TEST(BrowserContextShadersTest, ReadingAnEntryKeepsItRecent) {
  BrowserContextShaders shaders;
  const auto a = base::UnguessableToken::Create();
  shaders.Write(a, MakeKey('1'), MakeValue(400), kBudget);
  shaders.Write(a, MakeKey('2'), MakeValue(400), kBudget);
  EXPECT_TRUE(Holds(shaders, a, '1'));
  shaders.Write(a, MakeKey('3'), MakeValue(400), kBudget);
  EXPECT_TRUE(Holds(shaders, a, '1'));
  EXPECT_FALSE(Holds(shaders, a, '2'));
  EXPECT_TRUE(Holds(shaders, a, '3'));
}

TEST(BrowserContextShadersTest, ReadCopiesOnlyIntoRoomForTheEntry) {
  BrowserContextShaders shaders;
  const auto a = base::UnguessableToken::Create();
  shaders.Write(a, MakeKey('1'), Value{1, 2, 3}, kBudget);
  std::vector<uint8_t> small(2, 0);
  EXPECT_EQ(3u, shaders.Read(a, MakeKey('1'), small.data(), small.size()));
  EXPECT_EQ(small, (std::vector<uint8_t>{0, 0}));
  std::vector<uint8_t> room(3, 0);
  EXPECT_EQ(3u, shaders.Read(a, MakeKey('1'), room.data(), room.size()));
  EXPECT_EQ(room, (std::vector<uint8_t>{1, 2, 3}));
  EXPECT_EQ(0u, shaders.Read(a, MakeKey('2'), room.data(), room.size()));
}

TEST(BrowserContextShadersTest, ANewValueReplacesTheOld) {
  BrowserContextShaders shaders;
  const auto a = base::UnguessableToken::Create();
  shaders.Write(a, MakeKey('1'), MakeValue(400), kBudget);
  shaders.Write(a, MakeKey('1'), MakeValue(600), kBudget);
  EXPECT_EQ(600u, shaders.Read(a, MakeKey('1'), nullptr, 0));
  // The old value no longer counts against the budget.
  shaders.Write(a, MakeKey('2'), MakeValue(400), kBudget);
  EXPECT_TRUE(Holds(shaders, a, '1'));
  EXPECT_TRUE(Holds(shaders, a, '2'));
}

TEST(BrowserContextShadersTest, KeepsNothingLargerThanTheBudget) {
  BrowserContextShaders shaders;
  const auto a = base::UnguessableToken::Create();
  shaders.Write(a, MakeKey('1'), MakeValue(400), kBudget);
  EXPECT_FALSE(shaders.Write(a, MakeKey('2'), MakeValue(kBudget + 1), kBudget));
  EXPECT_FALSE(Holds(shaders, a, '2'));
  EXPECT_TRUE(Holds(shaders, a, '1'));
}

TEST(BrowserContextShadersTest, EndingABrowserContextDropsOnlyItsEntries) {
  BrowserContextShaders shaders;
  const auto a = base::UnguessableToken::Create();
  const auto b = base::UnguessableToken::Create();
  shaders.Write(a, MakeKey('1'), MakeValue(400), kBudget);
  shaders.Write(b, MakeKey('1'), MakeValue(400), kBudget);
  shaders.EndBrowserContext(a, /*channel_remains=*/false);
  EXPECT_FALSE(Holds(shaders, a, '1'));
  EXPECT_TRUE(Holds(shaders, b, '1'));
}

TEST(BrowserContextShadersTest, TrimTrimsEachBrowserContext) {
  BrowserContextShaders shaders;
  const auto a = base::UnguessableToken::Create();
  const auto b = base::UnguessableToken::Create();
  for (const auto& browser_context : {a, b}) {
    shaders.Write(browser_context, MakeKey('1'), MakeValue(400), kBudget);
    shaders.Write(browser_context, MakeKey('2'), MakeValue(400), kBudget);
  }
  shaders.Trim(400);
  for (const auto& browser_context : {a, b}) {
    EXPECT_FALSE(Holds(shaders, browser_context, '1'));
    EXPECT_TRUE(Holds(shaders, browser_context, '2'));
  }
  shaders.Trim(0);
  EXPECT_FALSE(Holds(shaders, a, '2'));
  EXPECT_FALSE(Holds(shaders, b, '2'));
}

TEST(BrowserContextShadersTest,
     ReleasesAnEndedBrowserContextWithItsLastChannel) {
  const auto a = base::UnguessableToken::Create();
  const auto b = base::UnguessableToken::Create();
  BrowserContextShaders& shaders = BrowserContextShaders::Get();
  shaders.Write(a, MakeKey('1'), MakeValue(400), kBudget);
  shaders.Write(b, MakeKey('1'), MakeValue(400), kBudget);
  std::map<int, std::unique_ptr<Channel>> channels;
  channels[1] = std::make_unique<Channel>(Channel{a});
  channels[2] = std::make_unique<Channel>(Channel{a});
  channels[3] = std::make_unique<Channel>(Channel{b});
  // The browser ends A while its renderers' channels are still ending.
  EndBrowserContextShaders(a, channels);
  EXPECT_TRUE(Holds(shaders, a, '1'));
  channels.erase(1);
  EndChannelShaders({a}, channels);
  EXPECT_TRUE(Holds(shaders, a, '1'));
  channels.erase(2);
  EndChannelShaders({a}, channels);
  EXPECT_FALSE(Holds(shaders, a, '1'));
  EXPECT_TRUE(Holds(shaders, b, '1'));
  shaders.EndBrowserContext(b, /*channel_remains=*/false);
}

TEST(BrowserContextShadersTest,
     KeepsABrowserContextWithoutRenderersUntilItEnds) {
  const auto a = base::UnguessableToken::Create();
  BrowserContextShaders& shaders = BrowserContextShaders::Get();
  shaders.Write(a, MakeKey('1'), MakeValue(400), kBudget);
  std::map<int, std::unique_ptr<Channel>> channels;
  channels[1] = std::make_unique<Channel>(Channel{a});
  // Its last page closes; a later page of it finds its programs.
  channels.erase(1);
  EndChannelShaders({a}, channels);
  EXPECT_TRUE(Holds(shaders, a, '1'));
  EndBrowserContextShaders(a, channels);
  EXPECT_FALSE(Holds(shaders, a, '1'));
  // An ended BrowserContext is not remembered once released.
  shaders.Write(a, MakeKey('1'), MakeValue(400), kBudget);
  EndChannelShaders({a}, channels);
  EXPECT_TRUE(Holds(shaders, a, '1'));
  shaders.EndBrowserContext(a, /*channel_remains=*/false);
}

TEST(BrowserContextShadersTest,
     ReleasesEndedBrowserContextsWhenAllChannelsEnd) {
  const auto a = base::UnguessableToken::Create();
  const auto b = base::UnguessableToken::Create();
  BrowserContextShaders& shaders = BrowserContextShaders::Get();
  shaders.Write(a, MakeKey('1'), MakeValue(400), kBudget);
  shaders.Write(b, MakeKey('1'), MakeValue(400), kBudget);
  std::map<int, std::unique_ptr<Channel>> channels;
  channels[1] = std::make_unique<Channel>(Channel{a});
  channels[2] = std::make_unique<Channel>(Channel{b});
  EndBrowserContextShaders(a, channels);
  // The GPU channel manager destroys every channel at once.
  const std::vector<base::UnguessableToken> ending =
      ChannelBrowserContexts(channels);
  channels.clear();
  EndChannelShaders(ending, channels);
  EXPECT_FALSE(Holds(shaders, a, '1'));
  EXPECT_TRUE(Holds(shaders, b, '1'));
  shaders.EndBrowserContext(b, /*channel_remains=*/false);
}

TEST(BrowserContextShadersTest, GivesEachBrowserContextItsOwnCachePartition) {
  BrowserContextShaders shaders(base::DoNothing());
  const auto a = base::UnguessableToken::Create();
  const auto b = base::UnguessableToken::Create();
  const uint32_t partition = shaders.CachePartition(a);
  EXPECT_NE(partition, 0u);
  EXPECT_EQ(shaders.CachePartition(a), partition);
  EXPECT_NE(shaders.CachePartition(b), partition);
  EXPECT_NE(shaders.CachePartition(b), 0u);
}

TEST(BrowserContextShadersTest, ReleasesACachePartitionWithItsEntries) {
  std::vector<uint32_t> released;
  BrowserContextShaders shaders(base::BindLambdaForTesting(
      [&](uint32_t partition) { released.push_back(partition); }));
  const auto a = base::UnguessableToken::Create();
  const auto b = base::UnguessableToken::Create();
  const uint32_t partition = shaders.CachePartition(a);
  shaders.CachePartition(b);
  // The browser ends A while a channel of its renderers remains.
  shaders.EndBrowserContext(a, /*channel_remains=*/true);
  EXPECT_TRUE(released.empty());
  shaders.EndChannel(a, /*channel_remains=*/false);
  EXPECT_EQ(released, std::vector<uint32_t>{partition});
  // B's last page closes; B keeps its partition for its later pages.
  shaders.EndChannel(b, /*channel_remains=*/false);
  EXPECT_EQ(released, std::vector<uint32_t>{partition});
}

TEST(BrowserContextShadersTest, NeverGivesAReleasedCachePartitionAgain) {
  std::vector<uint32_t> released;
  BrowserContextShaders shaders(base::BindLambdaForTesting(
      [&](uint32_t partition) { released.push_back(partition); }));
  const auto a = base::UnguessableToken::Create();
  const uint32_t partition = shaders.CachePartition(a);
  shaders.EndBrowserContext(a, /*channel_remains=*/false);
  ASSERT_EQ(released, std::vector<uint32_t>{partition});
  EXPECT_NE(shaders.CachePartition(base::UnguessableToken::Create()),
            partition);
  EXPECT_NE(shaders.CachePartition(a), partition);
}

TEST(BrowserContextShadersTest, ReleasesNoPartitionNoneWasGivenFor) {
  std::vector<uint32_t> released;
  BrowserContextShaders shaders(base::BindLambdaForTesting(
      [&](uint32_t partition) { released.push_back(partition); }));
  const auto a = base::UnguessableToken::Create();
  shaders.Write(a, MakeKey('1'), MakeValue(400), kBudget);
  shaders.EndBrowserContext(a, /*channel_remains=*/false);
  EXPECT_TRUE(released.empty());
}

TEST(BrowserContextShadersTest, ReleasesACachePartitionOutsideItsLock) {
  const auto a = base::UnguessableToken::Create();
  const auto b = base::UnguessableToken::Create();
  uint32_t given_while_releasing = 0;
  // The release reaches into the device under ANGLE, which may take locks of
  // its own; a release that asks for another partition shows it holds none
  // of the entries' lock.
  std::unique_ptr<BrowserContextShaders> shaders;
  shaders = std::make_unique<BrowserContextShaders>(base::BindLambdaForTesting(
      [&](uint32_t) { given_while_releasing = shaders->CachePartition(b); }));
  shaders->CachePartition(a);
  shaders->EndBrowserContext(a, /*channel_remains=*/false);
  EXPECT_NE(given_while_releasing, 0u);
}

TEST(BrowserContextShadersTest, TellsReleaseCallbacksAfterTheDevice) {
  std::vector<std::string> order;
  BrowserContextShaders shaders(base::BindLambdaForTesting(
      [&](uint32_t partition) { order.push_back("device"); }));
  std::vector<uint32_t> heard;
  const base::CallbackListSubscription subscription =
      shaders.AddReleaseCallback(
          base::BindLambdaForTesting([&](uint32_t partition) {
            order.push_back("graphite");
            heard.push_back(partition);
          }));
  const auto a = base::UnguessableToken::Create();
  const uint32_t partition = shaders.CachePartition(a);
  shaders.EndBrowserContext(a, /*channel_remains=*/true);
  EXPECT_TRUE(heard.empty());
  shaders.EndChannel(a, /*channel_remains=*/false);
  EXPECT_EQ(heard, std::vector<uint32_t>{partition});
  EXPECT_EQ(order, (std::vector<std::string>{"device", "graphite"}));
}

TEST(BrowserContextShadersTest, TellsNoReleaseCallbackWhoseSubscriptionEnded) {
  BrowserContextShaders shaders(base::DoNothing());
  int heard = 0;
  std::optional<base::CallbackListSubscription> subscription =
      shaders.AddReleaseCallback(
          base::BindLambdaForTesting([&](uint32_t) { ++heard; }));
  const auto a = base::UnguessableToken::Create();
  shaders.CachePartition(a);
  subscription.reset();
  shaders.EndBrowserContext(a, /*channel_remains=*/false);
  EXPECT_EQ(heard, 0);
}

TEST(BrowserContextShadersTest, NumbersAWindowsPartitionApartAndReleasesIt) {
  std::vector<uint32_t> released;
  BrowserContextShaders shaders(base::BindLambdaForTesting(
      [&](uint32_t partition) { released.push_back(partition); }));
  std::vector<uint32_t> heard;
  const base::CallbackListSubscription subscription =
      shaders.AddReleaseCallback(base::BindLambdaForTesting(
          [&](uint32_t partition) { heard.push_back(partition); }));
  const auto a = base::UnguessableToken::Create();
  const uint32_t session = shaders.CachePartition(a);
  const uint32_t window = shaders.NewPartition();
  const uint32_t other_window = shaders.NewPartition();
  EXPECT_NE(window, 0u);
  EXPECT_NE(window, session);
  EXPECT_NE(window, other_window);
  EXPECT_NE(shaders.CachePartition(base::UnguessableToken::Create()), window);
  shaders.ReleasePartition(window);
  // No WebGL context names a window's partition, so the device keeps
  // nothing in it to release.
  EXPECT_TRUE(released.empty());
  EXPECT_EQ(heard, std::vector<uint32_t>{window});
  // The Session keeps its partition.
  EXPECT_EQ(shaders.CachePartition(a), session);
}

TEST(BrowserContextShadersTest, GivesTheBrowsersOwnWorkTheSharedPipelines) {
  EXPECT_EQ(GraphitePartition(base::UnguessableToken()), 0u);
  const auto a = base::UnguessableToken::Create();
  const uint32_t partition = GraphitePartition(a);
  EXPECT_NE(partition, 0u);
  EXPECT_EQ(GraphitePartition(a), partition);
  // The process's own entries number it, as for its WebGL. Ending it would
  // release it on a device under ANGLE this test has none of.
  EXPECT_EQ(BrowserContextShaders::Get().CachePartition(a), partition);
}

// The decoder's callbacks, with the GPU process's program cache.
class BrowserContextShaderCacheTest : public testing::Test {
 protected:
  // Puts the GPU process's program cache under memory pressure, as the memory
  // coordinator does.
  void Pressure(base::MemoryLimit limit) {
    base::RunLoop run_loop;
    memory_consumers_.NotifyUpdateMemoryLimitAsync(limit, base::DoNothing());
    memory_consumers_.NotifyReleaseMemoryAsync(run_loop.QuitClosure());
    run_loop.Run();
  }

  size_t Read(bool webgl, bool has_disk_cache, char name) {
    return ReadShaderCache(&cache_, webgl, browser_context_, has_disk_cache,
                           MakeKey(name), nullptr, 0);
  }

  void Write(bool webgl, char name, size_t size, DiskCallback callback) {
    WriteShaderCache(&cache_, webgl, browser_context_, MakeKey(name),
                     MakeValue(size), std::move(callback));
  }

  void TearDown() override {
    BrowserContextShaders::Get().EndBrowserContext(browser_context_,
                                                   /*channel_remains=*/false);
  }

  base::test::SingleThreadTaskEnvironment task_environment_;
  // The registry follows the process's pressure source, which must exist
  // before it, as in a browser process.
  base::MemoryPressureSource memory_pressure_source_;
  base::MemoryPressureListenerRegistry memory_pressure_listeners_;
  base::TestMemoryConsumerRegistry memory_consumers_;
  gpu::gles2::PassthroughProgramCache cache_{
      kBudget,
      /*disable_gpu_shader_disk_cache=*/false};
  const base::UnguessableToken browser_context_ =
      base::UnguessableToken::Create();
};

TEST_F(BrowserContextShaderCacheTest, WebGlEntriesStayOutOfTheProgramCache) {
  std::string disk_key;
  std::string disk_value;
  Write(/*webgl=*/true, '1', 3,
        base::BindRepeating(
            [](std::string* key, std::string* value, const std::string& k,
               const std::string& v) {
              *key = k;
              *value = v;
            },
            &disk_key, &disk_value));
  EXPECT_EQ(3u, Read(/*webgl=*/true, /*has_disk_cache=*/false, '1'));
  EXPECT_EQ(0u, cache_.Get(MakeKey('1'), nullptr, 0));
  // A disk cache keeps it under ANGLE's own key, so it serves after restart.
  EXPECT_EQ(base::Base64Encode(MakeKey('1')), disk_key);
  EXPECT_EQ(base::Base64Encode(MakeValue(3)), disk_value);
}

TEST_F(BrowserContextShaderCacheTest,
       WebGlReadsTheProgramCacheOnlyWithADiskCache) {
  cache_.Set(MakeKey('1'), MakeValue(3), base::DoNothing());
  EXPECT_EQ(0u, Read(/*webgl=*/true, /*has_disk_cache=*/false, '1'));
  EXPECT_EQ(3u, Read(/*webgl=*/true, /*has_disk_cache=*/true, '1'));
}

TEST_F(BrowserContextShaderCacheTest, OtherClientsUseTheProgramCache) {
  Write(/*webgl=*/false, '1', 3, base::DoNothing());
  EXPECT_EQ(3u, cache_.Get(MakeKey('1'), nullptr, 0));
  EXPECT_EQ(3u, Read(/*webgl=*/false, /*has_disk_cache=*/false, '1'));
  EXPECT_EQ(0u, Read(/*webgl=*/true, /*has_disk_cache=*/false, '1'));
}

TEST_F(BrowserContextShaderCacheTest,
       KeepsWebGlEntriesWithinTheProgramCacheBudget) {
  Write(/*webgl=*/true, '1', kBudget + 1, base::DoNothing());
  EXPECT_EQ(0u, Read(/*webgl=*/true, /*has_disk_cache=*/false, '1'));
  Write(/*webgl=*/true, '1', 600, base::DoNothing());
  Write(/*webgl=*/true, '2', 600, base::DoNothing());
  EXPECT_EQ(0u, Read(/*webgl=*/true, /*has_disk_cache=*/false, '1'));
  EXPECT_EQ(600u, Read(/*webgl=*/true, /*has_disk_cache=*/false, '2'));
}

TEST_F(BrowserContextShaderCacheTest, MemoryPressureTrimsEachBrowserContext) {
  const auto other = base::UnguessableToken::Create();
  for (char name : {'1', '2', '3', '4'}) {
    Write(/*webgl=*/true, name, 250, base::DoNothing());
    WriteShaderCache(&cache_, /*webgl=*/true, other, MakeKey(name),
                     MakeValue(250), base::DoNothing());
  }
  // Moderate pressure trims Chromium's cache to a quarter of its budget.
  Pressure(base::kModerateMemoryPressureThreshold);
  BrowserContextShaders& shaders = BrowserContextShaders::Get();
  for (const auto& browser_context : {browser_context_, other}) {
    EXPECT_FALSE(Holds(shaders, browser_context, '3'));
    EXPECT_TRUE(Holds(shaders, browser_context, '4'));
  }
  Pressure(base::kCriticalMemoryPressureThreshold);
  for (const auto& browser_context : {browser_context_, other}) {
    EXPECT_FALSE(Holds(shaders, browser_context, '4'));
  }
  shaders.EndBrowserContext(other, /*channel_remains=*/false);
}

// With stateful memory pressure, the program cache keeps a lower budget after
// a release, for later entries too, and so does each BrowserContext.
TEST_F(BrowserContextShaderCacheTest, KeepsTheBudgetMemoryPressureLowers) {
  base::test::ScopedFeatureList features(base::kStatefulMemoryPressure);
  for (char name : {'1', '2', '3', '4'}) {
    Write(/*webgl=*/true, name, 250, base::DoNothing());
  }
  Pressure(base::kModerateMemoryPressureThreshold);
  const size_t budget = cache_.CurrentMaxSizeBytes();
  ASSERT_LT(budget, kBudget);
  // A new entry larger than the lowered budget is kept nowhere.
  Write(/*webgl=*/true, '5', budget + 1, base::DoNothing());
  EXPECT_EQ(0u, Read(/*webgl=*/true, /*has_disk_cache=*/false, '5'));
  // One that fits evicts the entries beyond it.
  Write(/*webgl=*/true, '6', budget, base::DoNothing());
  EXPECT_EQ(0u, Read(/*webgl=*/true, /*has_disk_cache=*/false, '4'));
  EXPECT_EQ(budget, Read(/*webgl=*/true, /*has_disk_cache=*/false, '6'));
}

}  // namespace
}  // namespace xrio
