// SPDX-License-Identifier: AGPL-3.0-only
//
// Sets the pipeline partition (pipeline_partitions.h) in which the GPU main
// thread's Graphite work draws, on the recorder and the context a GPU context
// state owns, for a scope of a client's work there: a decoder's commands, a
// shared image request, a window's tasks. The scope keeps the state: the work
// it brackets can drop every other reference to it, as a window's teardown
// task does with the window's own after a context loss, and the partition is
// given back after that work, to the recorder the state owns. Generic over the
// state, Chromium's SharedContextState, so that native tests check the order
// with a state of their own.
#ifndef XRIO_GPU_SCOPED_GRAPHITE_PARTITION_H_
#define XRIO_GPU_SCOPED_GRAPHITE_PARTITION_H_

#include <cstdint>
#include <type_traits>
#include <utility>

#include "base/memory/scoped_refptr.h"
#include "base/memory/stack_allocated.h"
#include "xrio/gpu/scoped_pipeline_partition.h"

namespace xrio {

// Gives `state`'s GPU main thread recorder and its Graphite context
// `partition` while it lives, each its own partition back after, and keeps
// `state` until then. A null state, as where a window has no GPU side, sets
// nothing. State has gpu_main_graphite_recorder() and
// graphite_shared_context(), either of which may be null.
template <typename State>
class ScopedGraphitePartition {
  STACK_ALLOCATED();

 public:
  ScopedGraphitePartition(uint32_t partition, scoped_refptr<State> state)
      : state_(std::move(state)),
        partition_(partition,
                   state_ ? state_->gpu_main_graphite_recorder() : nullptr,
                   state_ ? state_->graphite_shared_context() : nullptr) {}
  ScopedGraphitePartition(const ScopedGraphitePartition&) = delete;
  ScopedGraphitePartition& operator=(const ScopedGraphitePartition&) = delete;

 private:
  using Recorder = std::remove_pointer_t<
      decltype(std::declval<State&>().gpu_main_graphite_recorder())>;
  using Context = std::remove_pointer_t<
      decltype(std::declval<State&>().graphite_shared_context())>;

  // Declared before the partition, so that the state, and the recorder it
  // owns, outlive the partition's return.
  const scoped_refptr<State> state_;
  const ScopedPipelinePartition<Recorder, Context> partition_;
};

}  // namespace xrio

#endif  // XRIO_GPU_SCOPED_GRAPHITE_PARTITION_H_
