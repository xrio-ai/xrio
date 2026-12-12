// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/gpu/context_partitions.h"

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <memory>
#include <thread>
#include <vector>

#include "base/memory/raw_ptr.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "xrio/gpu/lazy_device_objects.h"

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

class ContextPartitionsTest : public testing::Test {
 protected:
  ContextPartitionsTest() {
    Partition::made = 0;
    Partition::gone = 0;
  }
};

TEST_F(ContextPartitionsTest, GivesTheContextsOfANumberOnePartition) {
  ContextPartitions<Partition> partitions;
  const std::shared_ptr<Partition> first = partitions.Acquire(1);
  ASSERT_TRUE(first);
  EXPECT_EQ(partitions.Acquire(1), first);
  EXPECT_NE(partitions.Acquire(2), first);
}

TEST_F(ContextPartitionsTest, ZeroNamesTheDevicesOwnWhichStays) {
  const int made_before = Partition::made;
  ContextPartitions<Partition> partitions;
  const std::shared_ptr<Partition> own = partitions.Acquire(0);
  ASSERT_TRUE(own);
  EXPECT_EQ(Partition::made, made_before + 1);
  EXPECT_EQ(partitions.Acquire(0), own);
  EXPECT_NE(partitions.Acquire(1), own);
  partitions.Release(1);
  partitions.ReleaseHeld(1);
  // Contexts that name no partition hold nothing to release, and no client
  // holds the device's own.
  partitions.Release(0);
  partitions.Release(0);
  EXPECT_FALSE(partitions.ReleaseHeld(0));
  EXPECT_EQ(partitions.Acquire(0), own);
  EXPECT_EQ(Partition::gone, 1);
  // The device's own and this test's hold.
  EXPECT_EQ(own.use_count(), 2);
}

TEST_F(ContextPartitionsTest, HeldPartitionOutlivesItsLastContext) {
  ContextPartitions<Partition> partitions;
  std::weak_ptr<Partition> partition = partitions.Acquire(1);
  partitions.Release(1);
  // Its client still holds it: a later context of the client finds it.
  EXPECT_FALSE(partition.expired());
  EXPECT_EQ(partitions.Acquire(1), partition.lock());
  // The device's own and partition 1, made once.
  EXPECT_EQ(Partition::made, 2);
  partitions.Release(1);
  partitions.ReleaseHeld(1);
}

TEST_F(ContextPartitionsTest, ReleasedHoldWithNoContextForgetsIt) {
  ContextPartitions<Partition> partitions;
  std::weak_ptr<Partition> partition = partitions.Acquire(1);
  partitions.Acquire(1);
  partitions.Release(1);
  partitions.Release(1);
  EXPECT_FALSE(partition.expired());
  EXPECT_TRUE(partitions.ReleaseHeld(1));
  EXPECT_TRUE(partition.expired());
}

TEST_F(ContextPartitionsTest, ReleaseBeforeAnyContextOrTwiceChangesNothing) {
  ContextPartitions<Partition> partitions;
  // A number no context has named: nothing to release, and no hold ended in
  // advance.
  EXPECT_FALSE(partitions.ReleaseHeld(7));
  std::weak_ptr<Partition> partition = partitions.Acquire(7);
  partitions.Release(7);
  EXPECT_FALSE(partition.expired());
  const std::shared_ptr<Partition> other = partitions.Acquire(8);
  EXPECT_TRUE(partitions.ReleaseHeld(7));
  EXPECT_TRUE(partition.expired());
  EXPECT_EQ(Partition::gone, 1);
  // A second release of the hold is left as it is, and so is another number.
  EXPECT_FALSE(partitions.ReleaseHeld(7));
  EXPECT_EQ(Partition::gone, 1);
  EXPECT_EQ(partitions.Acquire(8), other);
  partitions.Release(8);
  partitions.Release(8);
  partitions.ReleaseHeld(8);
}

TEST_F(ContextPartitionsTest, ReleaseWhileContextsLiveLeavesItToTheLast) {
  ContextPartitions<Partition> partitions;
  std::weak_ptr<Partition> partition = partitions.Acquire(1);
  partitions.Acquire(1);
  EXPECT_FALSE(partitions.ReleaseHeld(1));
  // Two contexts still name it.
  EXPECT_FALSE(partition.expired());
  EXPECT_EQ(partitions.Acquire(1), partition.lock());
  partitions.Release(1);
  partitions.Release(1);
  EXPECT_FALSE(partition.expired());
  partitions.Release(1);
  EXPECT_TRUE(partition.expired());
}

