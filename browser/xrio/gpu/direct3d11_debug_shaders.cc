// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/direct3d11_debug_shaders.h"

#include <algorithm>
#include <array>
#include <utility>

#include "base/hash/sha1.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "ui/gl/gl_bindings.h"

namespace xrio {

Direct3D11DebugShaders::Direct3D11DebugShaders(
    const Direct3D11Parameters& parameters,
    const SessionGraphics& graphics,
    bool webgl2)
    : parameters_(parameters), graphics_(graphics), webgl2_(webgl2) {}

Direct3D11DebugShaders::~Direct3D11DebugShaders() = default;

Direct3D11DebugShaders::CompiledShader::CompiledShader() = default;
Direct3D11DebugShaders::CompiledShader::CompiledShader(CompiledShader&&) =
    default;
Direct3D11DebugShaders::CompiledShader&
Direct3D11DebugShaders::CompiledShader::operator=(CompiledShader&&) = default;
Direct3D11DebugShaders::CompiledShader::~CompiledShader() = default;

Direct3D11DebugShaders::ShaderSnapshot::ShaderSnapshot(
    GLenum type,
    std::string source,
    gfx::ExtensionSet extensions)
    : type(type),
      source(std::move(source)),
      extensions(std::move(extensions)) {}
Direct3D11DebugShaders::ShaderSnapshot::~ShaderSnapshot() = default;

Direct3D11DebugShaders::LinkFromSource::LinkFromSource(
    scoped_refptr<const ShaderSnapshot> vertex,
    scoped_refptr<const ShaderSnapshot> fragment,
    std::vector<std::string> feedback)
    : vertex(std::move(vertex)),
      fragment(std::move(fragment)),
      feedback(std::move(feedback)) {}
Direct3D11DebugShaders::LinkFromSource::~LinkFromSource() = default;

void Direct3D11DebugShaders::OnCompileShader(
    gl::GLApi& api,
    GLuint shader,
    const gfx::ExtensionSet& host_extensions,
    const gfx::ExtensionSet& presented_extensions) {
  GLint type = 0;
  GLint source_length = 0;
  api.glGetShaderivFn(shader, GL_SHADER_TYPE, &type);
  api.glGetShaderivFn(shader, GL_SHADER_SOURCE_LENGTH, &source_length);
  std::string source(std::max(source_length, 0), '\0');
  GLsizei length = 0;
  if (source_length > 0) {
    api.glGetShaderSourceFn(shader, source_length, &length, source.data());
  }
  source.resize(std::max(length, 0));
  // Only names the translator reads, which outlive the shader.
  gfx::ExtensionSet extensions;
  for (const ShaderExtension& extension : kShaderExtensions) {
    if (host_extensions.contains(extension.name) ||
        presented_extensions.contains(extension.name)) {
      extensions.insert(extension.name);
    }
  }
  CompiledShader& compiled = shaders_[shader];
  compiled.snapshot = base::MakeRefCounted<ShaderSnapshot>(
      static_cast<GLenum>(type), std::move(source), std::move(extensions));
  compiled.links.clear();
}

void Direct3D11DebugShaders::OnDeleteShader(GLuint shader) {
  shaders_.erase(shader);
}

const std::optional<Direct3D11Shader>& Direct3D11DebugShaders::Translate(
    const ShaderSnapshot& shader) const {
  if (!shader.translated) {
    shader.translation =
        CompileForDirect3D11(parameters_, graphics_, shader.type, webgl2_,
                             shader.source, shader.extensions);
    shader.translated = true;
  }
  return shader.translation;
}

std::string Direct3D11DebugShaders::ProgramKey(
    gl::GLApi& api,
    GLuint program,
    const ShaderSnapshot& vertex,
    const ShaderSnapshot& fragment,
    const std::vector<std::string>& feedback) const {
  std::string key = webgl2_ ? "2" : "1";
  for (const ShaderSnapshot* shader : {&vertex, &fragment}) {
    base::StrAppend(&key, {"\n", base::NumberToString(shader->source.size()),
                           ":", shader->source, "\n",
                           gfx::MakeExtensionString(shader->extensions)});
  }
  // The attributes' locations, which glBindAttribLocation may set.
  GLint attributes = 0;
  GLint max_length = 0;
  api.glGetProgramivFn(program, GL_ACTIVE_ATTRIBUTES, &attributes);
  api.glGetProgramivFn(program, GL_ACTIVE_ATTRIBUTE_MAX_LENGTH, &max_length);
  for (GLint index = 0; index < attributes; ++index) {
    std::string name(std::max(max_length, 1), '\0');
    GLsizei length = 0;
    GLint size = 0;
    GLenum type = GL_NONE;
    api.glGetActiveAttribFn(program, index, max_length, &length, &size, &type,
                            name.data());
    name.resize(std::max(length, 0));
    base::StrAppend(&key, {"\n", name, "=",
                           base::NumberToString(api.glGetAttribLocationFn(
                               program, name.c_str()))});
  }
  GLint mode = 0;
  if (webgl2_) {
    api.glGetProgramivFn(program, GL_TRANSFORM_FEEDBACK_BUFFER_MODE, &mode);
  }
  base::StrAppend(&key, {"\n", base::NumberToString(mode)});
  for (const std::string& name : feedback) {
    base::StrAppend(&key, {"\n", name});
  }
  return base::SHA1HashString(key);
}

void Direct3D11DebugShaders::OnLinkProgram(
    gl::GLApi& api,
    GLuint program,
    base::FunctionRef<bool(std::string_view)> seen_before) {
  GLint linked = GL_FALSE;
  api.glGetProgramivFn(program, GL_LINK_STATUS, &linked);
  std::array<GLuint, 2> attached = {};
  GLsizei count = 0;
  api.glGetAttachedShadersFn(program, static_cast<GLsizei>(attached.size()),
                             &count, attached.data());
  if (!linked || count != 2) {
    return;
  }
  CompiledShader* vertex = nullptr;
  CompiledShader* fragment = nullptr;
  for (const GLuint shader : attached) {
    const auto found = shaders_.find(shader);
    if (found == shaders_.end()) {
      return;
    }
    (found->second.snapshot->type == GL_VERTEX_SHADER ? vertex : fragment) =
        &found->second;
  }
  if (!vertex || !fragment) {
    return;
  }

  // The varyings a WebGL 2 program captures, as the page named them.
  std::vector<std::string> feedback;
  if (webgl2_) {
    GLint varyings = 0;
    GLint max_length = 0;
    api.glGetProgramivFn(program, GL_TRANSFORM_FEEDBACK_VARYINGS, &varyings);
    api.glGetProgramivFn(program, GL_TRANSFORM_FEEDBACK_VARYING_MAX_LENGTH,
                         &max_length);
    for (GLint index = 0; index < varyings; ++index) {
      std::string name(std::max(max_length, 1), '\0');
      GLsizei length = 0;
      GLsizei size = 0;
      GLenum type = GL_NONE;
      api.glGetTransformFeedbackVaryingFn(program, index, max_length, &length,
                                          &size, &type, name.data());
      name.resize(std::max(length, 0));
      feedback.push_back(std::move(name));
    }
  }

  if (seen_before(ProgramKey(api, program, *vertex->snapshot,
                             *fragment->snapshot, feedback))) {
    return;
  }
  const auto link = base::MakeRefCounted<LinkFromSource>(
      vertex->snapshot, fragment->snapshot, std::move(feedback));
  vertex->links.push_back(link);
  fragment->links.push_back(link);
}

std::string Direct3D11DebugShaders::TranslatedShaderSource(
    GLuint shader) const {
  // ANGLE translates as a shader compiles, so one never compiled has no text.
  const auto found = shaders_.find(shader);
  if (found == shaders_.end()) {
    return std::string();
  }
  const CompiledShader& compiled = found->second;
  const auto& translation = Translate(*compiled.snapshot);
  if (!translation) {
    return std::string();
  }
  std::string text = InitialDebugText(*translation);
  for (const auto& link : compiled.links) {
    if (!link->text) {
      const auto& vertex = Translate(*link->vertex);
      const auto& fragment = Translate(*link->fragment);
      link->text = vertex && fragment
                       ? LinkForDirect3D11(parameters_.LinkLimits(), *vertex,
                                           *fragment, link->feedback, webgl2_)
                       : Direct3D11LinkText();
    }
    text += compiled.snapshot->type == GL_VERTEX_SHADER ? link->text->vertex
                                                        : link->text->fragment;
  }
  return DebugShaderText(compiled.snapshot->type, text);
}

}  // namespace xrio
