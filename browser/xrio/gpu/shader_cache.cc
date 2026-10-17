// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/shader_cache.h"

#include <utility>

#include "base/base64.h"
#include "base/functional/bind.h"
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

std::vector<uint8_t> ShaderCacheKey(
    bool webgl,
    const base::UnguessableToken& browser_context,
    base::span<const uint8_t> key) {
  std::vector<uint8_t> result;
  if (webgl) {
    // ANGLE's fixed-length raw keys cannot equal a key with sixteen extra
    // bytes.
    const base::span<const uint8_t, 16> token = browser_context.AsBytes();
    result.assign(token.begin(), token.end());
  }
  result.insert(result.end(), key.begin(), key.end());
  return result;
}

base::RepeatingCallback<void(const std::string&, const std::string&)>
ShaderDiskCacheCallback(
    bool webgl,
    base::span<const uint8_t> key,
    base::RepeatingCallback<void(const std::string&, const std::string&)>
        callback) {
  if (!webgl) {
    return callback;
  }
  return base::BindRepeating(
      [](base::RepeatingCallback<void(const std::string&, const std::string&)>
             callback,
         const std::string& original_key, const std::string&,
         const std::string& value) { callback.Run(original_key, value); },
      std::move(callback), base::Base64Encode(key));
}

}  // namespace xrio
