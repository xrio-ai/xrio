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
// (0x4688), in WebGL 1 and 2, for a program it loaded from its program cache,
// with the names ANGLE's translator gives from Chrome 159 on: "_u" before an
// attribute's, a uniform's, a varying's and a struct field's name, where
// earlier versions wrote "_".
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
static float2 _up = {0, 0};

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
(gl_Position = vec4_ctor(_up, 0.0, 1.0));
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

// An RTX 4070 Laptop GPU (0x2860), on which Chrome 156 gave the same text as
// on the Intel UHD Graphics above.
SessionGraphics Rtx4070LaptopGpu() {
  return {.vendor = SessionGraphics::Vendor::kNvidia,
          .device_id = 0x2860,
          .description = "NVIDIA GeForce RTX 4070 Laptop GPU",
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

// The extensions the acceptance tests' probe page enables before it compiles,
// as WebGL requests them from ANGLE.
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

// The translator probe: fragment shaders that reach both of ANGLE's Chrome 156
// changes to Direct3D 11 translation. In WebGL 1 and 2, an inactive struct
// uniform holding a sampler, which compiles on Direct3D 11 only once the
// translator removes inactive variables. In WebGL 2, an output narrower than
// vec4, which a hardened context widens to vec4, beside an inactive one.
constexpr char kTranslatorProbeWebGl1[] =
    "precision highp float;struct Inactive{vec4 value;sampler2D image;};"
    "uniform Inactive inactiveStruct;uniform vec4 used;"
    "void main(){gl_FragColor=used;}";
constexpr char kTranslatorProbeWebGl2[] =
    "#version 300 es\n"
    "precision highp float;struct Inactive{vec4 value;sampler2D image;};"
    "uniform Inactive inactiveStruct;uniform vec4 used;"
    "layout(location=0)out vec3 color;"
    "layout(location=1)out vec2 inactiveOutput;"
    "void main(){color=used.rgb;}";

// What Chrome 156 on Windows 11 gave for those shaders, in programs it loaded
// from its program cache, on an Intel UHD Graphics (0x4688) and an RTX 4070
// Laptop GPU alike, with Chrome 159's names, as above.
constexpr char kTranslatorProbeCachedWebGl1[] = R"hlsl(// INITIAL HLSL BEGIN

#pragma warning( disable: 3081 3556 3557 3571 )
struct ss3006_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(row_major)
struct rm_ss3006_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(column_major)
struct std_ss3006_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(row_major)
struct std_rm_ss3006_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(column_major)
struct std_fp_ss3006_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(row_major)
struct std_rm_fp_ss3006_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(column_major)
// Uniforms

uniform float4 _uused : register(c0);
#ifdef ANGLE_ENABLE_LOOP_FLATTEN
#define LOOP [loop]
#define FLATTEN [flatten]
#else
#define LOOP
#define FLATTEN
#endif
// Varyings

static float4 gl_Color[1] =
{
    float4(0, 0, 0, 0)
};

cbuffer DriverConstants : register(b1)
{
    uint dx_Misc : packoffset(c2.w);
};

#define GL_USES_FRAG_COLOR
;
@@ PIXEL OUTPUT @@

PS_OUTPUT main(@@ PIXEL MAIN PARAMETERS @@){
@@ MAIN PROLOGUE @@
(gl_Color[0] = _uused);
return generateOutput();
}

// INITIAL HLSL END



// FRAGMENT SHADER END
)hlsl";
constexpr char kTranslatorProbeCachedWebGl2[] = R"hlsl(// INITIAL HLSL BEGIN

#pragma warning( disable: 3081 3556 3557 3571 )
struct ss3010_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(row_major)
struct rm_ss3010_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(column_major)
struct std_ss3010_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(row_major)
struct std_rm_ss3010_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(column_major)
struct std_fp_ss3010_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(row_major)
struct std_rm_fp_ss3010_Inactive_0
{
    float4 _uvalue;
};
#pragma pack_matrix(column_major)
// Uniforms

uniform float4 _uused : register(c0);
#ifdef ANGLE_ENABLE_LOOP_FLATTEN
#define LOOP [loop]
#define FLATTEN [flatten]
#else
#define LOOP
#define FLATTEN
#endif
// Varyings

static float4 out_color = {0, 0, 0, 0};

cbuffer DriverConstants : register(b1)
{
    uint dx_Misc : packoffset(c2.w);
};

;
static float3 sbc0 = {0, 0, 0};
@@ PIXEL OUTPUT @@

PS_OUTPUT main(@@ PIXEL MAIN PARAMETERS @@){
@@ MAIN PROLOGUE @@
(sbc0 = _uused.xyz);
{
(out_color.xyz = sbc0);
(out_color.w = 0.0);
}
return generateOutput();
}

// INITIAL HLSL END



// FRAGMENT SHADER END
)hlsl";

TEST(Direct3D11HlslTest,
     GivesWhatChromeOnWindowsGivesForTheTranslatorProbe) {
  for (const SessionGraphics& graphics :
       {IntelUhdGraphics(), Rtx4070LaptopGpu()}) {
    for (const auto& extensions : {gfx::ExtensionSet(), ProbeExtensions()}) {
      EXPECT_EQ(Translate(graphics, GL_FRAGMENT_SHADER, false,
                          kTranslatorProbeWebGl1, extensions),
                kTranslatorProbeCachedWebGl1)
          << graphics.description << " with " << extensions.size()
          << " extensions";
      EXPECT_EQ(Translate(graphics, GL_FRAGMENT_SHADER, true,
                          kTranslatorProbeWebGl2, extensions),
                kTranslatorProbeCachedWebGl2)
          << graphics.description << " with " << extensions.size()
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
  EXPECT_NE(Translate(IntelUhdGraphics(), GL_VERTEX_SHADER, false,
                      kUniformShader, {}),
            Translate(Rtx4070LaptopGpu(), GL_VERTEX_SHADER, false,
                      kUniformShader, {}));
}

TEST(Direct3D11HlslTest, GivesNothingForAShaderThatDoesNotCompile) {
  EXPECT_EQ(Translate(IntelUhdGraphics(), GL_VERTEX_SHADER, false,
                      "void main(){undefined();}", {}),
            "");
}

}  // namespace
}  // namespace xrio
