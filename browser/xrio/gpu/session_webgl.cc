// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/session_webgl.h"

#include <algorithm>
#include <array>
#include <set>
#include <utility>
#include <vector>

#include "base/check.h"
#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/strings/strcat.h"
#include "base/strings/stringprintf.h"
#include "ui/gl/gl_bindings.h"
#include "ui/gl/gl_implementation.h"
#include "xrio/gpu/direct3d11_debug_shaders.h"
#include "xrio/gpu/linux_gl_debug_shaders.h"

namespace xrio {
namespace {

// The extensions ANGLE offers WebGL on Direct3D 11 and on Linux's drivers
// that the host may lack: timer queries, parallel compile, 16-bit normalized
// textures, the provoking vertex, dual-source blending and SNORM rendering.
constexpr std::array<std::string_view, 6> kPresentableExtensions = {
    SessionWebGl::kTimerQuery,        SessionWebGl::kParallelShaderCompile,
    SessionWebGl::kTextureNorm16,     SessionWebGl::kProvokingVertex,
    SessionWebGl::kBlendFuncExtended, SessionWebGl::kRenderSnorm,
};

// The renderbuffer formats EXT_texture_norm16 adds, which each backend
// multisamples as it does every color format: down to 1 on Direct3D 11, and
// to 2 on Linux's drivers.
constexpr std::array<GLenum, 3> kNorm16Formats = {GL_R16_EXT, GL_RG16_EXT,
                                                  GL_RGBA16_EXT};

// The number of sample counts the host lists for a renderbuffer format: none
// for a format it cannot multisample, and none, with a GL error, for one it
// does not know.
GLint HostSampleCounts(gl::GLApi& api, GLenum format) {
  GLint counts = 0;
  GLsizei length = 0;
  api.glGetInternalformativRobustANGLEFn(
      GL_RENDERBUFFER, format, GL_NUM_SAMPLE_COUNTS, 1, &length, &counts);
  return length < 1 ? 0 : counts;
}

// ANGLE's name for each vendor, which both of WebGL's unmasked strings show.
std::string_view VendorName(SessionGraphics::Vendor vendor) {
  switch (vendor) {
    case SessionGraphics::Vendor::kNvidia:
      return "NVIDIA";
    case SessionGraphics::Vendor::kAmd:
      return "AMD";
    case SessionGraphics::Vendor::kIntel:
      return "Intel";
    case SessionGraphics::Vendor::kQualcomm:
      return "Qualcomm";
  }
}

// Direct3D 11 and Mesa's drivers on Linux report every precision qualifier
// at full 32-bit precision; NVIDIA's driver on Linux reports lowp and mediump
// floats at half precision.
void PresentPrecision(GLenum precision_type,
                      bool half_precision_floats,
                      gpu::GLCapabilities::ShaderPrecision& precision) {
  if (half_precision_floats &&
      (precision_type == GL_LOW_FLOAT || precision_type == GL_MEDIUM_FLOAT)) {
    precision.min_range = 15;
    precision.max_range = 15;
    precision.precision = 10;
    return;
  }
  const bool is_float = precision_type == GL_LOW_FLOAT ||
                        precision_type == GL_MEDIUM_FLOAT ||
                        precision_type == GL_HIGH_FLOAT;
  precision.min_range = is_float ? 127 : 31;
  precision.max_range = is_float ? 127 : 30;
  precision.precision = is_float ? 23 : 0;
}

bool SetOne(GLint value, GLsizei bufsize, GLsizei* length, GLint* params) {
  if (bufsize < 1) {
    return false;
  }
  *params = value;
  if (length) {
    *length = 1;
  }
  return true;
}

}  // namespace

// static
std::unique_ptr<SessionWebGl> SessionWebGl::Create(
    std::string_view session_graphics,
    bool webgl2,
    gl::GLApi& api) {
  if (session_graphics.empty()) {
    return nullptr;
  }
  // The browser encoded these from a Persona the schema admits, so a string
  // that does not decode is a broken build, not a context outside a Session.
  const auto graphics = DecodeSessionGraphics(session_graphics);
  CHECK(graphics) << "Session graphics the GPU service cannot decode";
  return std::make_unique<SessionWebGl>(*graphics, webgl2, api);
}

SessionWebGl::SessionWebGl(const SessionGraphics& graphics,
                           bool webgl2,
                           gl::GLApi& api)
    : graphics_(graphics),
      webgl2_(webgl2),
      direct3d11_(graphics.IsWindows()
                      ? std::optional<Direct3D11Parameters>(graphics)
                      : std::nullopt),
      linux_gl_(LinuxGl::For(graphics)),
      parameters_(direct3d11_ ? &*direct3d11_
                  : linux_gl_ ? &linux_gl_->parameters()
                              : nullptr) {
  if (!parameters_) {
    return;
  }
  if (direct3d11_) {
    debug_shaders_ = std::make_unique<Direct3D11DebugShaders>(
        *direct3d11_, graphics_, webgl2_);
  } else {
    debug_shaders_ = std::make_unique<LinuxGlDebugShaders>(
        *linux_gl_, graphics_.max_samples, webgl2_);
  }
  api.glGetIntegervFn(GL_MAX_TEXTURE_SIZE, &host_images_.texture_size);
  api.glGetIntegervFn(GL_MAX_CUBE_MAP_TEXTURE_SIZE,
                      &host_images_.cube_map_size);
  api.glGetIntegervFn(GL_MAX_RENDERBUFFER_SIZE,
                      &host_images_.renderbuffer_size);
  api.glGetIntegervFn(GL_MAX_VIEWPORT_DIMS, host_viewport_.data());
  presented_images_ = {
      .texture_size = parameters_->Get(GL_MAX_TEXTURE_SIZE),
      .cube_map_size = parameters_->Get(GL_MAX_CUBE_MAP_TEXTURE_SIZE),
      .renderbuffer_size = parameters_->Get(GL_MAX_RENDERBUFFER_SIZE),
  };
  if (webgl2_) {
    api.glGetIntegervFn(GL_MAX_3D_TEXTURE_SIZE, &host_images_.texture_3d_size);
    api.glGetIntegervFn(GL_MAX_ARRAY_TEXTURE_LAYERS,
                        &host_images_.array_layers);
    presented_images_.texture_3d_size =
        parameters_->Get(GL_MAX_3D_TEXTURE_SIZE);
    presented_images_.array_layers =
        parameters_->Get(GL_MAX_ARRAY_TEXTURE_LAYERS);
  }
  const gfx::ExtensionSet host =
      gl::GetRequestableGLExtensionsFromCurrentContext();
  const auto enabled = gfx::MakeExtensionSet(
      reinterpret_cast<const char*>(api.glGetStringFn(GL_EXTENSIONS)));
  for (const auto extension : kPresentableExtensions) {
    if (!std::ranges::contains(HiddenExtensions(), extension) &&
        !host.contains(extension) && !enabled.contains(extension)) {
      presented_only_extensions_.insert(extension);
    }
  }
}

SessionWebGl::~SessionWebGl() = default;

void SessionWebGl::PresentCapabilities(
    gpu::GLCapabilities& capabilities) const {
  if (capabilities.max_samples) {
    capabilities.max_samples = graphics_.max_samples;
  }
  if (!parameters_) {
    return;
  }
  const GlParameters& parameters = *parameters_;
  const bool half_precision_floats = HalfPrecisionFloats();
  capabilities.VisitPrecisions(
      [half_precision_floats](GLenum, GLenum precision_type,
                              gpu::GLCapabilities::ShaderPrecision* precision) {
        PresentPrecision(precision_type, half_precision_floats, *precision);
      });
  capabilities.max_texture_size = parameters.Get(GL_MAX_TEXTURE_SIZE);
  capabilities.max_combined_texture_image_units =
      parameters.Get(GL_MAX_COMBINED_TEXTURE_IMAGE_UNITS);
  capabilities.max_cube_map_texture_size =
      parameters.Get(GL_MAX_CUBE_MAP_TEXTURE_SIZE);
  capabilities.max_fragment_uniform_vectors =
      parameters.Get(GL_MAX_FRAGMENT_UNIFORM_VECTORS);
  capabilities.max_renderbuffer_size = parameters.Get(GL_MAX_RENDERBUFFER_SIZE);
  capabilities.max_texture_image_units =
      parameters.Get(GL_MAX_TEXTURE_IMAGE_UNITS);
  capabilities.max_varying_vectors = parameters.Get(GL_MAX_VARYING_VECTORS);
  capabilities.max_vertex_attribs = parameters.Get(GL_MAX_VERTEX_ATTRIBS);
  capabilities.max_vertex_texture_image_units =
      parameters.Get(GL_MAX_VERTEX_TEXTURE_IMAGE_UNITS);
  capabilities.max_vertex_uniform_vectors =
      parameters.Get(GL_MAX_VERTEX_UNIFORM_VECTORS);
  const GlValue& viewport = parameters.At(GL_MAX_VIEWPORT_DIMS);
  capabilities.max_viewport_width = static_cast<int>(viewport.components[0]);
  capabilities.max_viewport_height = static_cast<int>(viewport.components[1]);
  if (!webgl2_) {
    return;
  }
  const auto get64 = [&parameters](GLenum name) {
    return static_cast<int64_t>(parameters.At(name).components[0]);
  };
  capabilities.max_3d_texture_size = parameters.Get(GL_MAX_3D_TEXTURE_SIZE);
  capabilities.max_array_texture_layers =
      parameters.Get(GL_MAX_ARRAY_TEXTURE_LAYERS);
  capabilities.max_color_attachments = parameters.Get(GL_MAX_COLOR_ATTACHMENTS);
  capabilities.max_combined_fragment_uniform_components =
      get64(GL_MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS);
  capabilities.max_combined_uniform_blocks =
      parameters.Get(GL_MAX_COMBINED_UNIFORM_BLOCKS);
  capabilities.max_combined_vertex_uniform_components =
      get64(GL_MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS);
  capabilities.max_draw_buffers = parameters.Get(GL_MAX_DRAW_BUFFERS);
  capabilities.max_element_index = get64(GL_MAX_ELEMENT_INDEX);
  capabilities.max_elements_indices = parameters.Get(GL_MAX_ELEMENTS_INDICES);
  capabilities.max_elements_vertices = parameters.Get(GL_MAX_ELEMENTS_VERTICES);
  capabilities.max_fragment_input_components =
      parameters.Get(GL_MAX_FRAGMENT_INPUT_COMPONENTS);
  capabilities.max_fragment_uniform_blocks =
      parameters.Get(GL_MAX_FRAGMENT_UNIFORM_BLOCKS);
  capabilities.max_fragment_uniform_components =
      parameters.Get(GL_MAX_FRAGMENT_UNIFORM_COMPONENTS);
  capabilities.max_program_texel_offset =
      parameters.Get(GL_MAX_PROGRAM_TEXEL_OFFSET);
  capabilities.max_server_wait_timeout = get64(GL_MAX_SERVER_WAIT_TIMEOUT);
  capabilities.max_texture_lod_bias = parameters.Get(GL_MAX_TEXTURE_LOD_BIAS);
  capabilities.max_transform_feedback_interleaved_components =
      parameters.Get(GL_MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS);
  capabilities.max_transform_feedback_separate_attribs =
      parameters.Get(GL_MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS);
  capabilities.max_transform_feedback_separate_components =
      parameters.Get(GL_MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS);
  capabilities.max_uniform_block_size = get64(GL_MAX_UNIFORM_BLOCK_SIZE);
  capabilities.max_uniform_buffer_bindings =
      parameters.Get(GL_MAX_UNIFORM_BUFFER_BINDINGS);
  capabilities.max_varying_components =
      parameters.Get(GL_MAX_VARYING_COMPONENTS);
  capabilities.max_vertex_output_components =
      parameters.Get(GL_MAX_VERTEX_OUTPUT_COMPONENTS);
  capabilities.max_vertex_uniform_blocks =
      parameters.Get(GL_MAX_VERTEX_UNIFORM_BLOCKS);
  capabilities.max_vertex_uniform_components =
      parameters.Get(GL_MAX_VERTEX_UNIFORM_COMPONENTS);
  capabilities.min_program_texel_offset =
      parameters.Get(GL_MIN_PROGRAM_TEXEL_OFFSET);
  capabilities.uniform_buffer_offset_alignment =
      parameters.Get(GL_UNIFORM_BUFFER_OFFSET_ALIGNMENT);
}

std::optional<std::string> SessionWebGl::GetString(
    GLenum name,
    const gfx::ExtensionSet& enabled_extensions) const {
  if (!parameters_) {
    return std::nullopt;
  }
  const auto vendor = VendorName(graphics_.vendor);
  switch (name) {
    case GL_VENDOR:
      if (linux_gl_) {
        return linux_gl_->UnmaskedVendor();
      }
      return base::StrCat({"Google Inc. (", vendor, ")"});
    case GL_RENDERER:
      if (linux_gl_) {
        return linux_gl_->UnmaskedRenderer(graphics_.description);
      }
      // ANGLE's Direct3D 11 renderer string, whose version part WebGL keeps
      // without the driver's version.
      return base::StrCat({"ANGLE (", vendor, ", ", graphics_.description,
                           base::StringPrintf(" (0x%08X)", graphics_.device_id),
                           " Direct3D11 vs_5_0 ps_5_0, D3D11)"});
    case GL_EXTENSIONS: {
      gfx::ExtensionSet presented;
      for (const auto extension : enabled_extensions) {
        if (!std::ranges::contains(HiddenExtensions(), extension)) {
          presented.insert(extension);
        }
      }
      presented.insert(enabled_presented_extensions_.begin(),
                       enabled_presented_extensions_.end());
      return gfx::MakeExtensionString(presented);
    }
    default:
      return std::nullopt;
  }
}

void SessionWebGl::PresentRequestableExtensions(
    gfx::ExtensionSet& requestable) const {
  if (!parameters_) {
    return;
  }
  for (const auto extension : HiddenExtensions()) {
    requestable.erase(extension);
  }
  for (const auto extension : presented_only_extensions_) {
    if (!enabled_presented_extensions_.contains(extension)) {
      requestable.insert(extension);
    }
  }
}

bool SessionWebGl::TakeRequests(gfx::ExtensionSet& requested) {
  bool took = false;
  for (const auto extension : presented_only_extensions_) {
    if (requested.erase(extension)) {
      // The presented set's own names outlive the request's string.
      enabled_presented_extensions_.insert(extension);
      took = true;
    }
  }
  return took;
}

bool SessionWebGl::Presents(std::string_view extension) const {
  return enabled_presented_extensions_.contains(extension);
}

std::optional<GlValue> SessionWebGl::Numeric(gl::GLApi& api,
                                             GLenum pname) const {
  switch (pname) {
    case GL_MAX_SAMPLES:
      return GlValue{
          .components = {static_cast<double>(graphics_.max_samples)}};
    case GL_SAMPLES:
    case GL_SAMPLE_BUFFERS: {
      const auto samples = AttachmentSamples(api, GL_DRAW_FRAMEBUFFER);
      if (!samples || samples->size() != 1) {
        return std::nullopt;
      }
      const GLsizei count = *samples->begin();
      return GlValue{.components = {pname == GL_SAMPLES
                                        ? count * 1.0
                                        : (count > 0 ? 1.0 : 0.0)}};
    }
    case GL_VIEWPORT:
      if (!viewport_) {
        return std::nullopt;
      }
      return GlValue{.components = {static_cast<double>((*viewport_)[0]),
                                    static_cast<double>((*viewport_)[1]),
                                    static_cast<double>((*viewport_)[2]),
                                    static_cast<double>((*viewport_)[3])},
                     .count = 4};
    case GL_PROVOKING_VERTEX_ANGLE:
      if (!Presents(kProvokingVertex)) {
        return std::nullopt;
      }
      return GlValue{.components = {static_cast<double>(provoking_vertex_)}};
    default:
      break;
  }
  return parameters_ ? parameters_->Find(pname, webgl2_) : std::nullopt;
}

base::span<const std::string_view> SessionWebGl::HiddenExtensions() const {
  if (linux_gl_) {
    return linux_gl_->HiddenExtensions();
  }
  return direct3d11_
             ? base::span<const std::string_view>(kAstcAndEtcExtensions)
             : base::span<const std::string_view>();
}

bool SessionWebGl::HalfPrecisionFloats() const {
  return linux_gl_ && linux_gl_->ReportsHalfPrecisionFloats();
}

std::vector<GLint> SessionWebGl::SampleCounts() const {
  // ANGLE lists the powers of two the driver accepts, from the largest down:
  // to 1 on Direct3D 11, where every format multisamples once, and to 2 on
  // Mesa's and NVIDIA's drivers. The Persona holds only the largest.
  const GLint lowest = linux_gl_ ? 2 : 1;
  std::vector<GLint> counts;
  for (GLint count = graphics_.max_samples; count >= lowest; count /= 2) {
    counts.push_back(count);
  }
  return counts;
}

bool SessionWebGl::GetShaderPrecisionFormat(GLenum shader_type,
                                            GLenum precision_type,
                                            GLint* range,
                                            GLint* precision) const {
  if (!parameters_ ||
      (shader_type != GL_VERTEX_SHADER && shader_type != GL_FRAGMENT_SHADER)) {
    return false;
  }
  switch (precision_type) {
    case GL_LOW_FLOAT:
    case GL_MEDIUM_FLOAT:
    case GL_HIGH_FLOAT:
    case GL_LOW_INT:
    case GL_MEDIUM_INT:
    case GL_HIGH_INT: {
      gpu::GLCapabilities::ShaderPrecision presented;
      PresentPrecision(precision_type, HalfPrecisionFloats(), presented);
      // SAFETY: GetShaderPrecisionFormat gives `range` two values.
      const auto range_values = UNSAFE_BUFFERS(base::span(range, 2u));
      range_values[0] = presented.min_range;
      range_values[1] = presented.max_range;
      *precision = presented.precision;
      return true;
    }
    default:
      return false;
  }
}

bool SessionWebGl::GetInternalformat(gl::GLApi& api,
                                     GLenum target,
                                     GLenum format,
                                     GLenum pname,
                                     GLsizei bufsize,
                                     GLsizei* length,
                                     GLint* params) const {
  if (target != GL_RENDERBUFFER ||
      (pname != GL_NUM_SAMPLE_COUNTS && pname != GL_SAMPLES)) {
    return false;
  }
  // Formats the host cannot multisample, or does not know, keep its answer,
  // unless an extension only this presentation offers adds them.
  if (!PresentsOnlyFormat(format) && HostSampleCounts(api, format) < 1) {
    return false;
  }
  const auto counts = SampleCounts();
  if (pname == GL_NUM_SAMPLE_COUNTS) {
    return SetOne(static_cast<GLint>(counts.size()), bufsize, length, params);
  }
  const auto written =
      std::min(static_cast<size_t>(std::max(bufsize, 0)), counts.size());
  // SAFETY: the decoder's caller gives `params` room for `bufsize` values.
  UNSAFE_BUFFERS(base::span(params, written))
      .copy_from(base::span(counts).first(written));
  *length = static_cast<GLsizei>(written);
  return true;
}

bool SessionWebGl::GetShaderParameter(GLuint shader,
                                      GLenum pname,
                                      GLsizei bufsize,
                                      GLsizei* length,
                                      GLint* params) const {
  switch (pname) {
    case GL_COMPLETION_STATUS_KHR:
      return CompletesShadersItself() &&
             SetOne(GL_TRUE, bufsize, length, params);
    case GL_TRANSLATED_SHADER_SOURCE_LENGTH_ANGLE: {
      const auto translated = TranslatedShaderSource(shader);
      if (!translated) {
        return false;
      }
      // The length counts the terminating null, where there is text.
      const GLint size =
          translated->empty()
              ? 0
              : base::checked_cast<GLint>(translated->size() + 1);
      return SetOne(size, bufsize, length, params);
    }
    default:
      return false;
  }
}

bool SessionWebGl::GetProgramParameter(GLenum pname,
                                       GLsizei bufsize,
                                       GLsizei* length,
                                       GLint* params) const {
  return pname == GL_COMPLETION_STATUS_KHR && CompletesShadersItself() &&
         SetOne(GL_TRUE, bufsize, length, params);
}

bool SessionWebGl::MustFailAsOutOfMemory(GLenum target,
                                         GLint level,
                                         GLsizei width,
                                         GLsizei height,
                                         GLsizei depth,
                                         GLsizei samples) const {
  return parameters_ &&
         xrio::MustFailAsOutOfMemory(host_images_, presented_images_, target,
                                     level, width, height, depth, samples);
}

base::expected<GLsizei, GLenum> SessionWebGl::HostSamples(
    gl::GLApi& api,
    GLenum internalformat,
    GLsizei samples) const {
  if (samples <= 0) {
    return base::ok(samples);
  }
  // The host refuses a format it does not know itself.
  if (PresentsOnlyFormat(internalformat)) {
    if (samples > graphics_.max_samples) {
      return base::unexpected(GL_INVALID_OPERATION);
    }
    return base::ok(samples);
  }
  // WebGL 1's ES 2.0 context has one maximum for every format, and refuses
  // the per-format query, which Blink's drawing buffer would reach here.
  GLint host_max = 0;
  if (webgl2_) {
    GLsizei length = 0;
    api.glGetInternalformativRobustANGLEFn(GL_RENDERBUFFER, internalformat,
                                           GL_SAMPLES, 1, &length, &host_max);
    if (length < 1) {
      return base::ok(samples);
    }
  } else {
    api.glGetIntegervFn(GL_MAX_SAMPLES, &host_max);
  }
  if (host_max < 1) {
    return base::ok(samples);
  }
  if (samples > graphics_.max_samples) {
    return base::unexpected(GL_INVALID_OPERATION);
  }
  return base::ok(std::min(samples, host_max));
}

void SessionWebGl::OnRenderbufferStorage(gl::GLApi& api,
                                         GLenum internalformat,
                                         GLsizei samples,
                                         GLsizei width,
                                         GLsizei height,
                                         bool host_accepted) {
  // WebGL 1 has no query for a renderbuffer's samples, and its ES 2.0
  // context cannot ask the host about a format.
  if (!webgl2_) {
    return;
  }
  // A call the Persona's GPU refuses changes nothing. The host is asked only
  // about a format it may know, so a format it does not know repeats the
  // error the call already gave.
  if (!host_accepted && !(ExceedsOnlyHostRenderbufferSize(
                              host_images_, presented_images_, width, height) &&
                          !PresentsOnlyFormat(internalformat) &&
                          HostSampleCounts(api, internalformat) > 0)) {
    return;
  }
  GLint renderbuffer = 0;
  api.glGetIntegervFn(GL_RENDERBUFFER_BINDING, &renderbuffer);
  if (renderbuffer == 0) {
    return;
  }
  // ES 3.0 gives a renderbuffer at least the samples requested: the smallest
  // count the format lists that is not less.
  GLsizei presented = 0;
  if (samples > 0) {
    const auto counts = SampleCounts();
    const auto found = std::ranges::find_if(
        counts.rbegin(), counts.rend(),
        [samples](GLint count) { return count >= samples; });
    presented = found == counts.rend() ? graphics_.max_samples : *found;
  }
  renderbuffer_samples_[static_cast<GLuint>(renderbuffer)] = presented;
}

void SessionWebGl::OnDeleteRenderbuffers(
    base::span<const GLuint> renderbuffers) {
  // The host hands a deleted renderbuffer's name to the next one created.
  for (const GLuint renderbuffer : renderbuffers) {
    renderbuffer_samples_.erase(renderbuffer);
  }
}

bool SessionWebGl::GetRenderbufferParameter(gl::GLApi& api,
                                            GLenum pname,
                                            GLsizei bufsize,
                                            GLsizei* length,
                                            GLint* params) const {
  if (pname != GL_RENDERBUFFER_SAMPLES) {
    return false;
  }
  GLint renderbuffer = 0;
  api.glGetIntegervFn(GL_RENDERBUFFER_BINDING, &renderbuffer);
  const auto samples = PresentedSamples(static_cast<GLuint>(renderbuffer));
  return samples && SetOne(*samples, bufsize, length, params);
}

std::optional<GLsizei> SessionWebGl::PresentedSamples(
    GLuint renderbuffer) const {
  const auto found = renderbuffer_samples_.find(renderbuffer);
  if (found == renderbuffer_samples_.end()) {
    return std::nullopt;
  }
  return found->second;
}

std::optional<std::set<GLsizei>> SessionWebGl::AttachmentSamples(
    gl::GLApi& api,
    GLenum target) const {
  // WebGL 1 gives pages no multisample renderbuffers, and its own drawing
  // buffer's samples are the same on the host.
  if (!webgl2_) {
    return std::nullopt;
  }
  GLint framebuffer = 0;
  api.glGetIntegervFn(target == GL_READ_FRAMEBUFFER
                          ? GL_READ_FRAMEBUFFER_BINDING
                          : GL_DRAW_FRAMEBUFFER_BINDING,
                      &framebuffer);
  if (framebuffer == 0) {
    return std::nullopt;
  }
  // The host refuses to name a color attachment past its own maximum, which
  // can be below the Persona's, with an error the page would read; nothing
  // can be attached there anyway.
  GLint host_color_attachments = 0;
  api.glGetIntegervFn(GL_MAX_COLOR_ATTACHMENTS, &host_color_attachments);
  std::set<GLsizei> samples;
  constexpr std::array<GLenum, 10> kAttachments = {
      GL_COLOR_ATTACHMENT0, GL_COLOR_ATTACHMENT1, GL_COLOR_ATTACHMENT2,
      GL_COLOR_ATTACHMENT3, GL_COLOR_ATTACHMENT4, GL_COLOR_ATTACHMENT5,
      GL_COLOR_ATTACHMENT6, GL_COLOR_ATTACHMENT7, GL_DEPTH_ATTACHMENT,
      GL_STENCIL_ATTACHMENT};
  for (const GLenum attachment : kAttachments) {
    if (attachment >= GL_COLOR_ATTACHMENT0 &&
        attachment <= GL_COLOR_ATTACHMENT7 &&
        static_cast<GLint>(attachment - GL_COLOR_ATTACHMENT0) >=
            host_color_attachments) {
      continue;
    }
    GLint type = GL_NONE;
    api.glGetFramebufferAttachmentParameterivEXTFn(
        target, attachment, GL_FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE, &type);
    if (type == GL_NONE) {
      continue;
    }
    // A texture, or storage this context did not see, keeps the host's
    // answer for the whole framebuffer.
    if (type != GL_RENDERBUFFER) {
      return std::nullopt;
    }
    GLint name = 0;
    api.glGetFramebufferAttachmentParameterivEXTFn(
        target, attachment, GL_FRAMEBUFFER_ATTACHMENT_OBJECT_NAME, &name);
    const auto presented = PresentedSamples(static_cast<GLuint>(name));
    if (!presented) {
      return std::nullopt;
    }
    samples.insert(*presented);
  }
  if (samples.empty()) {
    return std::nullopt;
  }
  return samples;
}

GLenum SessionWebGl::PresentFramebufferStatus(gl::GLApi& api,
                                              GLenum target,
                                              GLenum host_status) const {
  if (host_status != GL_FRAMEBUFFER_COMPLETE) {
    return host_status;
  }
  // The host has one multisample count, so renderbuffers whose presented
  // counts differ are complete there but not on the Persona's GPU.
  const auto samples = AttachmentSamples(api, target);
  return samples && samples->size() > 1 ? GL_FRAMEBUFFER_INCOMPLETE_MULTISAMPLE
                                        : host_status;
}

void SessionWebGl::OnViewport(GLint x, GLint y, GLsizei width, GLsizei height) {
  if (!parameters_ || width < 0 || height < 0) {
    return;
  }
  // GL clamps the viewport's size to the maximum, the presented one here.
  const GlValue& maximum = parameters_->At(GL_MAX_VIEWPORT_DIMS);
  if (width > host_viewport_[0] || height > host_viewport_[1]) {
    viewport_ = {x, y,
                 std::min(width, static_cast<GLsizei>(maximum.components[0])),
                 std::min(height, static_cast<GLsizei>(maximum.components[1]))};
  } else {
    viewport_.reset();
  }
}

bool SessionWebGl::KeepsProvokingVertex() const {
  return Presents(kProvokingVertex);
}

GLenum SessionWebGl::SetProvokingVertex(GLenum mode) {
  if (mode != GL_FIRST_VERTEX_CONVENTION_ANGLE &&
      mode != GL_LAST_VERTEX_CONVENTION_ANGLE) {
    return GL_INVALID_ENUM;
  }
  provoking_vertex_ = mode;
  return GL_NO_ERROR;
}

void SessionWebGl::OnCompileShader(
    gl::GLApi& api,
    GLuint shader,
    const gfx::ExtensionSet& enabled_extensions) {
  if (debug_shaders_) {
    debug_shaders_->OnCompileShader(api, shader, enabled_extensions,
                                    enabled_presented_extensions_);
  }
}

void SessionWebGl::OnDeleteShader(GLuint shader) {
  if (debug_shaders_) {
    debug_shaders_->OnDeleteShader(shader);
  }
}

void SessionWebGl::OnLinkProgram(
    gl::GLApi& api,
    GLuint program,
    base::FunctionRef<bool(std::string_view)> seen_before) {
  if (debug_shaders_) {
    debug_shaders_->OnLinkProgram(api, program, seen_before);
  }
}

std::optional<std::string> SessionWebGl::TranslatedShaderSource(
    GLuint shader) const {
  if (!debug_shaders_) {
    return std::nullopt;
  }
  return debug_shaders_->TranslatedShaderSource(shader);
}

bool SessionWebGl::PresentsOnlyFormat(GLenum format) const {
  return Presents(kTextureNorm16) &&
         std::ranges::contains(kNorm16Formats, format);
}

bool SessionWebGl::CompletesShadersItself() const {
  return Presents(kParallelShaderCompile);
}

}  // namespace xrio
