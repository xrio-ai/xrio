// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_SHADER_CACHE_H_
#define XRIO_GPU_SHADER_CACHE_H_

#include <cstddef>
#include <cstdint>
#include <map>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/base64.h"
#include "base/callback_list.h"
#include "base/containers/lru_cache.h"
#include "base/containers/span.h"
#include "base/functional/callback.h"
#include "base/synchronization/lock.h"
#include "base/thread_annotations.h"
#include "base/unguessable_token.h"

namespace gl {
class GLApi;
}

namespace xrio {

// WebGL needs context callbacks to keep the display's shared cache out of its
// shader and program lookup path. Other clients retain their feature setting.
bool UseContextBlobCache(bool webgl, bool enabled);

// Releases a cache partition of the device under ANGLE
// (xrio/gpu/cache_partition.h).
using ReleaseCachePartition = base::RepeatingCallback<void(uint32_t)>;

// The WebGL shaders and programs of each BrowserContext, which the GPU
// process keeps apart from its program cache, and the cache partition in
// which the device under ANGLE keeps what it compiles for the
// BrowserContext's WebGL. Every renderer of a BrowserContext finds the
// entries and compiled work the others made, as every renderer of Chrome
// finds Chrome's, and no other BrowserContext does. Each BrowserContext has
// the whole program cache budget, so that only its own work evicts its
// entries, as only Chrome's work evicts Chrome's: in one shared budget, a page
// could tell how much another BrowserContext had compiled by its own entries'
// eviction. The browser names the BrowserContext when it establishes the GPU
// channel, never the renderer.
class BrowserContextShaders {
 public:
  using Key = std::vector<uint8_t>;
  using Value = std::vector<uint8_t>;

  // The GPU process's entries.
  static BrowserContextShaders& Get();

  // Releases cache partitions on the Vulkan device under the GPU process's
  // ANGLE.
  BrowserContextShaders();
  // Releases them through `release_cache_partition`.
  explicit BrowserContextShaders(ReleaseCachePartition release_cache_partition);
  BrowserContextShaders(const BrowserContextShaders&) = delete;
  BrowserContextShaders& operator=(const BrowserContextShaders&) = delete;
  ~BrowserContextShaders();

  // Returns the size of the BrowserContext's entry for `key`, or 0 if it has
  // none, and copies the entry into `value` when `value_size` holds it, as
  // Chromium's program cache does.
  size_t Read(const base::UnguessableToken& browser_context,
              const Key& key,
              void* value,
              size_t value_size);

  // Keeps `value` for `key`, evicting the BrowserContext's least recently used
  // entries beyond `budget` bytes. Returns false, keeping nothing, for a value
  // larger than the budget.
  bool Write(const base::UnguessableToken& browser_context,
             Key key,
             Value value,
             size_t budget);

  // Trims every BrowserContext's entries to `limit` bytes, under the memory
  // pressure that trims Chromium's program cache to it.
  void Trim(size_t limit);

  // The BrowserContext's cache partition, numbered when first asked for. It
  // goes with the BrowserContext's entries, and no number is given twice, so
  // a released partition's compiled work is never found again.
  uint32_t CachePartition(const base::UnguessableToken& browser_context);

  // A BrowserContext's entries and cache partition go once the browser has
  // ended it and no channel of its renderers remains, whichever comes last. An
  // ended BrowserContext's renderers can still be ending, and a BrowserContext
  // can outlive all of its renderers, as a Session between two pages does, so
  // its entries last as long as one of its pages can use them, and no ended
  // BrowserContext keeps memory. `channel_remains` says whether a channel of it
  // remains.

  // The browser has ended the BrowserContext.
  void EndBrowserContext(const base::UnguessableToken& browser_context,
                         bool channel_remains);

  // A channel of one of the BrowserContext's renderers has ended.
  void EndChannel(const base::UnguessableToken& browser_context,
                  bool channel_remains);

  // A cache partition of no BrowserContext, for a client the GPU process ends
  // itself, a window's display compositor, which draws in it
  // (pipeline_partitions.h). Numbered as the BrowserContexts' are, so that no
  // number names two partitions.
  uint32_t NewPartition();