TEST_F(ContextPartitionsTest, MakesANewPartitionForANumberNamedAgain) {
  ContextPartitions<Partition> partitions;
  std::weak_ptr<Partition> first = partitions.Acquire(1);
  partitions.Release(1);
  partitions.ReleaseHeld(1);
  const std::shared_ptr<Partition> again = partitions.Acquire(1);
  // A later context of the number finds none of the forgotten one's work, and
  // the new partition is held again.
  EXPECT_TRUE(first.expired());
  EXPECT_EQ(Partition::made, 3);
  partitions.Release(1);
  EXPECT_EQ(partitions.Acquire(1), again);
  partitions.Release(1);
  partitions.ReleaseHeld(1);
}

TEST_F(ContextPartitionsTest, KeepsAForgottenPartitionWhileWorkHoldsIt) {
  ContextPartitions<Partition> partitions;
  // A compile on a worker thread for a context that then ends.
  std::shared_ptr<Partition> work = partitions.Acquire(1);
  const int gone_before = Partition::gone;
  partitions.Release(1);
  partitions.ReleaseHeld(1);
  EXPECT_EQ(Partition::gone, gone_before);
  EXPECT_NE(partitions.Acquire(1), work);
  work.reset();
  EXPECT_EQ(Partition::gone, gone_before + 1);
  partitions.Release(1);
  partitions.ReleaseHeld(1);
}

TEST_F(ContextPartitionsTest, LeavesOtherNumbersAlone) {
  ContextPartitions<Partition> partitions;
  const std::shared_ptr<Partition> second = partitions.Acquire(2);
  partitions.Acquire(1);
  partitions.Release(1);
  partitions.ReleaseHeld(1);
  // A release of a number no context names, as after its last context, is a
  // no-op.
  partitions.Release(1);
  partitions.Release(3);
  partitions.ReleaseHeld(3);
  EXPECT_EQ(partitions.Acquire(2), second);
  partitions.Release(2);
  partitions.Release(2);
  partitions.ReleaseHeld(2);
}

TEST_F(ContextPartitionsTest, VisitsTheDevicesOwnAndEachNumberedPartition) {
  ContextPartitions<Partition> partitions;
  const std::shared_ptr<Partition> own = partitions.Acquire(0);
  const std::shared_ptr<Partition> first = partitions.Acquire(1);
  const std::shared_ptr<Partition> second = partitions.Acquire(2);
  // Held by work alone: forgotten, so not visited.
  const std::shared_ptr<Partition> forgotten = partitions.Acquire(3);
  partitions.Release(3);
  partitions.ReleaseHeld(3);
  std::vector<const Partition*> visited;
  partitions.ForEach(
      [&](Partition& partition) { visited.push_back(&partition); });
  ASSERT_EQ(visited.size(), 3u);
  EXPECT_EQ(visited.front(), own.get());
  EXPECT_EQ(std::count(visited.begin(), visited.end(), first.get()), 1);
  EXPECT_EQ(std::count(visited.begin(), visited.end(), second.get()), 1);
  EXPECT_EQ(std::count(visited.begin(), visited.end(), forgotten.get()), 0);
  partitions.Release(1);
  partitions.ReleaseHeld(1);
  partitions.Release(2);
  partitions.ReleaseHeld(2);
}

// Stand-ins for ANGLE's Direct3D 11 blitter and clearer, which no test here
// can make, since content_unittests has no Direct3D 11 device: each is made
// for a renderer, and counts how many of its kind live.
struct Renderer {};

template <int kKind>
struct DeviceObject {
  static int living;

  explicit DeviceObject(Renderer* made_for) : renderer(made_for) { ++living; }
  ~DeviceObject() { --living; }

  const raw_ptr<Renderer> renderer;
};

template <int kKind>
int DeviceObject<kKind>::living = 0;

using Blitter = DeviceObject<0>;
using Clearer = DeviceObject<1>;

// What ANGLE's Direct3D 11 backend keeps by partition: the same holders, of
// the stand-ins.
using DeviceObjects = LazyDeviceObjects<Blitter, Clearer>;

