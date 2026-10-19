// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_WEBGL_DEBUG_SHADERS_H_
#define XRIO_GPU_WEBGL_DEBUG_SHADERS_H_

#include <string>
#include <string_view>

#include "base/functional/function_ref.h"
#include "ui/gfx/extension_set.h"
#include "ui/gl/gl_bindings.h"

namespace xrio {

// The text WEBGL_debug_shaders gives for a Session's WebGL context: the
// translation ANGLE makes on the Persona's graphics backend, which a context
// keeps from each compile and link. Methods that read the host's state take
// the decoder's GL API, which this does not keep.
class WebGlDebugShaders {
 public:
  virtual ~WebGlDebugShaders() = default;

  // Keeps what a shader is translated from as it compiles, until it is
  // deleted: its source, and those of the extensions the translator reads
  // that the host or the presentation enabled.
  virtual void OnCompileShader(
      gl::GLApi& api,
      GLuint shader,
      const gfx::ExtensionSet& host_extensions,
      const gfx::ExtensionSet& presented_extensions) = 0;
  virtual void OnDeleteShader(GLuint shader) = 0;

  // Keeps a link from source of a program the host linked. `seen_before`
  // records the program and returns whether it was linked before, so that
  // Chrome would load it from its program cache.
  virtual void OnLinkProgram(
      gl::GLApi& api,
      GLuint program,
      base::FunctionRef<bool(std::string_view)> seen_before) = 0;

  // The text for a shader; empty for one never compiled, or one that does
  // not compile on the Persona's backend.
  virtual std::string TranslatedShaderSource(GLuint shader) const = 0;
};

}  // namespace xrio

#endif  // XRIO_GPU_WEBGL_DEBUG_SHADERS_H_
