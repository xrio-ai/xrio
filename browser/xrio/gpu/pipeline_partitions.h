// SPDX-License-Identifier: AGPL-3.0-only
//
// How Skia's Graphite keeps the pipelines it compiles apart by pipeline
// partition. The GPU process draws all content with one Graphite context,
// which compiles a pipeline the first time anything draws a kind of content
// and keeps it for every later draw of that kind. A client the GPU process
// gives a partition of its own, a BrowserContext's renderers or a window's
// display compositor, draws in it: its pipelines are compiled for it and kept
// in the partition's own cache, as large as the one shared cache was, so that
// no client finds, or evicts, a pipeline another client's drawing compiled,
// and a client's first draw of a kind costs what it costs where nothing has
// drawn that kind. Work that names no partition, the browser's own, keeps the
// shared cache. Generic over the cache, so that native tests check the
// partitions with a cache of their own.
#ifndef XRIO_GPU_PIPELINE_PARTITIONS_H_
#define XRIO_GPU_PIPELINE_PARTITIONS_H_

#include <cstdint>
#include <functional>
#include <memory>
#include <unordered_map>
#include <unordered_set>
#include <utility>

namespace xrio {

// A cache for each partition, made when the partition first keeps something,
// and the shared cache, for work of no partition, numbered 0. Not thread-safe:
// its owner guards it, as Graphite's GlobalCache does with its lock.
template <typename Cache>
class PipelinePartitions {
 public:
  using MakeCache = std::function<std::unique_ptr<Cache>()>;

  // `make_cache` makes an empty cache, as the shared cache was made.
  explicit PipelinePartitions(MakeCache make_cache)
      : make_cache_(std::move(make_cache)), shared_(make_cache_()) {}
  PipelinePartitions(const PipelinePartitions&) = delete;
  PipelinePartitions& operator=(const PipelinePartitions&) = delete;

  // The cache of `partition`, or null where the partition keeps nothing.
  Cache* Find(uint32_t partition) {
    if (partition == 0) {
      return shared_.get();
    }
    const auto found = partitions_.find(partition);
    return found == partitions_.end() ? nullptr : found->second.get();
  }

  // The cache of `partition`, made if it has none, or null for a dropped
  // partition, which keeps nothing again: a draw that flushes after its
  // partition was dropped uses what it compiles once, and leaves no cache that
  // nothing would drop.
  Cache* FindOrMake(uint32_t partition) {
    if (Cache* cache = Find(partition)) {
      return cache;
    }
    if (dropped_.contains(partition)) {
      return nullptr;
    }
    return partitions_.emplace(partition, make_cache_()).first->second.get();
  }

  // Forgets the cache of `partition`, which keeps nothing from then on, and
  // returns it, for the owner to destroy outside its lock. The shared cache,
  // 0, is never dropped.
  std::unique_ptr<Cache> Drop(uint32_t partition) {
    if (partition == 0) {
      return nullptr;
    }
    dropped_.insert(partition);
    const auto found = partitions_.find(partition);
    if (found == partitions_.end()) {
      return nullptr;
    }
    std::unique_ptr<Cache> cache = std::move(found->second);
    partitions_.erase(found);
    return cache;
  }

  // Calls `visit(cache)` for the shared cache and each partition's.
  template <typename Visit>
  void ForEach(Visit visit) {
    visit(*shared_);
    for (auto& [partition, cache] : partitions_) {
      visit(*cache);
    }
  }
  template <typename Visit>
  void ForEach(Visit visit) const {
    visit(std::as_const(*shared_));
    for (const auto& [partition, cache] : partitions_) {
      visit(std::as_const(*cache));
    }
  }

  // Empties the shared cache and forgets every partition's, where the shared
  // cache alone was emptied before. A dropped partition stays dropped.
  void Clear() {
    partitions_.clear();
    shared_ = make_cache_();
  }

 private:
  const MakeCache make_cache_;
  std::unique_ptr<Cache> shared_;
  std::unordered_map<uint32_t, std::unique_ptr<Cache>> partitions_;
  // Numbers are never given twice, so a dropped partition is never drawn in
  // again but by draws recorded before the drop. A few bytes for each
  // partition the process drops.
  std::unordered_set<uint32_t> dropped_;
};

}  // namespace xrio

#endif  // XRIO_GPU_PIPELINE_PARTITIONS_H_
