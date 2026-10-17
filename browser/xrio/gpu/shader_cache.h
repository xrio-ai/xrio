// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_SHADER_CACHE_H_
#define XRIO_GPU_SHADER_CACHE_H_

#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/unguessable_token.h"

namespace gl {
class GLApi;
}

namespace xrio {

// WebGL needs context callbacks to keep the display's shared cache out of its
// shader and program lookup path. Other clients retain their feature setting.
bool UseContextBlobCache(bool webgl, bool enabled);

// WebGL keys carry the BrowserContext of the renderer that made them, so that
// every renderer of a BrowserContext finds its programs, as every renderer of
// Chrome finds Chrome's, and no other BrowserContext does. The browser names
// the BrowserContext when it establishes the GPU channel, never the renderer.
// Always prefix WebGL keys so a late disk-cache handle cannot change a live
// context's in-memory namespace.
std::vector<uint8_t> ShaderCacheKey(
    bool webgl,
    const base::UnguessableToken& browser_context,
    base::span<const uint8_t> key);

// Replacing live callbacks with stateless misses prevents deferred program
// destruction from writing an isolated context's data into the display cache.
void ClearShaderCacheCallbacks(bool webgl, bool has_disk_cache, gl::GLApi* api);

// Disk entries retain ANGLE's original keys so they work after browser restart.
base::RepeatingCallback<void(const std::string&, const std::string&)>
ShaderDiskCacheCallback(
    bool webgl,
    base::span<const uint8_t> key,
    base::RepeatingCallback<void(const std::string&, const std::string&)>
        callback);

// A real disk-cache handle permits original keys from the shared store. This
// preserves regular-profile behavior; it does not partition persistent
// profiles. The size types match PassthroughProgramCache::Get's existing
// boundary.
template <typename Cache>
size_t ReadShaderCache(Cache* cache,
                       bool webgl,
                       const base::UnguessableToken& browser_context,
                       bool has_disk_cache,
                       const std::vector<uint8_t>& key,
                       void* value,
                       size_t value_size) {
  size_t size = cache->Get(ShaderCacheKey(webgl, browser_context, key), value,
                           value_size);
  // A raw fallback hit records one miss and one hit in Chromium's
  // Gpu.PassthroughProgramCacheLoadHitInCache histogram.
  if (size == 0 && webgl && has_disk_cache) {
    size = cache->Get(key, value, value_size);
  }
  return size;
}

// Keeps original disk keys separate from the BrowserContext's memory
// namespace.
template <typename Cache>
void WriteShaderCache(
    Cache* cache,
    bool webgl,
    const base::UnguessableToken& browser_context,
    std::vector<uint8_t> key,
    std::vector<uint8_t> value,
    base::RepeatingCallback<void(const std::string&, const std::string&)>
        callback) {
  cache->Set(ShaderCacheKey(webgl, browser_context, key), std::move(value),
             ShaderDiskCacheCallback(webgl, key, std::move(callback)));
}

// Records a program a Session's WebGL context linked from source in the
// BrowserContext's namespace of the program cache, where ANGLE keeps the
// program itself, and returns whether one of its renderers linked it before,
// so that the link loads it from the cache. No disk cache keeps the record.
template <typename Cache>
bool RecordLinkedProgram(Cache* cache,
                         const base::UnguessableToken& browser_context,
                         std::string_view program) {
  if (!cache) {
    return false;
  }
  const std::string marker = "xrio-linked-program:" + std::string(program);
  std::vector<uint8_t> key = ShaderCacheKey(/*webgl=*/true, browser_context,
                                            base::as_byte_span(marker));
  if (cache->Get(key, nullptr, 0) > 0) {
    return true;
  }
  cache->Set(
      std::move(key), std::vector<uint8_t>(1, 1),
      base::BindRepeating([](const std::string&, const std::string&) {}));
  return false;
}

}  // namespace xrio

#endif  // XRIO_GPU_SHADER_CACHE_H_