  // Releases a partition from NewPartition() once its client has ended,
  // through the release callbacks alone: no WebGL context names such a
  // partition, so the device under ANGLE keeps nothing in it.
  void ReleasePartition(uint32_t partition);

  // Calls `released` with each cache partition released from now on, after
  // the device under ANGLE has released it, for Graphite's pipelines, which
  // the GPU process keeps by the same partitions. Partitions are released on
  // the GPU main thread, where callbacks are added, and their subscriptions
  // end, too.
  base::CallbackListSubscription AddReleaseCallback(
      ReleaseCachePartition released);

 private:
  struct Entries {
    Entries();
    ~Entries();

    base::LRUCache<Key, Value> store{base::LRUCache<Key, Value>::NO_AUTO_EVICT};
    size_t bytes = 0;
  };

  // Evicts the least recently used of `entries` until they hold `limit` bytes.
  static void TrimEntries(Entries& entries, size_t limit);

  // Numbers a partition, under the lock.
  uint32_t NewPartitionLocked() EXCLUSIVE_LOCKS_REQUIRED(lock_);

  // Releases a BrowserContext's `partition` everywhere it is kept, outside
  // the lock.
  void Release(uint32_t partition);

  // Drops an ended BrowserContext's entries once no channel of it remains, and
  // returns its cache partition, which the caller releases outside the lock,
  // or 0. `ended_by` names the end that came last, for the release's trace
  // event.
  uint32_t ReleaseLocked(const base::UnguessableToken& browser_context,
                         bool channel_remains,
                         const char* ended_by) EXCLUSIVE_LOCKS_REQUIRED(lock_);

