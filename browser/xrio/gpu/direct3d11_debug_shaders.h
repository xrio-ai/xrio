// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_DIRECT3D11_DEBUG_SHADERS_H_
#define XRIO_GPU_DIRECT3D11_DEBUG_SHADERS_H_

#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/functional/function_ref.h"
#include "base/memory/ref_counted.h"
#include "base/memory/scoped_refptr.h"
#include "ui/gfx/extension_set.h"
#include "ui/gl/gl_bindings.h"
#include "xrio/common/session_graphics.h"
#include "xrio/gpu/direct3d11_hlsl.h"
#include "xrio/gpu/direct3d11_link.h"
#include "xrio/gpu/direct3d11_parameters.h"

namespace xrio {

// The text WEBGL_debug_shaders gives for a WebGL context on Windows: ANGLE's
// Direct3D 11 translation of each shader as it last compiled, then the
// HLSL of the Direct3D link step for each link of a program from source
// since. Both are made when a page first reads them, so a context whose page
// never reads them pays nothing for them. Methods that read the host's state
// take the decoder's GL API, which this does not keep.
class Direct3D11DebugShaders {
 public:
  Direct3D11DebugShaders(const Direct3D11Parameters& parameters,
                         const SessionGraphics& graphics,
                         bool webgl2);
  Direct3D11DebugShaders(const Direct3D11DebugShaders&) = delete;
  Direct3D11DebugShaders& operator=(const Direct3D11DebugShaders&) = delete;
  ~Direct3D11DebugShaders();

  // Keeps what a shader is translated from as it compiles, until it is
  // deleted: its source, and those of the extensions the translator reads
  // that the host or the presentation enabled.
  void OnCompileShader(gl::GLApi& api,
                       GLuint shader,
                       const gfx::ExtensionSet& host_extensions,
                       const gfx::ExtensionSet& presented_extensions);
  void OnDeleteShader(GLuint shader);

  // Keeps a link from source of a program the host linked. `seen_before`
  // records the program and returns whether it was linked before, so that
  // Chrome would load it from its program cache, which adds nothing.
  void OnLinkProgram(gl::GLApi& api,
                     GLuint program,
                     base::FunctionRef<bool(std::string_view)> seen_before);

  // The text for a shader; empty for one never compiled, or one that does
  // not compile on Direct3D 11.
  std::string TranslatedShaderSource(GLuint shader) const;

 private:
  // A shader as it compiled. Links refer to it after it compiles again.
  struct ShaderSnapshot : base::RefCounted<ShaderSnapshot> {
    ShaderSnapshot(GLenum type,
                   std::string source,
                   gfx::ExtensionSet extensions);

    const GLenum type;
    const std::string source;
    const gfx::ExtensionSet extensions;
    // Made when first read; `translation` is empty where the shader does not
    // compile on Direct3D 11.
    mutable bool translated = false;
    mutable std::optional<Direct3D11Shader> translation;

   private:
    friend class base::RefCounted<ShaderSnapshot>;
    ~ShaderSnapshot();
  };

  // A link of a program from source, whose HLSL is made when first read.
  struct LinkFromSource : base::RefCounted<LinkFromSource> {
    LinkFromSource(scoped_refptr<const ShaderSnapshot> vertex,
                   scoped_refptr<const ShaderSnapshot> fragment,
                   std::vector<std::string> feedback);

    const scoped_refptr<const ShaderSnapshot> vertex;
    const scoped_refptr<const ShaderSnapshot> fragment;
    // The varyings the program captures, as the page named them.
    const std::vector<std::string> feedback;
    mutable std::optional<Direct3D11LinkText> text;

   private:
    friend class base::RefCounted<LinkFromSource>;
    ~LinkFromSource();
  };

  struct CompiledShader {
    CompiledShader();
    CompiledShader(CompiledShader&&);
    CompiledShader& operator=(CompiledShader&&);
    ~CompiledShader();

    scoped_refptr<const ShaderSnapshot> snapshot;
    // Each link from source since the shader compiled, in order.
    std::vector<scoped_refptr<const LinkFromSource>> links;
  };

  const std::optional<Direct3D11Shader>& Translate(
      const ShaderSnapshot& shader) const;
  // What decides whether Chrome finds a linked program in its cache: the
  // shaders as they compiled and the program's own state.
  std::string ProgramKey(gl::GLApi& api,
                         GLuint program,
                         const ShaderSnapshot& vertex,
                         const ShaderSnapshot& fragment,
                         const std::vector<std::string>& feedback) const;

  const Direct3D11Parameters parameters_;
  const SessionGraphics graphics_;
  const bool webgl2_;
  // Each compiled shader, by host name.
  std::map<GLuint, CompiledShader> shaders_;
};

}  // namespace xrio

#endif  // XRIO_GPU_DIRECT3D11_DEBUG_SHADERS_H_
