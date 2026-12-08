// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/gpu/context_partitions.h"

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
