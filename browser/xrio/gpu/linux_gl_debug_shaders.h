// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_LINUX_GL_DEBUG_SHADERS_H_
#define XRIO_GPU_LINUX_GL_DEBUG_SHADERS_H_

#include <map>
#include <optional>
#include <string>
#include <string_view>

#include "xrio/gpu/linux_gl.h"
#include "xrio/gpu/webgl_debug_shaders.h"

namespace xrio {

// The text WEBGL_debug_shaders gives for a WebGL context on Linux: ANGLE's
// translation of each shader, as it last compiled, for the OpenGL backend
// the display server chooses. A link adds nothing to it there. It is made
// when a page first reads it, so a context whose page never reads it pays
// nothing for it.
class LinuxGlDebugShaders : public WebGlDebugShaders {
 public:
  LinuxGlDebugShaders(const LinuxGl& linux_gl, int max_samples, bool webgl2);
  LinuxGlDebugShaders(const LinuxGlDebugShaders&) = delete;
  LinuxGlDebugShaders& operator=(const LinuxGlDebugShaders&) = delete;
  ~LinuxGlDebugShaders() override;

  void OnCompileShader(gl::GLApi& api,
                       GLuint shader,
                       const gfx::ExtensionSet& host_extensions,
                       const gfx::ExtensionSet& presented_extensions) override;
  void OnDeleteShader(GLuint shader) override;
  void OnLinkProgram(
      gl::GLApi& api,
      GLuint program,
      base::FunctionRef<bool(std::string_view)> seen_before) override;
  std::string TranslatedShaderSource(GLuint shader) const override;

 private:
  // A shader as it compiled; `translation` is made when first read.
  struct CompiledShader {
    GLenum type = GL_NONE;
    std::string source;
    gfx::ExtensionSet extensions;
    mutable std::optional<std::string> translation;
  };

  const LinuxGl linux_gl_;
  const int max_samples_;
  const bool webgl2_;
  // Each compiled shader, by host name.
  std::map<GLuint, CompiledShader> shaders_;
};

}  // namespace xrio

#endif  // XRIO_GPU_LINUX_GL_DEBUG_SHADERS_H_
