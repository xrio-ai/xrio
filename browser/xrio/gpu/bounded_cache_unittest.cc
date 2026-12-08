// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/gpu/bounded_cache.h"

#include <future>
#include <memory>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

TEST(BoundedCacheTest, GivesBackWhatWasPutByKey) {
  BoundedCache<int, std::string> cache(/*capacity=*/4, /*trim=*/2);
  EXPECT_FALSE(cache.Get(1));
  cache.Put(1, "one");
  cache.Put(2, "two");
  EXPECT_EQ(cache.Get(1), "one");
  EXPECT_EQ(cache.Get(2), "two");
  EXPECT_FALSE(cache.Get(3));
  EXPECT_EQ(cache.size(), 2u);
}

TEST(BoundedCacheTest, FullCacheForgetsTheLeastRecentlyUsedAtOnce) {
  BoundedCache<int, int> cache(/*capacity=*/4, /*trim=*/2);
  for (int key = 1; key <= 4; ++key) {
    cache.Put(key, key * 10);
  }
  // A Get counts as a use: 1 is now the most recently used, 2 the least.
  EXPECT_EQ(cache.Get(1), 10);
  cache.Put(5, 50);
  EXPECT_FALSE(cache.Get(2));
  EXPECT_FALSE(cache.Get(3));
  EXPECT_EQ(cache.Get(1), 10);
  EXPECT_EQ(cache.Get(4), 40);
  EXPECT_EQ(cache.Get(5), 50);
  EXPECT_EQ(cache.size(), 3u);
  // Room is left, so the next value forgets nothing.
  cache.Put(6, 60);
  EXPECT_EQ(cache.size(), 4u);
  EXPECT_EQ(cache.Get(1), 10);
}

TEST(BoundedCacheTest, PutOfAKeptKeyReplacesItsValueAndForgetsNothing) {
  BoundedCache<int, int> cache(/*capacity=*/2, /*trim=*/1);
  cache.Put(1, 10);
  cache.Put(2, 20);
  cache.Put(1, 11);
  EXPECT_EQ(cache.size(), 2u);
  EXPECT_EQ(cache.Get(1), 11);
  EXPECT_EQ(cache.Get(2), 20);
  // Putting 1 again made it the most recently used, then 2 was read: 1 goes.
  cache.Put(3, 30);
  EXPECT_FALSE(cache.Get(1));
  EXPECT_EQ(cache.Get(2), 20);
  EXPECT_EQ(cache.Get(3), 30);
}

TEST(BoundedCacheTest, ForgottenValuesAreReleased) {
  BoundedCache<int, std::shared_ptr<int>> cache(/*capacity=*/1, /*trim=*/1);
  std::weak_ptr<int> first;
  {
    auto value = std::make_shared<int>(1);
    first = value;
    cache.Put(1, std::move(value));
  }
  EXPECT_FALSE(first.expired());
  cache.Put(2, std::make_shared<int>(2));
  EXPECT_TRUE(first.expired());
}

TEST(BoundedCacheTest, GetOrMakeGivesAKeptValueWithoutMakingOne) {
  BoundedCache<int, std::string> cache(/*capacity=*/4, /*trim=*/2);
  cache.Put(1, "one");
  int made = 0;
  EXPECT_EQ(cache.GetOrMake(1,
                            [&made](const int&) -> std::optional<std::string> {
                              ++made;
                              return "other";
                            }),
            "one");
  EXPECT_EQ(made, 0);
  EXPECT_EQ(cache.size(), 1u);
}

TEST(BoundedCacheTest, GetOrMakeKeepsWhatItMadeForItsKey) {
  BoundedCache<int, std::string> cache(/*capacity=*/4, /*trim=*/2);
  std::vector<int> made_for;
  const auto make = [&made_for](const int& key) -> std::optional<std::string> {
    made_for.push_back(key);
    return std::to_string(key);
  };
  EXPECT_EQ(cache.GetOrMake(7, make), "7");
  EXPECT_EQ(cache.GetOrMake(7, make), "7");
  EXPECT_EQ(cache.GetOrMake(8, make), "8");
  EXPECT_EQ(made_for, (std::vector<int>{7, 8}));
  EXPECT_EQ(cache.Get(7), "7");
  EXPECT_EQ(cache.size(), 2u);
}