  const ReleaseCachePartition release_cache_partition_;
  // Not thread-safe: partitions are released, and callbacks added and
  // removed, on the GPU main thread.
  base::RepeatingCallbackList<void(uint32_t)> release_callbacks_;
  base::Lock lock_;
  std::map<base::UnguessableToken, Entries> entries_ GUARDED_BY(lock_);
  std::map<base::UnguessableToken, uint32_t> cache_partitions_
      GUARDED_BY(lock_);
  uint32_t last_cache_partition_ GUARDED_BY(lock_) = 0;
  // BrowserContexts the browser has ended, whose renderers' channels remain.
  std::set<base::UnguessableToken> ended_ GUARDED_BY(lock_);
};

// The cache partition a WebGL context of `browser_context` names when it is
// created, or 0 where nothing under ANGLE keeps partitions: SwiftShader does,
// under ANGLE's Vulkan backend, in a build with Vulkan; ANGLE's Metal backend
// keeps its shader libraries, functions and pipeline states by them, and its
// Direct3D 11 backend, on a GPU or on WARP, Windows's software device, the
// shaders it copies, resolves and clears with, each held until the
// BrowserContext's entries go and then released with its last context.
uint32_t WebGLCachePartition(const base::UnguessableToken& browser_context);

// The pipeline partition (pipeline_partitions.h) in which the Graphite work of
// `browser_context`'s renderers draws: the BrowserContext's cache partition,
// or 0, the shared partition, for the browser's own work, whose channel names
// no BrowserContext.
uint32_t GraphitePartition(const base::UnguessableToken& browser_context);

// Whether one of `channels` belongs to `browser_context`.
template <typename Channels>
bool HasChannel(const base::UnguessableToken& browser_context,
                const Channels& channels) {
  for (const auto& [client_id, channel] : channels) {
    if (channel->browser_context_token() == browser_context) {
      return true;
    }
  }
  return false;
}

// The browser has ended `browser_context`; `channels` are the GPU process's.
template <typename Channels>
void EndBrowserContextShaders(const base::UnguessableToken& browser_context,
                              const Channels& channels) {
  BrowserContextShaders::Get().EndBrowserContext(
      browser_context, HasChannel(browser_context, channels));
}

// Channels of `browser_contexts` have ended; `channels` are those that remain.
template <typename Channels>
void EndChannelShaders(
    const std::vector<base::UnguessableToken>& browser_contexts,
    const Channels& channels) {
  for (const auto& browser_context : browser_contexts) {
    BrowserContextShaders::Get().EndChannel(
        browser_context, HasChannel(browser_context, channels));
  }
}

// The BrowserContexts `channels` belong to, before they end.
template <typename Channels>
std::vector<base::UnguessableToken> ChannelBrowserContexts(
    const Channels& channels) {
  std::vector<base::UnguessableToken> browser_contexts;
  for (const auto& [client_id, channel] : channels) {
    browser_contexts.push_back(channel->browser_context_token());
  }
  return browser_contexts;
}

// Replacing live callbacks with stateless misses prevents deferred program
// destruction from writing an isolated context's data into the display cache.
void ClearShaderCacheCallbacks(bool webgl, bool has_disk_cache, gl::GLApi* api);

// Reads a WebGL context's entry from its BrowserContext's shaders, and any
// other client's from `cache`. After a WebGL miss, a real disk-cache handle
// permits the entries `cache` loaded from the disk, under ANGLE's original
// keys, so a regular profile reuses its programs after a restart. That
// fallback is gated by having a handle, not scoped to it: it reads `cache`'s
// other entries too. The size types match PassthroughProgramCache::Get's
// existing boundary.
template <typename Cache>
size_t ReadShaderCache(Cache* cache,
                       bool webgl,
                       const base::UnguessableToken& browser_context,
                       bool has_disk_cache,
                       const std::vector<uint8_t>& key,
                       void* value,
                       size_t value_size) {
  if (!webgl) {
    return cache->Get(key, value, value_size);
  }
  // Each lookup counts in Chromium's Gpu.PassthroughProgramCacheLoadHitInCache
  // histogram, as it did in `cache`, so a fallback hit counts a miss, then a
  // hit.
  size_t size = BrowserContextShaders::Get().Read(browser_context, key, value,
                                                  value_size);
  if (size == 0 && has_disk_cache) {
    size = cache->Get(key, value, value_size);
  }
  return size;
}

// Keeps a WebGL context's entry in its BrowserContext's shaders, within the
// budget `cache` has now, and any other client's in `cache`. Like `cache`, it
// hands a kept entry to `callback` under its original key, for a disk cache to
// keep if the channel has a handle.
template <typename Cache>
void WriteShaderCache(
    Cache* cache,
    bool webgl,
    const base::UnguessableToken& browser_context,
    std::vector<uint8_t> key,
    std::vector<uint8_t> value,
    base::RepeatingCallback<void(const std::string&, const std::string&)>
        callback) {
  if (!webgl) {
    cache->Set(std::move(key), std::move(value), std::move(callback));
    return;
  }
  const size_t budget = cache->CurrentMaxSizeBytes();
  if (value.size() > budget) {
    return;
  }
  callback.Run(base::Base64Encode(key), base::Base64Encode(value));
  BrowserContextShaders::Get().Write(browser_context, std::move(key),
                                     std::move(value), budget);
}

// Records a program a Session's WebGL context linked from source among its
// BrowserContext's shaders, where ANGLE keeps the program itself, and returns
// whether one of its renderers linked it before, so that the link loads it
// from the cache. No disk cache keeps the record.
template <typename Cache>
bool RecordLinkedProgram(Cache* cache,
                         const base::UnguessableToken& browser_context,
                         std::string_view program) {
  if (!cache) {
    return false;
  }
  const std::string marker = "xrio-linked-program:" + std::string(program);
  BrowserContextShaders::Key key(marker.begin(), marker.end());
  BrowserContextShaders& shaders = BrowserContextShaders::Get();
  if (shaders.Read(browser_context, key, nullptr, 0) > 0) {
    return true;
  }
  shaders.Write(browser_context, std::move(key),
                BrowserContextShaders::Value(1, 1),
                cache->CurrentMaxSizeBytes());
  return false;
}

}  // namespace xrio

#endif  // XRIO_GPU_SHADER_CACHE_H_
