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

// What libANGLE's Compiler gives the translator for a WebGL context on
// Direct3D 11: the context's parameters and enabled extensions.
ShBuiltInResources Direct3D11Resources(const Direct3D11Parameters& parameters,
                                       const SessionGraphics& graphics,
                                       bool webgl2,
                                       const gfx::ExtensionSet& extensions) {
  ShBuiltInResources resources;
  sh::InitBuiltInResources(&resources);
  resources.MaxVertexAttribs = parameters.Get(GL_MAX_VERTEX_ATTRIBS);
  resources.MaxVertexUniformVectors =
      parameters.Get(GL_MAX_VERTEX_UNIFORM_VECTORS);
  resources.MaxVaryingVectors = parameters.Get(GL_MAX_VARYING_VECTORS);
  resources.MaxVertexTextureImageUnits =
      parameters.Get(GL_MAX_VERTEX_TEXTURE_IMAGE_UNITS);
  resources.MaxCombinedTextureImageUnits =
      parameters.Get(GL_MAX_COMBINED_TEXTURE_IMAGE_UNITS);
  resources.MaxTextureImageUnits = parameters.Get(GL_MAX_TEXTURE_IMAGE_UNITS);
  resources.MaxFragmentUniformVectors =
      parameters.Get(GL_MAX_FRAGMENT_UNIFORM_VECTORS);
  for (const ShaderExtension& extension : kShaderExtensions) {
    resources.*extension.resource = extensions.contains(extension.name) &&
                                    !(webgl2 && extension.webgl1_only);
  }
  resources.MaxDrawBuffers = webgl2 || resources.EXT_draw_buffers
                                 ? parameters.Get(GL_MAX_DRAW_BUFFERS)
                                 : 1;
  resources.MaxViewsOVR = parameters.Get(GL_MAX_VIEWS_OVR);
  resources.HashFunction = nullptr;
  resources.MaxVertexOutputVectors =
      parameters.Get(GL_MAX_VERTEX_OUTPUT_COMPONENTS) / 4;
  resources.MaxFragmentInputVectors =
      parameters.Get(GL_MAX_FRAGMENT_INPUT_COMPONENTS) / 4;
  resources.MinProgramTexelOffset = parameters.Get(GL_MIN_PROGRAM_TEXEL_OFFSET);
  resources.MaxProgramTexelOffset = parameters.Get(GL_MAX_PROGRAM_TEXEL_OFFSET);
  resources.MaxFragmentUniformBlocks =
      parameters.Get(GL_MAX_FRAGMENT_UNIFORM_BLOCKS);
  resources.MaxVertexUniformBlocks =
      parameters.Get(GL_MAX_VERTEX_UNIFORM_BLOCKS);
  resources.MaxDualSourceDrawBuffers =
      parameters.Get(GL_MAX_DUAL_SOURCE_DRAW_BUFFERS_EXT);
  resources.MaxClipDistances = parameters.Get(GL_MAX_CLIP_DISTANCES_EXT);
  resources.MaxCullDistances = parameters.Get(GL_MAX_CULL_DISTANCES_EXT);
  resources.MaxCombinedClipAndCullDistances =
      parameters.Get(GL_MAX_COMBINED_CLIP_AND_CULL_DISTANCES_EXT);
  resources.MaxSamples = graphics.max_samples;
  resources.MaxUniformBufferBindings =
      parameters.Get(GL_MAX_UNIFORM_BUFFER_BINDINGS);
  const GlValue& point_sizes = parameters.At(GL_ALIASED_POINT_SIZE_RANGE);
  resources.MinPointSize = static_cast<float>(point_sizes.components[0]);
  resources.MaxPointSize = static_cast<float>(point_sizes.components[1]);
  return resources;
}

// libANGLE's options for a WebGL shader, which is hardened, with those its
// Direct3D 11 backend adds for every current driver of the vendor.
ShCompileOptions Direct3D11Options(const SessionGraphics& graphics,
                                   GLenum shader_type) {
  ShCompileOptions options = {};
  options.objectCode = true;
  options.emulateGLDrawID = true;
  options.initGLPosition = true;
  options.limitCallStackDepth = true;
  options.limitExpressionComplexity = true;
  options.initSharedVariables = true;
  options.rejectWebglShadersWithLargeVariables = true;
  options.rejectWebglShadersWithUndefinedBehavior = true;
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
  if (shader_type != GL_VERTEX_SHADER && shader_type != GL_FRAGMENT_SHADER) {
    return std::nullopt;
  }
  // This process's own copy of the translator, apart from the host's ANGLE.
  [[maybe_unused]] static const bool initialized = sh::Initialize();
  const ShBuiltInResources resources =
      Direct3D11Resources(parameters, graphics, webgl2, enabled_extensions);
  ShHandle compiler = sh::ConstructCompiler(
      shader_type, webgl2 ? SH_WEBGL2_SPEC : SH_WEBGL_SPEC, SH_HLSL_4_1_OUTPUT,
      &resources);
  if (!compiler) {
    return std::nullopt;
  }
  const std::string shader_source(source);
  const char* const strings[] = {shader_source.c_str()};
  std::optional<Direct3D11Shader> shader;
  if (sh::Compile(compiler, strings, 1,
                  Direct3D11Options(graphics, shader_type))) {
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
  }
  sh::Destruct(compiler);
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