TEST(BoundedCacheTest, GetOrMakeKeepsNothingWhenMakingFails) {
  BoundedCache<int, std::string> cache(/*capacity=*/4, /*trim=*/2);
  EXPECT_FALSE(cache.GetOrMake(
      1, [](const int&) -> std::optional<std::string> { return std::nullopt; }));
  EXPECT_EQ(cache.size(), 0u);
  EXPECT_FALSE(cache.Get(1));
  // A later call makes the value again.
  EXPECT_EQ(cache.GetOrMake(
                1, [](const int&) -> std::optional<std::string> { return "one"; }),
            "one");
}

TEST(BoundedCacheTest, GetOrMakeForgetsTheLeastRecentlyUsedWhenFull) {
  BoundedCache<int, int> cache(/*capacity=*/2, /*trim=*/1);
  const auto make = [](const int& key) -> std::optional<int> {
    return key * 10;
  };
  cache.GetOrMake(1, make);
  cache.GetOrMake(2, make);
  // Finding 1 counts as a use, so 2 is the least recently used.
  EXPECT_EQ(cache.GetOrMake(1, make), 10);
  EXPECT_EQ(cache.GetOrMake(3, make), 30);
  EXPECT_EQ(cache.size(), 2u);
  EXPECT_FALSE(cache.Get(2));
  EXPECT_EQ(cache.Get(1), 10);
}

// Metal compiles a pipeline state while the cache is unlocked, so a slow
// compile holds up no other context of the partition.
TEST(BoundedCacheTest, GetOrMakeMakesOutsideTheLock) {
  BoundedCache<int, int> cache(/*capacity=*/4, /*trim=*/2);
  cache.Put(1, 10);
  EXPECT_EQ(cache.GetOrMake(2,
                            [&cache](const int&) -> std::optional<int> {
                              // Under the cache's lock, this would wait for
                              // ever.
                              std::thread other([&cache] {
                                EXPECT_EQ(cache.Get(1), 10);
                                cache.Put(3, 30);
                              });
                              other.join();
                              return 20;
                            }),
            20);
  EXPECT_EQ(cache.Get(3), 30);
  EXPECT_EQ(cache.size(), 3u);
}

TEST(BoundedCacheTest, ThreadsThatMissAKeyAtOnceGetTheValueKeptFirst) {
  BoundedCache<int, std::string> cache(/*capacity=*/4, /*trim=*/2);
  std::promise<void> making;
  std::promise<void> other_kept;
  std::future<std::optional<std::string>> late =
      std::async(std::launch::async, [&] {
        return cache.GetOrMake(
            1, [&](const int&) -> std::optional<std::string> {
              making.set_value();
              other_kept.get_future().wait();
              return "late";
            });
      });
  making.get_future().wait();
  EXPECT_EQ(cache.GetOrMake(1,
                            [](const int&) -> std::optional<std::string> {
                              return "first";
                            }),
            "first");
  other_kept.set_value();
  EXPECT_EQ(late.get(), "first");
  EXPECT_EQ(cache.Get(1), "first");
  EXPECT_EQ(cache.size(), 1u);
}

TEST(BoundedCacheTest, ThreadsShareItWithinItsBound) {
  static constexpr size_t kCapacity = 16;
  BoundedCache<int, int> cache(kCapacity, /*trim=*/4);
  std::vector<std::thread> threads;
  for (int thread = 0; thread < 8; ++thread) {
    threads.emplace_back([&cache, thread] {
      for (int round = 0; round < 2000; ++round) {
        const int key = (thread * 7 + round) % 40;
        if (round % 2 == 0) {
          EXPECT_EQ(cache.GetOrMake(key,
                                    [](const int& missing) -> std::optional<int> {
                                      return missing * 3;
                                    }),
                    key * 3);
        } else if (const std::optional<int> value = cache.Get(key)) {
          EXPECT_EQ(*value, key * 3);
        } else {
          cache.Put(key, key * 3);
        }
        EXPECT_LE(cache.size(), kCapacity);
      }
    });
  }
  for (std::thread& thread : threads) {
    thread.join();
  }
  EXPECT_LE(cache.size(), kCapacity);
}

}  // namespace
}  // namespace xrio
