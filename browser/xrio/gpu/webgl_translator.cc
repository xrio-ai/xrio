// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/webgl_translator.h"

#include <algorithm>

namespace xrio {

ShBuiltInResources TranslatorResources(const GlParameters& parameters,
                                       int max_samples,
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
  resources.MaxSamples = max_samples;
  resources.MaxUniformBufferBindings =
      parameters.Get(GL_MAX_UNIFORM_BUFFER_BINDINGS);
  const GlValue& point_sizes = parameters.At(GL_ALIASED_POINT_SIZE_RANGE);
  resources.MinPointSize = static_cast<float>(point_sizes.components[0]);
  resources.MaxPointSize = static_cast<float>(point_sizes.components[1]);
  return resources;
}

ShCompileOptions WebGlCompileOptions() {
  ShCompileOptions options = {};
  options.objectCode = true;
  options.emulateGLDrawID = true;
  options.initGLPosition = true;
  options.limitCallStackDepth = true;
  options.limitExpressionComplexity = true;
  options.initSharedVariables = true;
  options.rejectWebglShadersWithLargeVariables = true;
  options.rejectWebglShadersWithUndefinedBehavior = true;
  options.expandFragmentOutputsToVec4 = true;
  return options;
}

void CompileWebGlShader(GLenum shader_type,
                        bool webgl2,
                        ShShaderOutput output,
                        const ShBuiltInResources& resources,
                        std::string_view source,
                        const ShCompileOptions& options,
                        base::FunctionRef<void(ShHandle)> compiled) {
  if (shader_type != GL_VERTEX_SHADER && shader_type != GL_FRAGMENT_SHADER) {
    return;
  }
  [[maybe_unused]] static const bool initialized = sh::Initialize();
  ShHandle compiler = sh::ConstructCompiler(
      shader_type, webgl2 ? SH_WEBGL2_SPEC : SH_WEBGL_SPEC, output, &resources);
  if (!compiler) {
    return;
  }
  const std::string shader_source(source);
  const char* const strings[] = {shader_source.c_str()};
  if (sh::Compile(compiler, strings, 1, options)) {
    compiled(compiler);
  }
  sh::Destruct(compiler);
}

ShaderText ReadShader(gl::GLApi& api, GLuint shader) {
  GLint type = 0;
  GLint source_length = 0;
  api.glGetShaderivFn(shader, GL_SHADER_TYPE, &type);
  api.glGetShaderivFn(shader, GL_SHADER_SOURCE_LENGTH, &source_length);
  ShaderText text{.type = static_cast<GLenum>(type),
                  .source = std::string(std::max(source_length, 0), '\0')};
  GLsizei length = 0;
  if (source_length > 0) {
    api.glGetShaderSourceFn(shader, source_length, &length,
                            text.source.data());
  }
  text.source.resize(std::max(length, 0));
  return text;
}

gfx::ExtensionSet TranslatorExtensions(const gfx::ExtensionSet& host,
                                       const gfx::ExtensionSet& presented) {
  gfx::ExtensionSet extensions;
  for (const ShaderExtension& extension : kShaderExtensions) {
    if (host.contains(extension.name) || presented.contains(extension.name)) {
      extensions.insert(extension.name);
    }
  }
  return extensions;
}

}  // namespace xrio
