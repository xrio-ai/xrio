// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/direct3d11_hlsl.h"

#include <algorithm>
#include <iterator>

#include "base/strings/strcat.h"

namespace xrio {

// Declared in direct3d11_link.h, and defined here because the port's own file
// holds only ported code.
Direct3D11Shader::Direct3D11Shader() = default;
Direct3D11Shader::Direct3D11Shader(const Direct3D11Shader&) = default;
Direct3D11Shader& Direct3D11Shader::operator=(const Direct3D11Shader&) =
    default;
Direct3D11Shader::~Direct3D11Shader() = default;

namespace {

// libANGLE's options for a WebGL shader, with those its Direct3D 11 backend
// adds for every current driver of the vendor.
ShCompileOptions Direct3D11Options(const SessionGraphics& graphics,
                                   GLenum shader_type) {
  ShCompileOptions options = WebGlCompileOptions();
  options.removeInactiveVariables = true;
  options.clampIndirectArrayBounds = true;
  options.expandSelectHLSLIntegerPowExpressions = true;
  options.allowTranslateUniformBlockToStructuredBuffer = true;
  options.initializeBuiltinsForInstancedMultiview = true;
  switch (graphics.vendor) {
    case SessionGraphics::Vendor::kNvidia:
      options.HLSLGetDimensionsIgnoresBaseLevel = true;
      options.skipD3DConstantRegisterZero = shader_type == GL_VERTEX_SHADER;
      break;
    case SessionGraphics::Vendor::kIntel:
      options.rewriteTexelFetchOffsetToTexelFetch = true;
      break;
    case SessionGraphics::Vendor::kAmd:
    case SessionGraphics::Vendor::kQualcomm:
      break;
  }
  return options;
}

std::vector<sh::ShaderVariable> Active(
    const std::vector<sh::ShaderVariable>* variables) {
  std::vector<sh::ShaderVariable> active;
  if (variables) {
    std::ranges::copy_if(*variables, std::back_inserter(active),
                         &sh::ShaderVariable::active);
  }
  return active;
}

std::vector<sh::ShaderVariable> All(
    const std::vector<sh::ShaderVariable>* variables) {
  return variables ? *variables : std::vector<sh::ShaderVariable>();
}

}  // namespace

std::optional<Direct3D11Shader> CompileForDirect3D11(
    const Direct3D11Parameters& parameters,
    const SessionGraphics& graphics,
    GLenum shader_type,
    bool webgl2,
    std::string_view source,
    const gfx::ExtensionSet& enabled_extensions) {
  std::optional<Direct3D11Shader> shader;
  CompileWebGlShader(
      shader_type, webgl2, SH_HLSL_4_1_OUTPUT,
      TranslatorResources(parameters, graphics.max_samples, webgl2,
                          enabled_extensions),
      source, Direct3D11Options(graphics, shader_type),
      [&](ShHandle compiler) {
        shader.emplace();
        shader->type = shader_type;
        shader->version = sh::GetShaderVersion(compiler);
        shader->hlsl = sh::GetObjectCode(compiler);
        shader->attributes = Active(sh::GetAttributes(compiler));
        shader->input_varyings = All(sh::GetInputVaryings(compiler));
        shader->output_varyings = All(sh::GetOutputVaryings(compiler));
        shader->output_variables = Active(sh::GetOutputVariables(compiler));
        shader->clip_distance_size = sh::GetClipDistanceArraySize(compiler);
        shader->cull_distance_size = sh::GetCullDistanceArraySize(compiler);
      });
  return shader;
}

std::string InitialDebugText(const Direct3D11Shader& shader) {
  return base::StrCat({"// INITIAL HLSL BEGIN\n\n", shader.hlsl,
                       "\n// INITIAL HLSL END\n\n\n"});
}

std::string DebugShaderText(GLenum shader_type, std::string_view debug_text) {
  if (debug_text.empty()) {
    return std::string();
  }
  return base::StrCat({debug_text, "\n// ",
                       shader_type == GL_VERTEX_SHADER ? "VERTEX" : "FRAGMENT",
                       " SHADER END\n"});
}

}  // namespace xrio
