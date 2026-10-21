// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/shader_cache.h"

#include "base/compiler_specific.h"
#include "base/metrics/histogram_macros.h"
#include "base/no_destructor.h"
#include "base/trace_event/trace_event.h"
#include "ui/gl/gl_bindings.h"

namespace xrio {
namespace {
GLsizeiptr GL_APIENTRY
EmptyBlobCacheGet(const void*, GLsizeiptr, void*, GLsizeiptr, const void*) {
  return 0;
}
void GL_APIENTRY EmptyBlobCacheSet(const void*,
                                   GLsizeiptr,
                                   const void*,
                                   GLsizeiptr,
                                   const void*) {}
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

BrowserContextShaders::BrowserContextShaders() = default;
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

void BrowserContextShaders::EndBrowserContext(
    const base::UnguessableToken& browser_context,
    bool channel_remains) {
  base::AutoLock lock(lock_);
  ended_.insert(browser_context);
  ReleaseLocked(browser_context, channel_remains, "browser context");
}

void BrowserContextShaders::EndChannel(
    const base::UnguessableToken& browser_context,
    bool channel_remains) {
  base::AutoLock lock(lock_);
  ReleaseLocked(browser_context, channel_remains, "channel");
}

void BrowserContextShaders::ReleaseLocked(
    const base::UnguessableToken& browser_context,
    bool channel_remains,
    const char* ended_by) {
  if (channel_remains || !ended_.contains(browser_context)) {
    return;
  }
  ended_.erase(browser_context);
  const auto entries = entries_.find(browser_context);
  const size_t bytes = entries == entries_.end() ? 0 : entries->second.bytes;
  if (entries != entries_.end()) {
    entries_.erase(entries);
  }
  // Lets a trace show that an ended BrowserContext's entries went, and at
  // which end.
  TRACE_EVENT_INSTANT("gpu", "BrowserContextShaders::Release", "bytes", bytes,
                      "ended_by", ended_by);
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
