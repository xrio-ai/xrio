// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_WEBGL_TRANSLATOR_H_
#define XRIO_GPU_WEBGL_TRANSLATOR_H_

#include <string>
#include <string_view>

#include "base/functional/function_ref.h"
#include "third_party/angle/include/GLSLANG/ShaderLang.h"
#include "ui/gfx/extension_set.h"
#include "ui/gl/gl_bindings.h"
#include "xrio/gpu/gl_parameters.h"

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

// What libANGLE's Compiler gives the translator for a WebGL context: its
// backend's parameters, its samples and the extensions it enabled.
ShBuiltInResources TranslatorResources(const GlParameters& parameters,
                                       int max_samples,
                                       bool webgl2,
                                       const gfx::ExtensionSet& extensions);

// Of the extensions the host or the presentation enabled, those the
// translator reads, by names that outlive the shader.
gfx::ExtensionSet TranslatorExtensions(const gfx::ExtensionSet& host,
                                       const gfx::ExtensionSet& presented);

// libANGLE's options for every WebGL shader, which is hardened. Each backend
// adds its own.
ShCompileOptions WebGlCompileOptions();

// Compiles a WebGL shader, with this process's own copy of ANGLE's
// translator, apart from the host's ANGLE, to `output`, and gives
// `compiled` the compiler if the shader compiles; a shader type WebGL lacks
// does not.
void CompileWebGlShader(GLenum shader_type,
                        bool webgl2,
                        ShShaderOutput output,
                        const ShBuiltInResources& resources,
                        std::string_view source,
                        const ShCompileOptions& options,
                        base::FunctionRef<void(ShHandle)> compiled);

// A shader's type and source, as the host keeps them.
struct ShaderText {
  GLenum type = 0;
  std::string source;
};
ShaderText ReadShader(gl::GLApi& api, GLuint shader);

}  // namespace xrio

#endif  // XRIO_GPU_WEBGL_TRANSLATOR_H_