TEST_F(ContextPartitionsTest, KeepsEachPartitionsShadersFromAnother) {
  Renderer renderer;
  {
    ContextPartitions<DeviceObjects> partitions;
    // Two contexts of one BrowserContext, one of another, and two of the
    // browser's own, which name none.
    const std::shared_ptr<DeviceObjects> a = partitions.Acquire(1);
    const std::shared_ptr<DeviceObjects> a_sibling = partitions.Acquire(1);
    const std::shared_ptr<DeviceObjects> b = partitions.Acquire(2);
    const std::shared_ptr<DeviceObjects> own = partitions.Acquire(0);
    const std::shared_ptr<DeviceObjects> own_sibling = partitions.Acquire(0);
    // Nothing is made before its first use.
    EXPECT_EQ(Blitter::living, 0);

    Blitter* const blitter = a->Get<Blitter>(&renderer);
    EXPECT_EQ(blitter->renderer.get(), &renderer);
    // The partition's other context finds the blitter its first made, and
    // its shaders with it.
    EXPECT_EQ(a_sibling->Get<Blitter>(&renderer), blitter);
    // Another partition's context has its own, as do contexts that name none.
    EXPECT_NE(b->Get<Blitter>(&renderer), blitter);
    EXPECT_NE(own->Get<Blitter>(&renderer), blitter);
    EXPECT_NE(own->Get<Blitter>(&renderer), b->Get<Blitter>(&renderer));
    // Contexts that name none share theirs, as every context did before
    // partitions.
    EXPECT_EQ(own_sibling->Get<Blitter>(&renderer),
              own->Get<Blitter>(&renderer));
    EXPECT_EQ(Blitter::living, 3);
    // Each object type is made apart, at its own first use.
    EXPECT_EQ(Clearer::living, 0);
    a->Get<Clearer>(&renderer);
    EXPECT_EQ(Clearer::living, 1);

    // A device reset lets every partition's objects go, and the next use
    // makes them again.
    partitions.ForEach(
        [](DeviceObjects& objects) { objects.ReleaseDeviceResources(); });
    EXPECT_EQ(Blitter::living, 0);
    EXPECT_EQ(Clearer::living, 0);
    a->Get<Blitter>(&renderer);
    EXPECT_EQ(Blitter::living, 1);

    // Once the BrowserContext and its contexts end, its objects go with its
    // partition, and a later context of the number makes its own.
    std::weak_ptr<DeviceObjects> ended = a;
    partitions.Release(1);
    partitions.Release(1);
    EXPECT_TRUE(partitions.ReleaseHeld(1));
    EXPECT_FALSE(ended.expired());
    {
      const std::shared_ptr<DeviceObjects> later = partitions.Acquire(1);
      EXPECT_NE(later, a);
      later->Get<Blitter>(&renderer);
      EXPECT_EQ(Blitter::living, 2);
      partitions.Release(1);
      partitions.ReleaseHeld(1);
    }
    // The later partition went with its last context; the ended one lives
    // while the test holds it, as a forgotten partition lives while work
    // holds it.
    EXPECT_EQ(Blitter::living, 1);
    partitions.Release(2);
    partitions.ReleaseHeld(2);
  }
  EXPECT_EQ(Blitter::living, 0);
  EXPECT_EQ(Clearer::living, 0);
}

TEST_F(ContextPartitionsTest, HoldsAndReleasesOnManyThreads) {
  ContextPartitions<Partition> partitions;
  std::shared_ptr<Partition> held = partitions.Acquire(1);
  std::vector<std::thread> threads;
  for (uint32_t thread = 0; thread < 8; ++thread) {
    threads.emplace_back([&partitions, &held, thread] {
      for (int round = 0; round < 1000; ++round) {
        // Partition 1 has a context throughout, so each thread finds it; each
        // thread's own number is made, held by its client, and forgotten
        // every round, its client's release coming before or after its
        // context's by turns.
        EXPECT_EQ(partitions.Acquire(1), held);
        partitions.Acquire(thread + 2);
        if (round % 2 == 0) {
          partitions.ReleaseHeld(thread + 2);
          partitions.Release(thread + 2);
        } else {
          partitions.Release(thread + 2);
          partitions.ReleaseHeld(thread + 2);
        }
        partitions.Release(1);
      }
    });
  }
  for (std::thread& thread : threads) {
    thread.join();
  }
  // Left: the device's own and partition 1.
  EXPECT_EQ(Partition::made, Partition::gone + 2);
  partitions.Release(1);
  partitions.ReleaseHeld(1);
  held.reset();
  EXPECT_EQ(Partition::made, Partition::gone + 1);
}

}  // namespace
}  // namespace xrio
