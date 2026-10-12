// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests, which links ANGLE's translator through
// //xrio/gpu:session_webgl.
#include "xrio/gpu/direct3d11_hlsl.h"

#include <string>

#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

// The vertex shader of the Persona acceptance tests' probe page.
constexpr char kProbeVertexShader[] =
    "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";

// What Chrome 154 on Windows 11 gave for that shader on an Intel UHD Graphics
// (0x4688), in WebGL 1 and 2, for a program it loaded from its program cache.
constexpr char kWindowsCachedTranslation[] = R"hlsl(// INITIAL HLSL BEGIN

#pragma warning( disable: 3081 3556 3557 3571 )
float4 vec4_ctor(float2 x0, float x1, float x2)
{
    return float4(x0, x1, x2);
}
#ifdef ANGLE_ENABLE_LOOP_FLATTEN
#define LOOP [loop]
#define FLATTEN [flatten]
#else
#define LOOP
#define FLATTEN
#endif
// Attributes
static float2 _p = {0, 0};

static float4 gl_Position = float4(0, 0, 0, 0);

// Varyings

cbuffer DriverConstants : register(b1)
{
    float2 dx_ViewScale  : packoffset(c1);
    float clipControlOrigin : packoffset(c1.z);
    float clipControlZeroToOne : packoffset(c1.w);
};

@@ VERTEX ATTRIBUTES @@

@@ VERTEX OUTPUT @@

VS_OUTPUT main(VS_INPUT input){
@@ MAIN PROLOGUE @@
(gl_Position = float4(0.0, 0.0, 0.0, 0.0));
(gl_Position = vec4_ctor(_p, 0.0, 1.0));
return generateOutput(input);
}

// INITIAL HLSL END



// VERTEX SHADER END
)hlsl";

SessionGraphics IntelUhdGraphics() {
  return {.vendor = SessionGraphics::Vendor::kIntel,
          .device_id = 0x4688,
          .description = "Intel(R) UHD Graphics",
          .max_samples = 8};
}

std::string Translate(const SessionGraphics& graphics,
                      GLenum shader_type,
                      bool webgl2,
                      std::string_view source,
                      const gfx::ExtensionSet& extensions) {
  const auto shader =
      CompileForDirect3D11(Direct3D11Parameters(graphics), graphics,
                           shader_type, webgl2, source, extensions);
  return shader ? DebugShaderText(shader_type, InitialDebugText(*shader))
                : std::string();
}

// The extensions the probe enables before it compiles, as WebGL requests
// them from ANGLE.
gfx::ExtensionSet ProbeExtensions() {
  return gfx::MakeExtensionSet(
      "GL_ANGLE_instanced_arrays GL_EXT_blend_minmax GL_EXT_clip_control "
      "GL_EXT_color_buffer_half_float GL_EXT_depth_clamp "
      "GL_EXT_disjoint_timer_query GL_EXT_float_blend GL_EXT_frag_depth "
      "GL_EXT_polygon_offset_clamp GL_EXT_shader_texture_lod "
      "GL_EXT_texture_compression_bptc GL_EXT_texture_compression_rgtc "
      "GL_EXT_texture_filter_anisotropic GL_EXT_texture_mirror_clamp_to_edge "
      "GL_EXT_sRGB GL_KHR_parallel_shader_compile GL_OES_element_index_uint "
      "GL_OES_fbo_render_mipmap GL_OES_standard_derivatives "
      "GL_OES_texture_float "
      "GL_OES_texture_float_linear GL_OES_texture_half_float "
      "GL_OES_texture_half_float_linear GL_OES_vertex_array_object "
      "GL_EXT_blend_func_extended GL_CHROMIUM_color_buffer_float_rgba "
      "GL_EXT_texture_compression_dxt1 GL_ANGLE_texture_compression_dxt3 "
      "GL_ANGLE_texture_compression_dxt5 GL_EXT_texture_compression_s3tc_srgb "
      "GL_ANGLE_depth_texture GL_EXT_draw_buffers GL_ANGLE_multi_draw "
      "GL_ANGLE_polygon_mode GL_OVR_multiview2 GL_ANGLE_clip_cull_distance");
}

TEST(Direct3D11HlslTest, TranslatesAsChromeOnWindowsDoesForACachedProgram) {
  for (const bool webgl2 : {false, true}) {
    for (const auto& extensions : {gfx::ExtensionSet(), ProbeExtensions()}) {
      EXPECT_EQ(Translate(IntelUhdGraphics(), GL_VERTEX_SHADER, webgl2,
                          kProbeVertexShader, extensions),
                kWindowsCachedTranslation)
          << "WebGL " << (webgl2 ? 2 : 1) << " with " << extensions.size()
          << " extensions";
    }
  }
}

TEST(Direct3D11HlslTest, MarksFragmentShadersAsSuch) {
  const std::string translated = Translate(
      IntelUhdGraphics(), GL_FRAGMENT_SHADER, false,
      "precision highp float;void main(){gl_FragColor=vec4(1.);}", {});
  EXPECT_TRUE(translated.starts_with("// INITIAL HLSL BEGIN\n\n"));
  EXPECT_TRUE(translated.ends_with("\n// FRAGMENT SHADER END\n"));
}

// NVIDIA's driver workaround keeps vertex uniforms out of register zero.
TEST(Direct3D11HlslTest, AppliesTheVendorsWorkarounds) {
  constexpr char kUniformShader[] =
      "uniform vec4 u;void main(){gl_Position=u;}";
  SessionGraphics nvidia = IntelUhdGraphics();
  nvidia.vendor = SessionGraphics::Vendor::kNvidia;
  nvidia.device_id = 0x2860;
  EXPECT_NE(Translate(IntelUhdGraphics(), GL_VERTEX_SHADER, false,
                      kUniformShader, {}),
            Translate(nvidia, GL_VERTEX_SHADER, false, kUniformShader, {}));
}

TEST(Direct3D11HlslTest, GivesNothingForAShaderThatDoesNotCompile) {
  EXPECT_EQ(Translate(IntelUhdGraphics(), GL_VERTEX_SHADER, false,
                      "void main(){undefined();}", {}),
            "");
}

}  // namespace
}  // namespace xrio
