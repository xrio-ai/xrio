// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_DIRECT3D11_HLSL_H_
#define XRIO_GPU_DIRECT3D11_HLSL_H_

#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "third_party/angle/include/GLSLANG/ShaderLang.h"
#include "ui/gfx/extension_set.h"
#include "ui/gl/gl_bindings.h"
#include "xrio/common/session_graphics.h"
#include "xrio/gpu/direct3d11_link.h"
#include "xrio/gpu/direct3d11_parameters.h"

namespace xrio {

// An extension a shader can enable, and the member of the translator's
// resources that says the shader's context enabled it. WebGL 2 builds some
// of WebGL 1's in, which ANGLE never enables in a WebGL 2 context and its
// translator refuses to be given there.
struct ShaderExtension {
  std::string_view name;
  int ShBuiltInResources::* resource;
  bool webgl1_only = false;
};
// The extensions ANGLE's translator reads from a context, of which a shader
// keeps those enabled when it compiles.
inline constexpr ShaderExtension kShaderExtensions[] = {
    {"GL_ANGLE_base_vertex_base_instance_shader_builtin",
     &ShBuiltInResources::ANGLE_base_vertex_base_instance_shader_builtin},
    {"GL_ANGLE_clip_cull_distance",
     &ShBuiltInResources::ANGLE_clip_cull_distance},
    {"GL_ANGLE_multi_draw", &ShBuiltInResources::ANGLE_multi_draw},
    {"GL_EXT_blend_func_extended",
     &ShBuiltInResources::EXT_blend_func_extended},
    {"GL_EXT_clip_cull_distance", &ShBuiltInResources::EXT_clip_cull_distance},
    {"GL_EXT_conservative_depth", &ShBuiltInResources::EXT_conservative_depth},
    {"GL_EXT_draw_buffers", &ShBuiltInResources::EXT_draw_buffers, true},
    {"GL_EXT_frag_depth", &ShBuiltInResources::EXT_frag_depth, true},
    {"GL_EXT_shader_texture_lod", &ShBuiltInResources::EXT_shader_texture_lod,
     true},
    {"GL_NV_shader_noperspective_interpolation",
     &ShBuiltInResources::NV_shader_noperspective_interpolation},
    {"GL_OES_sample_variables", &ShBuiltInResources::OES_sample_variables},
    {"GL_OES_shader_multisample_interpolation",
     &ShBuiltInResources::OES_shader_multisample_interpolation},
    {"GL_OES_standard_derivatives",
     &ShBuiltInResources::OES_standard_derivatives},
    {"GL_OVR_multiview", &ShBuiltInResources::OVR_multiview},
    {"GL_OVR_multiview2", &ShBuiltInResources::OVR_multiview2},
};

// ANGLE's translation of a shader to HLSL for Direct3D 11, with the Direct3D
// 11 parameters, the vendor's workarounds and the extensions enabled when
// the shader compiled. Nothing where the shader does not compile there.
std::optional<Direct3D11Shader> CompileForDirect3D11(
    const Direct3D11Parameters& parameters,
    const SessionGraphics& graphics,
    GLenum shader_type,
    bool webgl2,
    std::string_view source,
    const gfx::ExtensionSet& enabled_extensions);

// The debug text ANGLE's Direct3D backend keeps beside a compiled shader,
// which each link from source adds the link step's HLSL to.
std::string InitialDebugText(const Direct3D11Shader& shader);

// What WEBGL_debug_shaders gives for a shader with that debug text: empty for
// a shader that did not compile.
std::string DebugShaderText(GLenum shader_type, std::string_view debug_text);

}  // namespace xrio

#endif  // XRIO_GPU_DIRECT3D11_HLSL_H_
