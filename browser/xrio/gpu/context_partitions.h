// SPDX-License-Identifier: AGPL-3.0-only
//
// How a device under ANGLE that releases nothing by number on its own keeps
// its cache partitions (cache_partition.h): ANGLE's Metal backend, which keeps
// the shader libraries, functions and pipeline states it compiles, and its
// Direct3D 11 backend, which keeps the shaders it copies, resolves and clears
// with. A partition
// is made for the first context that names it and held by the client that
// numbered it, a BrowserContext in Chromium, until the client releases it, so
// that a later context of the same client finds what an earlier one compiled.
// It is forgotten once the client has released it and no context names it, so
// that no context finds, or evicts, another partition's compiled work, and what
// a partition compiled goes with its client. Generic over what a partition
// holds, so that native tests check the lifetimes with a partition of their
// own.
#ifndef XRIO_GPU_CONTEXT_PARTITIONS_H_
#define XRIO_GPU_CONTEXT_PARTITIONS_H_

#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <unordered_map>
#include <utility>

namespace xrio {

// A device's partitions, by the numbers its contexts name, each held by the
// client that numbered it and by the contexts that name it, and the device's
// own, for contexts that name none. What works for a context, such as a
// compile on a worker thread, holds a std::shared_ptr to the context's
// partition, so that a forgotten partition lives until the last of them lets
// it go.
template <typename Partition>
class ContextPartitions {
 public:
  ContextPartitions() : own_(std::make_shared<Partition>()) {}
  ContextPartitions(const ContextPartitions&) = delete;
  ContextPartitions& operator=(const ContextPartitions&) = delete;

  // Partition `id` for a context that names it, or the device's own for 0.
  // The first call for a number makes the partition, which its client then
  // holds until ReleaseHeld() of the number. Each call is paired with one
  // Release() of the same number when the context ends.
  std::shared_ptr<Partition> Acquire(uint32_t id) {
    if (id == 0) {
      return own_;
    }
    std::lock_guard<std::mutex> lock(mutex_);
    Held& held = partitions_[id];
    if (!held.partition) {
      held.partition = std::make_shared<Partition>();
      held.by_client = true;
    }
    ++held.contexts;
    return held.partition;
  }

  // Ends one context's hold on partition `id`.
  void Release(uint32_t id) { Drop(id, /*by_client=*/false); }

  // Ends the client's hold on partition `id`, which the number's first
  // Acquire() began, and says whether that forgot the partition, as it does
  // when no context names it. A number that names no partition, or one the
  // client has released already, is left as it is.
  bool ReleaseHeld(uint32_t id) { return Drop(id, /*by_client=*/true); }

  // Calls `visit` with the device's own partition and each partition a number
  // names, under the lock, as when what every partition keeps must go with the
  // device it was made on. A forgotten partition that work still holds is not
  // visited.
  template <typename Visit>
  void ForEach(Visit visit) {
    std::lock_guard<std::mutex> lock(mutex_);
    visit(*own_);
    for (auto& numbered : partitions_) {
      visit(*numbered.second.partition);
    }
  }

 private:
  struct Held {
    std::shared_ptr<Partition> partition;
    bool by_client = false;
    size_t contexts = 0;
  };

  // Ends the client's hold or one context's on partition `id`, and says
  // whether that was the last hold, which forgets it: a later Acquire() of the
  // number makes a new one, and the partition goes here, outside the lock,
  // unless work still holds it.
  bool Drop(uint32_t id, bool by_client) {
    if (id == 0) {
      return false;
    }
    std::shared_ptr<Partition> released;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      const auto held = partitions_.find(id);
      if (held == partitions_.end()) {
        return false;
      }
      if (by_client) {
        if (!held->second.by_client) {
          return false;
        }
        held->second.by_client = false;
      } else if (held->second.contexts > 0) {
        --held->second.contexts;
      }
      if (held->second.by_client || held->second.contexts > 0) {
        return false;
      }
      released = std::move(held->second.partition);
      partitions_.erase(held);
    }
    return true;
  }

  const std::shared_ptr<Partition> own_;
  std::mutex mutex_;
  // Guarded by `mutex_`.
  std::unordered_map<uint32_t, Held> partitions_;
};

}  // namespace xrio

#endif  // XRIO_GPU_CONTEXT_PARTITIONS_H_
