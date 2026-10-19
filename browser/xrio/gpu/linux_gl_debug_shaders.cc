// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/linux_gl_debug_shaders.h"

#include <utility>

#include "xrio/gpu/webgl_translator.h"

namespace xrio {

LinuxGlDebugShaders::LinuxGlDebugShaders(const LinuxGl& linux_gl,
                                         int max_samples,
                                         bool webgl2)
    : linux_gl_(linux_gl), max_samples_(max_samples), webgl2_(webgl2) {}

LinuxGlDebugShaders::~LinuxGlDebugShaders() = default;

void LinuxGlDebugShaders::OnCompileShader(
    gl::GLApi& api,
    GLuint shader,
    const gfx::ExtensionSet& host_extensions,
    const gfx::ExtensionSet& presented_extensions) {
  ShaderText text = ReadShader(api, shader);
  shaders_[shader] = CompiledShader{
      .type = text.type,
      .source = std::move(text.source),
      .extensions = TranslatorExtensions(host_extensions, presented_extensions),
  };
}

void LinuxGlDebugShaders::OnDeleteShader(GLuint shader) {
  shaders_.erase(shader);
}

void LinuxGlDebugShaders::OnLinkProgram(
    gl::GLApi& api,
    GLuint program,
    base::FunctionRef<bool(std::string_view)> seen_before) {
  // ANGLE's OpenGL backend keeps a shader's translation as it is through a
  // link, from source or from the program cache.
}

std::string LinuxGlDebugShaders::TranslatedShaderSource(GLuint shader) const {
  const auto found = shaders_.find(shader);
  if (found == shaders_.end()) {
    return std::string();
  }
  const CompiledShader& compiled = found->second;
  if (!compiled.translation) {
    compiled.translation =
        linux_gl_.Translate(max_samples_, compiled.type, webgl2_,
                            compiled.source, compiled.extensions);
  }
  return *compiled.translation;
}

}  // namespace xrio
