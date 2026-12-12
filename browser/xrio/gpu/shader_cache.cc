// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/shader_cache.h"

#include "base/check_op.h"
#include "base/compiler_specific.h"
#include "base/functional/bind.h"
#include "base/metrics/histogram_macros.h"
#include "base/no_destructor.h"
#include "base/trace_event/trace_event.h"
#include "ui/gl/angle_implementation.h"
#include "ui/gl/buildflags.h"
#include "ui/gl/gl_bindings.h"
#include "ui/gl/gl_display.h"
#include "ui/gl/gl_implementation.h"
#include "ui/gl/gl_utils.h"
#include "xrio/gpu/cache_partition.h"
#include "xrio/gpu/cache_partition_vulkan.h"

#if BUILDFLAG(ENABLE_VULKAN)
#include "ui/gl/gl_angle_util_vulkan.h"
#endif

namespace xrio {
namespace {

// Whether ANGLE's backend `angle` keeps cache partitions itself and lets one go
// through eglProgramCacheResizeANGLE's release mode: Metal, and Direct3D 11 on
// a GPU or on WARP, Windows's software device.
bool ReleasesThroughAngle(gl::ANGLEImplementation angle) {
  return angle == gl::ANGLEImplementation::kMetal ||
         angle == gl::ANGLEImplementation::kD3D11 ||
         angle == gl::ANGLEImplementation::kD3D11Warp;
}

// Whether `angle` keeps cache partitions and lets each go when its
// BrowserContext ends: the backends above, and SwiftShader, which keeps them
// under ANGLE's Vulkan backend and is reached for the release only where the
// build has Vulkan.
bool KeepsCachePartitions(gl::ANGLEImplementation angle) {
#if BUILDFLAG(ENABLE_VULKAN)
  if (angle == gl::ANGLEImplementation::kSwiftShader) {
    return true;
  }
#endif
  return ReleasesThroughAngle(angle);
}
GLsizeiptr GL_APIENTRY
EmptyBlobCacheGet(const void*, GLsizeiptr, void*, GLsizeiptr, const void*) {
  return 0;
}
void GL_APIENTRY EmptyBlobCacheSet(const void*,
                                   GLsizeiptr,
                                   const void*,
                                   GLsizeiptr,
                                   const void*) {}

// Ends the BrowserContext's hold on `partition` in ANGLE's Metal or Direct3D
// 11 backend, the latter on a GPU or on WARP, Windows's software device, on
// the display ANGLE made every WebGL context on, through the mode of
// eglProgramCacheResizeANGLE that cache_partition.h defines. Looked up at
// each release, which comes once per BrowserContext. The call goes through a
// pointer resolved at run time into ANGLE's EGL library, which control-flow
// integrity's check cannot pass, as below.
NO_SANITIZE("cfi-icall")
void ReleaseAngleCachePartition(uint32_t partition) {
  gl::GLDisplayEGL* display = gl::GetDefaultDisplayEGL();
  const auto resize = reinterpret_cast<PFNEGLPROGRAMCACHERESIZEANGLEPROC>(
      gl::GetGLProcAddress("eglProgramCacheResizeANGLE"));
  if (!display || !resize) {
    return;
  }
  resize(display->GetDisplay(), static_cast<EGLint>(partition),
         EGL_PROGRAM_CACHE_RELEASE_PARTITION_XRIO);
}

// Releases `partition` through the device function SwiftShader adds, which
// the device under ANGLE gives only when it is SwiftShader, or, under ANGLE's
// Metal or Direct3D 11 backend, through ReleaseAngleCachePartition(). Looked
// up at each release, which comes once per BrowserContext.
//
// Each of the three Vulkan calls goes through a pointer resolved at run time
// into the Vulkan libraries ANGLE loads, so control-flow integrity's check of
// it can never pass: no function of those libraries is in this binary's
// tables, so in a build with the check every call here stops the GPU process.
// Chromium exempts its own calls through Vulkan's resolved pointers the same
// way.
NO_SANITIZE("cfi-icall")
void ReleaseDeviceCachePartition(uint32_t partition) {
  if (ReleasesThroughAngle(gl::GetANGLEImplementation())) {
    ReleaseAngleCachePartition(partition);
    return;
  }
#if BUILDFLAG(ENABLE_VULKAN)
  const PFN_vkGetInstanceProcAddr get_instance_proc_addr =
      gl::QueryVkGetInstanceProcAddrFromANGLE();
  const VkInstance instance = gl::QueryVkInstanceFromANGLE();
  const VkDevice device = gl::QueryVkDeviceFromANGLE();
  if (!get_instance_proc_addr || !instance || !device) {
    return;
  }
  const auto get_device_proc_addr = reinterpret_cast<PFN_vkGetDeviceProcAddr>(
      get_instance_proc_addr(instance, "vkGetDeviceProcAddr"));
  if (!get_device_proc_addr) {
    return;
  }
  const auto release = reinterpret_cast<PFN_vkReleaseCachePartitionXRIO>(
      get_device_proc_addr(device, VK_XRIO_RELEASE_CACHE_PARTITION_NAME));
  if (release) {
    release(device, partition);
  }
#endif
}
}  // namespace

void ClearShaderCacheCallbacks(bool webgl,
                               bool has_disk_cache,
                               gl::GLApi* api) {
  if (webgl && !has_disk_cache) {
    api->glBlobCacheCallbacksANGLEFn(EmptyBlobCacheSet, EmptyBlobCacheGet,
                                     nullptr);
  } else {
    api->glBlobCacheCallbacksANGLEFn(nullptr, nullptr, nullptr);
  }
}

bool UseContextBlobCache(bool webgl, bool enabled) {
  return webgl || enabled;
}

BrowserContextShaders::Entries::Entries() = default;
BrowserContextShaders::Entries::~Entries() = default;

BrowserContextShaders::BrowserContextShaders()
    : BrowserContextShaders(base::BindRepeating(&ReleaseDeviceCachePartition)) {
}

BrowserContextShaders::BrowserContextShaders(
    ReleaseCachePartition release_cache_partition)
    : release_cache_partition_(std::move(release_cache_partition)) {}

BrowserContextShaders::~BrowserContextShaders() = default;

// static
BrowserContextShaders& BrowserContextShaders::Get() {
  static base::NoDestructor<BrowserContextShaders> shaders;
  return *shaders;
}

size_t BrowserContextShaders::Read(
    const base::UnguessableToken& browser_context,
    const Key& key,
    void* value,
    size_t value_size) {
  base::AutoLock lock(lock_);
  bool hit = false;
  size_t size = 0;
  if (auto entries = entries_.find(browser_context);
      entries != entries_.end()) {
    if (auto found = entries->second.store.Get(key);
        found != entries->second.store.end()) {
      const Value& entry = found->second;
      if (value_size > 0 && value_size >= entry.size()) {
        // SAFETY: ANGLE gives `value_size` writable bytes, which hold `entry`.
        UNSAFE_BUFFERS(base::span(static_cast<uint8_t*>(value), entry.size()))
            .copy_from(base::span(entry));
      }
      hit = true;
      size = entry.size();
    }
  }
  UMA_HISTOGRAM_BOOLEAN("Gpu.PassthroughProgramCacheLoadHitInCache", hit);
  return size;
}

bool BrowserContextShaders::Write(const base::UnguessableToken& browser_context,
                                  Key key,
                                  Value value,
                                  size_t budget) {
  if (value.size() > budget) {
    return false;
  }
  base::AutoLock lock(lock_);
  Entries& entries = entries_[browser_context];
  // A new value for a key replaces the old one, as in Chromium's cache.
  if (auto existing = entries.store.Peek(key);
      existing != entries.store.end()) {
    entries.bytes -= existing->second.size();
    entries.store.Erase(existing);
  }
  TrimEntries(entries, budget - value.size());
  entries.bytes += value.size();
  entries.store.Put(std::move(key), std::move(value));
  return true;
}

void BrowserContextShaders::Trim(size_t limit) {
  base::AutoLock lock(lock_);
  for (auto it = entries_.begin(); it != entries_.end();) {
    TrimEntries(it->second, limit);
    it = it->second.store.empty() ? entries_.erase(it) : std::next(it);
  }
}

uint32_t BrowserContextShaders::CachePartition(
    const base::UnguessableToken& browser_context) {
  base::AutoLock lock(lock_);
  uint32_t& partition = cache_partitions_[browser_context];
  if (partition == 0) {
    partition = NewPartitionLocked();
  }
  return partition;
}

uint32_t BrowserContextShaders::NewPartition() {
  base::AutoLock lock(lock_);
  return NewPartitionLocked();
}

uint32_t BrowserContextShaders::NewPartitionLocked() {
  // EGL carries the number as a positive EGLint.
  CHECK_LT(last_cache_partition_, uint32_t{INT32_MAX});
  return ++last_cache_partition_;
}

void BrowserContextShaders::ReleasePartition(uint32_t partition) {
  // Lets a trace show that a window's partition went, apart from the
  // BrowserContexts' releases.
  TRACE_EVENT_INSTANT("gpu", "BrowserContextShaders::ReleasePartition",
                      "partition", partition);
  release_callbacks_.Notify(partition);
}

base::CallbackListSubscription BrowserContextShaders::AddReleaseCallback(
    ReleaseCachePartition released) {
  return release_callbacks_.Add(std::move(released));
}

void BrowserContextShaders::Release(uint32_t partition) {
  release_cache_partition_.Run(partition);
  release_callbacks_.Notify(partition);
}

void BrowserContextShaders::EndBrowserContext(
    const base::UnguessableToken& browser_context,
    bool channel_remains) {
  uint32_t partition;
  {
    base::AutoLock lock(lock_);
    ended_.insert(browser_context);
    partition =
        ReleaseLocked(browser_context, channel_remains, "browser context");
  }
  if (partition != 0) {
    Release(partition);
  }
}

void BrowserContextShaders::EndChannel(
    const base::UnguessableToken& browser_context,
    bool channel_remains) {
  uint32_t partition;
  {
    base::AutoLock lock(lock_);
    partition = ReleaseLocked(browser_context, channel_remains, "channel");
  }
  if (partition != 0) {
    Release(partition);
  }
}

uint32_t BrowserContextShaders::ReleaseLocked(
    const base::UnguessableToken& browser_context,
    bool channel_remains,
    const char* ended_by) {
  if (channel_remains || !ended_.contains(browser_context)) {
    return 0;
  }
  ended_.erase(browser_context);
  const auto entries = entries_.find(browser_context);
  const size_t bytes = entries == entries_.end() ? 0 : entries->second.bytes;
  if (entries != entries_.end()) {
    entries_.erase(entries);
  }
  uint32_t released = 0;
  if (const auto partition = cache_partitions_.find(browser_context);
      partition != cache_partitions_.end()) {
    released = partition->second;
    cache_partitions_.erase(partition);
  }
  // Lets a trace show that an ended BrowserContext's entries went, at which
  // end, and which cache partition, if any, goes with them.
  TRACE_EVENT_INSTANT("gpu", "BrowserContextShaders::Release", "bytes", bytes,
                      "ended_by", ended_by, "partition", released);
  return released;
}

uint32_t WebGLCachePartition(const base::UnguessableToken& browser_context) {
  if (browser_context.is_empty() ||
      !KeepsCachePartitions(gl::GetANGLEImplementation())) {
    return 0;
  }
  return BrowserContextShaders::Get().CachePartition(browser_context);
}

uint32_t GraphitePartition(const base::UnguessableToken& browser_context) {
  if (browser_context.is_empty()) {
    return 0;
  }
  return BrowserContextShaders::Get().CachePartition(browser_context);
}

// static
void BrowserContextShaders::TrimEntries(Entries& entries, size_t limit) {
  while (entries.bytes > limit) {
    auto oldest = entries.store.rbegin();
    entries.bytes -= oldest->second.size();
    entries.store.Erase(oldest);
  }
}

}  // namespace xrio
