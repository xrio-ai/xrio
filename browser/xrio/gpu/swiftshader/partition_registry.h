// SPDX-License-Identifier: AGPL-3.0-only
//
// How SwiftShader keeps a device's cache partitions (cache_partition.h): by
// number, made when first named, forgotten when released, and bound to the
// thread that runs a partition's work. Generic over what a partition holds,
// so that native tests check the lifetimes with a partition of their own.
#ifndef XRIO_GPU_SWIFTSHADER_PARTITION_REGISTRY_H_
#define XRIO_GPU_SWIFTSHADER_PARTITION_REGISTRY_H_

#include <cstdint>
#include <memory>
#include <mutex>
#include <unordered_map>
#include <utility>

namespace xrio {

// A device's partitions, by the numbers its client gives them, and the
// device's own, for work that names none. What holds a partition, such as a
// queued submission or a draw, holds a std::shared_ptr to it, so that a
// released partition lives until the last of them lets it go.
template <typename Partition>
class PartitionRegistry {
 public:
  // Makes a partition current on the calling thread for as long as it lives,
  // or none for null, so that the work the thread starts meanwhile finds it.
  // Bindings do not nest.
  class Binding {
   public:
    explicit Binding(Partition* partition) { Bound() = partition; }
    ~Binding() { Bound() = nullptr; }
    Binding(const Binding&) = delete;
    Binding& operator=(const Binding&) = delete;
  };

  PartitionRegistry() : own_(std::make_shared<Partition>()) {}
  PartitionRegistry(const PartitionRegistry&) = delete;
  PartitionRegistry& operator=(const PartitionRegistry&) = delete;

  // Partition `id`, made when first named, or null for 0, which names the
  // device's own.
  std::shared_ptr<Partition> Get(uint32_t id) {
    if (id == 0) {
      return nullptr;
    }
    std::lock_guard<std::mutex> lock(mutex_);
    std::shared_ptr<Partition>& partition = partitions_[id];
    if (!partition) {
      partition = std::make_shared<Partition>();
    }
    return partition;
  }

  // The partition bound to the calling thread, or the device's own.
  Partition& Current() {
    Partition* bound = Bound();
    return bound ? *bound : *own_;
  }

  // Forgets partition `id`: a later Get() of the number makes a new one. The
  // partition goes here, outside the lock, unless work still holds it.
  void Release(uint32_t id) {
    std::shared_ptr<Partition> released;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      const auto partition = partitions_.find(id);
      if (partition == partitions_.end()) {
        return;
      }
      released = std::move(partition->second);
      partitions_.erase(partition);
    }
  }

  // Calls `visit` with the device's own partition and each one not released,
  // under the registry's lock.
  template <typename Visit>
  void ForEach(Visit&& visit) {
    visit(*own_);
    std::lock_guard<std::mutex> lock(mutex_);
    for (auto& [id, partition] : partitions_) {
      visit(*partition);
    }
  }

 private:
  // The calling thread's binding, one for each kind of partition.
  static Partition*& Bound() {
    thread_local Partition* bound = nullptr;
    return bound;
  }

  const std::shared_ptr<Partition> own_;
  std::mutex mutex_;
  // Guarded by `mutex_`.
  std::unordered_map<uint32_t, std::shared_ptr<Partition>> partitions_;
};

}  // namespace xrio

#endif  // XRIO_GPU_SWIFTSHADER_PARTITION_REGISTRY_H_
