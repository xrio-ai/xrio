// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/gpu/pipeline_partitions.h"

#include <cstdint>
#include <memory>

#include "base/containers/lru_cache.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

// A cache of two entries, which evicts the least recently used, as Graphite's
// pipeline cache does at its own bound.
using Cache = base::LRUCache<int, int>;

PipelinePartitions<Cache> MakePartitions() {
  return PipelinePartitions<Cache>([] { return std::make_unique<Cache>(2); });
}

bool Holds(Cache* cache, int key) {
  return cache && cache->Peek(key) != cache->end();
}

TEST(PipelinePartitionsTest, EachPartitionEvictsOnlyItsOwnEntries) {
  PipelinePartitions<Cache> partitions = MakePartitions();
  partitions.FindOrMake(0)->Put(1, 1);
  partitions.FindOrMake(7)->Put(1, 1);
  Cache* busy = partitions.FindOrMake(8);
  for (int key = 1; key <= 3; ++key) {
    busy->Put(key, key);
  }
  EXPECT_FALSE(Holds(busy, 1));
  EXPECT_TRUE(Holds(partitions.Find(0), 1));
  EXPECT_TRUE(Holds(partitions.Find(7), 1));
}

TEST(PipelinePartitionsTest, MakesAPartitionsCacheWhenItFirstKeepsSomething) {
  PipelinePartitions<Cache> partitions = MakePartitions();
  EXPECT_EQ(partitions.Find(5), nullptr);
  Cache* made = partitions.FindOrMake(5);
  ASSERT_NE(made, nullptr);
  EXPECT_EQ(partitions.Find(5), made);
  EXPECT_EQ(partitions.FindOrMake(5), made);
  EXPECT_NE(partitions.Find(0), made);
}

TEST(PipelinePartitionsTest, ADroppedPartitionKeepsNothingAgain) {
  PipelinePartitions<Cache> partitions = MakePartitions();
  partitions.FindOrMake(3)->Put(1, 1);
  partitions.FindOrMake(4)->Put(1, 1);
  const std::unique_ptr<Cache> dropped = partitions.Drop(3);
  ASSERT_TRUE(dropped);
  EXPECT_TRUE(Holds(dropped.get(), 1));
  EXPECT_EQ(partitions.Find(3), nullptr);
  // A draw recorded before the drop flushes after it, and keeps nothing.
  EXPECT_EQ(partitions.FindOrMake(3), nullptr);
  EXPECT_TRUE(Holds(partitions.Find(4), 1));
}

TEST(PipelinePartitionsTest, APartitionDroppedBeforeItKeptAnythingKeepsNothing) {
  PipelinePartitions<Cache> partitions = MakePartitions();
  EXPECT_FALSE(partitions.Drop(6));
  EXPECT_EQ(partitions.FindOrMake(6), nullptr);
}

TEST(PipelinePartitionsTest, NeverDropsTheSharedCache) {
  PipelinePartitions<Cache> partitions = MakePartitions();
  partitions.FindOrMake(0)->Put(1, 1);
  EXPECT_FALSE(partitions.Drop(0));
  EXPECT_TRUE(Holds(partitions.Find(0), 1));
  EXPECT_TRUE(Holds(partitions.FindOrMake(0), 1));
}

TEST(PipelinePartitionsTest, ClearEmptiesEveryCacheAndKeepsDropsDropped) {
  PipelinePartitions<Cache> partitions = MakePartitions();
  partitions.FindOrMake(0)->Put(1, 1);
  partitions.FindOrMake(2)->Put(1, 1);
  partitions.Drop(9);
  partitions.Clear();
  ASSERT_NE(partitions.Find(0), nullptr);
  EXPECT_TRUE(partitions.Find(0)->empty());
  EXPECT_EQ(partitions.Find(2), nullptr);
  EXPECT_EQ(partitions.FindOrMake(9), nullptr);
}

TEST(PipelinePartitionsTest, VisitsTheSharedCacheAndEachPartitionsOnce) {
  PipelinePartitions<Cache> partitions = MakePartitions();
  partitions.FindOrMake(0)->Put(1, 1);
  partitions.FindOrMake(2)->Put(1, 1);
  partitions.FindOrMake(3)->Put(1, 1);
  partitions.Drop(3);
  size_t entries = 0;
  int caches = 0;
  partitions.ForEach([&](Cache& cache) {
    entries += cache.size();
    ++caches;
  });
  EXPECT_EQ(caches, 2);
  EXPECT_EQ(entries, 2u);
  const PipelinePartitions<Cache>& read_only = partitions;
  caches = 0;
  read_only.ForEach([&](const Cache&) { ++caches; });
  EXPECT_EQ(caches, 2);
}

}  // namespace
}  // namespace xrio
