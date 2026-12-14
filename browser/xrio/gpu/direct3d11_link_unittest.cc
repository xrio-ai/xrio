// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests, which links ANGLE's translator through
// //xrio/gpu:session_webgl.
#include "xrio/gpu/direct3d11_link.h"

#include <string>

#include "testing/gtest/include/gtest/gtest.h"
#include "xrio/common/session_graphics.h"
#include "xrio/gpu/direct3d11_hlsl.h"
#include "xrio/gpu/direct3d11_parameters.h"

namespace xrio {
namespace {

// The shaders of the Persona acceptance tests' probe page.
constexpr char kProbeVertexShader[] =
    "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";
constexpr char kProbeFragmentShader[] =
    "precision highp float;void main(){gl_FragColor=vec4(gl_FragCoord.x/32.,"
    "gl_FragCoord.y/32.,0.375,1.);}";

// What Chrome 154 on Windows 11 gave for the probe's vertex shader on an
// Intel UHD Graphics (0x4688), in WebGL 1 and 2, once it compiled and linked
// the program, with the names ANGLE's translator and link step give from
// Chrome 159 on: "_u" before an attribute's, a uniform's, a varying's and a
// struct field's name, where earlier versions wrote "_".
constexpr char kWindowsCompiledTranslation[] = R"hlsl(// INITIAL HLSL BEGIN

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


// COMPILER INPUT HLSL BEGIN

struct VS_OUTPUT
{
    float4 dx_Position : SV_Position;
    float4 gl_Position : TEXCOORD0;
    float4 gl_FragCoord : TEXCOORD1;
};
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

struct VS_INPUT
{
    float2 _up : TEXCOORD0;
};

void initAttributes(VS_INPUT input)
{
    _up = input._up;
}


VS_OUTPUT generateOutput(VS_INPUT input)
{
    VS_OUTPUT output;
    output.gl_Position = gl_Position;
    output.dx_Position.x = gl_Position.x;
    output.dx_Position.y = clipControlOrigin * gl_Position.y;
    if (clipControlZeroToOne)
    {
        output.dx_Position.z = gl_Position.z;
    } else {
        output.dx_Position.z = (gl_Position.z + gl_Position.w) * 0.5;
    }
    output.dx_Position.w = gl_Position.w;
    output.gl_FragCoord = gl_Position;

    return output;
}

VS_OUTPUT main(VS_INPUT input){
    initAttributes(input);

(gl_Position = float4(0.0, 0.0, 0.0, 0.0));
(gl_Position = vec4_ctor(_up, 0.0, 1.0));
return generateOutput(input);
}

// COMPILER INPUT HLSL END

// VERTEX SHADER END
)hlsl";

SessionGraphics IntelUhdGraphics() {
  return {.vendor = SessionGraphics::Vendor::kIntel,
          .device_id = 0x4688,
          .description = "Intel(R) UHD Graphics",
          .max_samples = 8};
}

struct Linked {
  std::string vertex;
  std::string fragment;
};

// The text WEBGL_debug_shaders gives for each shader of a program linked
// from source.
Linked Link(std::string_view vertex_source,
            std::string_view fragment_source,
            bool webgl2,
            const std::vector<std::string>& feedback = {}) {
  const SessionGraphics graphics = IntelUhdGraphics();
  const Direct3D11Parameters parameters(graphics);
  const auto vertex =
      CompileForDirect3D11(parameters, graphics, GL_VERTEX_SHADER, webgl2,
                           vertex_source, gfx::ExtensionSet());
  const auto fragment =
      CompileForDirect3D11(parameters, graphics, GL_FRAGMENT_SHADER, webgl2,
                           fragment_source, gfx::ExtensionSet());
  EXPECT_TRUE(vertex && fragment);
  if (!vertex || !fragment) {
    return {};
  }
  const Direct3D11LinkText text = LinkForDirect3D11(
      parameters.LinkLimits(), *vertex, *fragment, feedback, webgl2);
  return {DebugShaderText(GL_VERTEX_SHADER,
                          InitialDebugText(*vertex) + text.vertex),
          DebugShaderText(GL_FRAGMENT_SHADER,
                          InitialDebugText(*fragment) + text.fragment)};
}

TEST(Direct3D11LinkTest, GivesWhatChromeOnWindowsGivesForAProgramItLinks) {
  for (const bool webgl2 : {false, true}) {
    EXPECT_EQ(Link(kProbeVertexShader, kProbeFragmentShader, webgl2).vertex,
              kWindowsCompiledTranslation)
        << "WebGL " << (webgl2 ? 2 : 1);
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
constexpr char kTranslatorProbeVertexWebGl2[] =
    "#version 300 es\nin vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";

// What Chrome 156 on Windows 11 gave for those fragment shaders on an
// Intel UHD Graphics (0x4688), once it compiled and linked them, with Chrome
// 159's names, as above. The WebGL 2
// link still declares the narrower output's render target as ANGLE collected
// it, before the translator widened it.
constexpr char kTranslatorProbeLinkedWebGl1[] = R"hlsl(// INITIAL HLSL BEGIN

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


// COMPILER INPUT HLSL BEGIN

struct PS_INPUT
{
    float4 dx_Position : SV_Position;
    float4 gl_Position : TEXCOORD0;
};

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
struct PS_OUTPUT
{
    float4 gl_Color0 : SV_TARGET0;
};

PS_OUTPUT generateOutput()
{
    PS_OUTPUT output;
    output.gl_Color0 = gl_Color[0];
    return output;
}


PS_OUTPUT main(PS_INPUT input){

(gl_Color[0] = _uused);
return generateOutput();
}

// COMPILER INPUT HLSL END

// FRAGMENT SHADER END
)hlsl";
constexpr char kTranslatorProbeLinkedWebGl2[] = R"hlsl(// INITIAL HLSL BEGIN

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


// COMPILER INPUT HLSL BEGIN

struct PS_INPUT
{
    float4 dx_Position : SV_Position;
    float4 gl_Position : TEXCOORD0;
};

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
struct PS_OUTPUT
{
    float3 out_color : SV_TARGET0;
};

PS_OUTPUT generateOutput()
{
    PS_OUTPUT output;
    output.out_color = out_color;
    return output;
}


PS_OUTPUT main(PS_INPUT input){

(sbc0 = _uused.xyz);
{
(out_color.xyz = sbc0);
(out_color.w = 0.0);
}
return generateOutput();
}

// COMPILER INPUT HLSL END

// FRAGMENT SHADER END
)hlsl";

TEST(Direct3D11LinkTest, GivesWhatChromeOnWindowsGivesForTheTranslatorProbe) {
  EXPECT_EQ(Link(kProbeVertexShader, kTranslatorProbeWebGl1, false).fragment,
            kTranslatorProbeLinkedWebGl1);
  EXPECT_EQ(
      Link(kTranslatorProbeVertexWebGl2, kTranslatorProbeWebGl2, true).fragment,
      kTranslatorProbeLinkedWebGl2);
}

TEST(Direct3D11LinkTest, PassesVaryingsThroughPackedRegisters) {
  const Linked linked = Link(
      "attribute vec4 a;varying vec2 uv;varying float fog;"
      "void main(){uv=a.xy;fog=a.z;gl_Position=a;}",
      "precision mediump float;varying vec2 uv;varying float fog;"
      "void main(){gl_FragColor=vec4(uv,fog,1.);}",
      false);
  // The vec2 takes the first register, the float the next by the rules of
  // GLSL ES 1.00 appendix A.
  EXPECT_NE(linked.vertex.find("    float2 v0 : TEXCOORD0;\n"
                               "    float v1 : TEXCOORD1;\n"),
            std::string::npos);
  EXPECT_NE(linked.vertex.find("    output.v0 = _uuv;\n"
                               "    output.v1 = _ufog;\n"),
            std::string::npos);
  EXPECT_NE(linked.fragment.find("    _uuv = input.v0.xy;\n"
                                 "    _ufog = input.v1.x;\n"),
            std::string::npos);
  EXPECT_NE(linked.fragment.find("    float4 gl_Color0 : SV_TARGET0;\n"),
            std::string::npos);
}

// ANGLE keeps a struct's fields in consecutive rows, so each field takes a
// whole row: two float fields need two rows where loose floats share one.
TEST(Direct3D11LinkTest, GivesEachFieldOfAStructVaryingAWholeRow) {
  const SessionGraphics graphics = IntelUhdGraphics();
  const Direct3D11Parameters parameters(graphics);
  const auto vertex = CompileForDirect3D11(
      parameters, graphics, GL_VERTEX_SHADER, true,
      "#version 300 es\nstruct S{float a;float b;};out S s;"
      "void main(){s.a=1.;s.b=2.;gl_Position=vec4(0.);}",
      gfx::ExtensionSet());
  const auto fragment = CompileForDirect3D11(
      parameters, graphics, GL_FRAGMENT_SHADER, true,
      "#version 300 es\nprecision mediump float;struct S{float a;float b;};"
      "in S s;out vec4 color;void main(){color=vec4(s.a,s.b,0.,1.);}",
      gfx::ExtensionSet());
  ASSERT_TRUE(vertex && fragment);
  Direct3D11LinkLimits limits = parameters.LinkLimits();
  limits.max_varying_vectors = 2;
  EXPECT_FALSE(
      LinkForDirect3D11(limits, *vertex, *fragment, {}, true).vertex.empty());
  limits.max_varying_vectors = 1;
  EXPECT_TRUE(
      LinkForDirect3D11(limits, *vertex, *fragment, {}, true).vertex.empty());
}

TEST(Direct3D11LinkTest, NamesWebGl2OutputsByLocation) {
  const Linked linked =
      Link("#version 300 es\nin vec4 a;void main(){gl_Position=a;}",
           "#version 300 es\nprecision mediump float;out vec4 color;"
           "void main(){color=vec4(1.);}",
           true);
  EXPECT_NE(linked.fragment.find("    float4 out_color : SV_TARGET0;\n"),
            std::string::npos);
  EXPECT_NE(linked.fragment.find("    output.out_color = out_color;\n"),
            std::string::npos);
}

// ANGLE draws points with a geometry shader, whose text follows the vertex
// shader's.
TEST(Direct3D11LinkTest, AddsTheGeometryShaderForPointSizes) {
  const Linked linked = Link(
      "attribute vec4 a;void main(){gl_PointSize=4.;gl_Position=a;}",
      "precision mediump float;void main(){gl_FragColor=vec4(1.);}", false);
  EXPECT_NE(linked.vertex.find("#define ANGLE_POINT_SPRITE_SHADER"),
            std::string::npos);
  EXPECT_NE(linked.vertex.find("static float maxPointSize = 1024.0f;"),
            std::string::npos);
  EXPECT_EQ(Link(kProbeVertexShader, kProbeFragmentShader, false)
                .vertex.find("ANGLE_POINT_SPRITE_SHADER"),
            std::string::npos);
}

}  // namespace
}  // namespace xrio
