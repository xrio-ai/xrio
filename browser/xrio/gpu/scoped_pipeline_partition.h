// SPDX-License-Identifier: AGPL-3.0-only
//
// Sets the pipeline partition (pipeline_partitions.h) in which Graphite draws
// for a scope. Graphite's recorders and its context are shared by every client
// of the GPU process, so each client's work sets its own partition on what it
// draws with while it runs, and gives each its partition back after, as a
// decoder's commands do, a window's paint does until it snaps, and a device's
// flush does. A device made meanwhile keeps the partition, so its draws stay in
// it whichever client's work later flushes them. Generic over what it sets,
// Graphite's recorder and Chromium's wrapper of its context, so that native
// tests check it with targets of their own. Plain C++, since Skia builds it in
// too.
#ifndef XRIO_GPU_SCOPED_PIPELINE_PARTITION_H_
#define XRIO_GPU_SCOPED_PIPELINE_PARTITION_H_

#include <cstddef>
#include <cstdint>
#include <tuple>
#include <utility>

namespace xrio {

// Gives each of its targets `partition` while it lives, and each its own
// partition back after. A null target, as where the GPU process draws with
// Ganesh and has no Graphite recorder, is left alone. Each target has
// pipelinePartition() and setPipelinePartition(uint32_t), and outlives the
// scope: its owner keeps it.
template <typename... Targets>
class ScopedPipelinePartition {
 public:
  explicit ScopedPipelinePartition(uint32_t partition, Targets*... targets)
      : targets_(targets...), own_{Partition(targets)...} {
    (Set(targets, partition), ...);
  }
  ScopedPipelinePartition(const ScopedPipelinePartition&) = delete;
  ScopedPipelinePartition& operator=(const ScopedPipelinePartition&) = delete;
  ~ScopedPipelinePartition() { Restore(std::index_sequence_for<Targets...>()); }

 private:
  template <typename Target>
  static uint32_t Partition(Target* target) {
    return target ? target->pipelinePartition() : 0;
  }

  template <typename Target>
  static void Set(Target* target, uint32_t partition) {
    if (target) {
      target->setPipelinePartition(partition);
    }
  }

  template <size_t... Index>
  void Restore(std::index_sequence<Index...>) {
    (Set(std::get<Index>(targets_), own_[Index]), ...);
  }

  const std::tuple<Targets*...> targets_;
  const uint32_t own_[sizeof...(Targets)];
};

}  // namespace xrio

#endif  // XRIO_GPU_SCOPED_PIPELINE_PARTITION_H_
