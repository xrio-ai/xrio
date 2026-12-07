// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/gpu/scoped_pipeline_partition.h"

#include <cstdint>

#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

// Stands in for Graphite's recorder, or Chromium's wrapper of its context.
class Target {
 public:
  uint32_t pipelinePartition() const { return partition_; }
  void setPipelinePartition(uint32_t partition) {
    partition_ = partition;
    ++sets_;
  }
  int sets() const { return sets_; }

 private:
  uint32_t partition_ = 0;
  int sets_ = 0;
};

TEST(ScopedPipelinePartitionTest, SetsEachTargetWhileItLives) {
  Target recorder;
  Target context;
  {
    ScopedPipelinePartition partition(4, &recorder, &context);
    EXPECT_EQ(recorder.pipelinePartition(), 4u);
    EXPECT_EQ(context.pipelinePartition(), 4u);
  }
  EXPECT_EQ(recorder.pipelinePartition(), 0u);
  EXPECT_EQ(context.pipelinePartition(), 0u);
}

TEST(ScopedPipelinePartitionTest, GivesEachTargetItsOwnPartitionBack) {
  Target recorder;
  Target context;
  recorder.setPipelinePartition(2);
  context.setPipelinePartition(3);
  {
    ScopedPipelinePartition partition(9, &recorder, &context);
  }
  EXPECT_EQ(recorder.pipelinePartition(), 2u);
  EXPECT_EQ(context.pipelinePartition(), 3u);
}

TEST(ScopedPipelinePartitionTest, NestedScopesGiveBackInTurn) {
  Target recorder;
  {
    ScopedPipelinePartition outer(5, &recorder);
    {
      ScopedPipelinePartition inner(6, &recorder);
      EXPECT_EQ(recorder.pipelinePartition(), 6u);
    }
    EXPECT_EQ(recorder.pipelinePartition(), 5u);
  }
  EXPECT_EQ(recorder.pipelinePartition(), 0u);
}

TEST(ScopedPipelinePartitionTest, LeavesANullTargetAlone) {
  Target context;
  Target* no_recorder = nullptr;
  {
    ScopedPipelinePartition partition(7, no_recorder, &context);
    EXPECT_EQ(context.pipelinePartition(), 7u);
  }
  EXPECT_EQ(context.pipelinePartition(), 0u);
  EXPECT_EQ(context.sets(), 2);
}

}  // namespace
}  // namespace xrio
