// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/gpu/scoped_graphite_partition.h"

#include <cstdint>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/memory/raw_ptr.h"
#include "base/memory/ref_counted.h"
#include "base/memory/scoped_refptr.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

using Events = std::vector<std::string>;

// Stands in for Graphite's recorder, or Chromium's wrapper of its context, and
// writes each partition it is given to `events`.
class Target {
 public:
  Target(std::string name, Events* events)
      : name_(std::move(name)), events_(events) {}

  uint32_t pipelinePartition() const { return partition_; }
  void setPipelinePartition(uint32_t partition) {
    partition_ = partition;
    events_->push_back(name_ + " " + std::to_string(partition));
  }

 private:
  const std::string name_;
  const raw_ptr<Events> events_;
  uint32_t partition_ = 0;
};

// Stands in for Chromium's SharedContextState: it owns the recorder, and
// writes its own end to `events`.
class State : public base::RefCounted<State> {
 public:
  State(Events* events, bool has_recorder)
      : events_(events), context_("context", events) {
    if (has_recorder) {
      recorder_.emplace("recorder", events);
    }
  }
  State(const State&) = delete;
  State& operator=(const State&) = delete;

  Target* gpu_main_graphite_recorder() {
    return recorder_ ? &*recorder_ : nullptr;
  }
  Target* graphite_shared_context() { return &context_; }

 private:
  friend class base::RefCounted<State>;
  ~State() { events_->push_back("state ends"); }

  const raw_ptr<Events> events_;
  std::optional<Target> recorder_;
  Target context_;
};

TEST(ScopedGraphitePartitionTest,
     GivesTheStatesRecorderAndContextThePartition) {
  Events events;
  auto state = base::MakeRefCounted<State>(&events, /*has_recorder=*/true);
  {
    ScopedGraphitePartition partition(6, state);
    EXPECT_EQ(state->gpu_main_graphite_recorder()->pipelinePartition(), 6u);
    EXPECT_EQ(state->graphite_shared_context()->pipelinePartition(), 6u);
  }
  EXPECT_EQ(state->gpu_main_graphite_recorder()->pipelinePartition(), 0u);
  EXPECT_EQ(state->graphite_shared_context()->pipelinePartition(), 0u);
}

// A window's teardown task, run in its own batch's scope, can drop the last
// reference to the context state after a context loss.
TEST(ScopedGraphitePartitionTest, KeepsTheStateUntilThePartitionIsGivenBack) {
  Events events;
  auto state = base::MakeRefCounted<State>(&events, /*has_recorder=*/true);
  {
    ScopedGraphitePartition partition(3, state);
    state = nullptr;
    events.push_back("work ends");
  }
  EXPECT_EQ(events, (Events{"recorder 3", "context 3", "work ends",
                            "recorder 0", "context 0", "state ends"}));
}

TEST(ScopedGraphitePartitionTest, LeavesAStateWithoutARecorderAlone) {
  Events events;
  auto state = base::MakeRefCounted<State>(&events, /*has_recorder=*/false);
  {
    ScopedGraphitePartition partition(4, state);
  }
  EXPECT_EQ(events, (Events{"context 4", "context 0"}));
}

TEST(ScopedGraphitePartitionTest, SetsNothingWithoutAState) {
  {
    ScopedGraphitePartition<State> partition(5, nullptr);
  }
  SUCCEED();
}

}  // namespace
}  // namespace xrio
