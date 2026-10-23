// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/gpu/swiftshader/partition_registry.h"

#include <atomic>
#include <cstdint>
#include <memory>
#include <thread>
#include <vector>

#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

// A partition that counts how many of its kind were made and have gone.
struct Partition {
  static std::atomic<int> made;
  static std::atomic<int> gone;

  Partition() { ++made; }
  ~Partition() { ++gone; }
};

std::atomic<int> Partition::made = 0;
std::atomic<int> Partition::gone = 0;

class PartitionRegistryTest : public testing::Test {
 protected:
  PartitionRegistryTest() {
    Partition::made = 0;
    Partition::gone = 0;
  }
};

TEST_F(PartitionRegistryTest, GivesEachNumberOnePartition) {
  PartitionRegistry<Partition> registry;
  const std::shared_ptr<Partition> first = registry.Get(1);
  ASSERT_TRUE(first);
  EXPECT_EQ(registry.Get(1), first);
  EXPECT_NE(registry.Get(2), first);
}

TEST_F(PartitionRegistryTest, ZeroNamesTheDevicesOwn) {
  PartitionRegistry<Partition> registry;
  EXPECT_FALSE(registry.Get(0));
  Partition& own = registry.Current();
  // The device's own is the one work uses with nothing bound.
  EXPECT_EQ(&registry.Current(), &own);
  EXPECT_NE(registry.Get(1).get(), &own);
}

TEST_F(PartitionRegistryTest, KeepsAReleasedPartitionWhileWorkHoldsIt) {
  PartitionRegistry<Partition> registry;
  // A queued submission's or a draw's hold.
  std::shared_ptr<Partition> work = registry.Get(1);
  const int gone_before = Partition::gone;
  registry.Release(1);
  EXPECT_EQ(Partition::gone, gone_before);
  // The number names a new partition, never the released one's caches.
  const std::shared_ptr<Partition> later = registry.Get(1);
  EXPECT_NE(later, work);
  work.reset();
  EXPECT_EQ(Partition::gone, gone_before + 1);
}

TEST_F(PartitionRegistryTest, ReleasesAPartitionNoWorkHolds) {
  PartitionRegistry<Partition> registry;
  registry.Get(1);
  const int gone_before = Partition::gone;
  registry.Release(1);
  EXPECT_EQ(Partition::gone, gone_before + 1);
  // Releasing it again, or a number never named, changes nothing.
  registry.Release(1);
  registry.Release(7);
  EXPECT_EQ(Partition::gone, gone_before + 1);
}

TEST_F(PartitionRegistryTest, BindsAPartitionOnlyOnItsThread) {
  PartitionRegistry<Partition> registry;
  Partition& own = registry.Current();
  const std::shared_ptr<Partition> partition = registry.Get(1);
  {
    PartitionRegistry<Partition>::Binding binding(partition.get());
    EXPECT_EQ(&registry.Current(), partition.get());
    Partition* current_elsewhere = nullptr;
    std::thread other([&] { current_elsewhere = &registry.Current(); });
    other.join();
    EXPECT_EQ(current_elsewhere, &own);
  }
  EXPECT_EQ(&registry.Current(), &own);
  {
    // A submission that names no partition binds none.
    PartitionRegistry<Partition>::Binding binding(nullptr);
    EXPECT_EQ(&registry.Current(), &own);
  }
}

TEST_F(PartitionRegistryTest, VisitsTheDevicesOwnAndEveryUnreleasedPartition) {
  PartitionRegistry<Partition> registry;
  const std::shared_ptr<Partition> kept = registry.Get(1);
  registry.Get(2);
  registry.Release(2);
  std::vector<Partition*> visited;
  registry.ForEach(
      [&](Partition& partition) { visited.push_back(&partition); });
  ASSERT_EQ(visited.size(), 2u);
  EXPECT_EQ(visited[0], &registry.Current());
  EXPECT_EQ(visited[1], kept.get());
}

// The GPU process releases partitions on its main thread while SwiftShader's
// queue takes them for submissions and its workers let draws go: every
// partition made goes exactly once, after its last hold.
TEST_F(PartitionRegistryTest, ReleasesSafelyWhileOtherThreadsHoldPartitions) {
  {
    PartitionRegistry<Partition> registry;
    std::atomic<bool> stop = false;
    std::atomic<int> holds = 0;
    std::vector<std::thread> holders;
    for (int thread = 0; thread < 4; ++thread) {
      holders.emplace_back([&registry, &stop, &holds, thread] {
        std::vector<std::shared_ptr<Partition>> held;
        for (uint32_t round = 0; !stop; ++round) {
          held.push_back(registry.Get(1 + (round + thread) % 8));
          ++holds;
          if (held.size() > 16) {
            held.erase(held.begin());
          }
        }
      });
    }
    // Releases go on until the holders have taken partitions many times.
    for (uint32_t round = 0; holds < 20000; ++round) {
      registry.Release(1 + round % 8);
    }
    stop = true;
    for (std::thread& holder : holders) {
      holder.join();
    }
  }
  EXPECT_GT(Partition::made, 1);
  EXPECT_EQ(Partition::gone, Partition::made);
}

}  // namespace
}  // namespace xrio
