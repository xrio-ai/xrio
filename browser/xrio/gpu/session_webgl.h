// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_SESSION_WEBGL_H_
#define XRIO_GPU_SESSION_WEBGL_H_

#include <array>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <type_traits>
#include <vector>

#include "base/compiler_specific.h"
#include "base/containers/flat_map.h"
#include "base/containers/span.h"
#include "base/functional/function_ref.h"
#include "base/memory/raw_ptr.h"
#include "base/numerics/safe_conversions.h"
#include "base/types/expected.h"
#include "gpu/command_buffer/common/capabilities.h"
#include "ui/gfx/extension_set.h"
#include "ui/gl/gl_bindings.h"
#include "xrio/common/session_graphics.h"
#include "xrio/gpu/direct3d11_parameters.h"
#include "xrio/gpu/gl_parameters.h"
#include "xrio/gpu/image_limits.h"
#include "xrio/gpu/linux_gl.h"
#include "xrio/gpu/webgl_debug_shaders.h"

namespace xrio {

// What one WebGL context of a Session presents in place of the host's: the
// values Chrome on the Session's operating system derives for its GPU. On
// Windows that is ANGLE on Direct3D 11, and on Linux ANGLE on the GPU's
// OpenGL driver, through the backend the display server chooses. For macOS
// only what the Persona holds is presented, the sample counts. Work still
// runs on the host, so where a value claims more than the host has, the
// context keeps the claimed value for queries and uses the host's capacity,
// and fails as a GPU that runs out of memory where even that cannot hold the
// work. Methods that read the host's state take the decoder's GL API, which
// this does not keep.
class SessionWebGl {
 public:
  // The extensions ANGLE offers WebGL on Direct3D 11 and on Linux's drivers
  // that the host may lack.
  static constexpr std::string_view kTimerQuery = "GL_EXT_disjoint_timer_query";
  static constexpr std::string_view kParallelShaderCompile =
      "GL_KHR_parallel_shader_compile";
  static constexpr std::string_view kTextureNorm16 = "GL_EXT_texture_norm16";
  static constexpr std::string_view kProvokingVertex =
      "GL_ANGLE_provoking_vertex";
  static constexpr std::string_view kBlendFuncExtended =
      "GL_EXT_blend_func_extended";
  static constexpr std::string_view kRenderSnorm = "GL_EXT_render_snorm";

  // Null outside a Session, so that other contexts keep the host's values.
  static std::unique_ptr<SessionWebGl> Create(std::string_view session_graphics,
                                              bool webgl2,
                                              gl::GLApi& api);

  SessionWebGl(const SessionGraphics& graphics, bool webgl2, gl::GLApi& api);
  SessionWebGl(const SessionWebGl&) = delete;
  SessionWebGl& operator=(const SessionWebGl&) = delete;
  ~SessionWebGl();

  // The limits and precisions the client caches when the context is created.
  void PresentCapabilities(gpu::GLCapabilities& capabilities) const;

  // GL_RENDERER, GL_VENDOR and GL_EXTENSIONS; nothing keeps the host's.
  std::optional<std::string> GetString(
      GLenum name,
      const gfx::ExtensionSet& enabled_extensions) const;

  // Offers the extensions Chrome offers there in place of the host's own.
  void PresentRequestableExtensions(gfx::ExtensionSet& requestable) const;

  // Takes the requests for extensions that only this presentation offers, so
  // that the host is asked only for its own. Returns whether it took any.
  bool TakeRequests(gfx::ExtensionSet& requested);

  // Whether the page enabled an extension that only this presentation offers,
  // or any such extension.
  bool Presents(std::string_view extension) const;
  bool PresentsAny() const { return !enabled_presented_extensions_.empty(); }

  // Adds the enabled extensions only this presentation offers to the
  // decoder's feature flags, whose generated handlers refuse their commands
  // otherwise and lose the context: those of the extensions above that have
  // commands. A template over the decoder's FeatureInfo::FeatureFlags, since
  // this target cannot depend on the decoder's.
  template <typename FeatureFlags>
  void PresentFeatures(FeatureFlags& flags) const {
    flags.khr_parallel_shader_compile |= Presents(kParallelShaderCompile);
    flags.angle_provoking_vertex |= Presents(kProvokingVertex);
    flags.ext_blend_func_extended |= Presents(kBlendFuncExtended);
    flags.ext_disjoint_timer_query |= Presents(kTimerQuery);
  }

  // Answers a numeric query this context presents, or returns false to leave
  // it to the host.
  template <typename T>
  bool GetNumeric(gl::GLApi& api,
                  GLenum pname,
                  GLsizei bufsize,
                  GLsizei* length,
                  T* params) const {
    const auto value = Numeric(api, pname);
    if (!value || bufsize < value->count) {
      return false;
    }
    // SAFETY: the decoder's caller gives `params` room for `bufsize` values.
    const auto results =
        UNSAFE_BUFFERS(base::span(params, static_cast<size_t>(value->count)));
    for (size_t index = 0; index < results.size(); ++index) {
      const double component = value->components[index];
      if constexpr (std::is_same_v<T, GLboolean>) {
        results[index] = component != 0 ? GL_TRUE : GL_FALSE;
      } else if constexpr (std::is_floating_point_v<T>) {
        results[index] = static_cast<T>(component);
      } else {
        results[index] = base::saturated_cast<T>(component);
      }
    }
    if (length) {
      *length = value->count;
    }
    return true;
  }

  bool GetShaderPrecisionFormat(GLenum shader_type,
                                GLenum precision_type,
                                GLint* range,
                                GLint* precision) const;

  // Each renderbuffer format's sample counts.
  bool GetInternalformat(gl::GLApi& api,
                         GLenum target,
                         GLenum format,
                         GLenum pname,
                         GLsizei bufsize,
                         GLsizei* length,
                         GLint* params) const;

  // Shader and program parameters this context answers: completion where it
  // completes them itself, and the length of the translated shader.
  bool GetShaderParameter(GLuint shader,
                          GLenum pname,
                          GLsizei bufsize,
                          GLsizei* length,
                          GLint* params) const;
  bool GetProgramParameter(GLenum pname,
                           GLsizei bufsize,
                           GLsizei* length,
                           GLint* params) const;

  // Whether allocating an image this context accepts must fail as out of
  // memory: the host cannot hold it, and it is large enough for a GPU to run
  // out of memory on. A smaller image the host cannot hold keeps the host's
  // error.
  bool MustFailAsOutOfMemory(GLenum target,
                             GLint level,
                             GLsizei width,
                             GLsizei height,
                             GLsizei depth = 1,
                             GLsizei samples = 0) const;

  // The samples the host allocates for a multisample request, or the error
  // the request gives where it exceeds what this context presents.
  base::expected<GLsizei, GLenum> HostSamples(gl::GLApi& api,
                                              GLenum internalformat,
                                              GLsizei samples) const;
  // Keeps the bound renderbuffer's samples as this context presents them,
  // until the renderbuffer is deleted, where the storage call takes effect
  // on the Persona's GPU: the host accepted it, or refused it only for a
  // size beyond the host's limit that the presented limit allows.
  void OnRenderbufferStorage(gl::GLApi& api,
                             GLenum internalformat,
                             GLsizei samples,
                             GLsizei width,
                             GLsizei height,
                             bool host_accepted);
  void OnDeleteRenderbuffers(base::span<const GLuint> renderbuffers);
  bool GetRenderbufferParameter(gl::GLApi& api,
                                GLenum pname,
                                GLsizei bufsize,
                                GLsizei* length,
                                GLint* params) const;
  GLenum PresentFramebufferStatus(gl::GLApi& api,
                                  GLenum target,
                                  GLenum host_status) const;

  // Keeps a viewport larger than the host allows as the page set it.
  void OnViewport(GLint x, GLint y, GLsizei width, GLsizei height);

  // Whether the provoking vertex is this presentation's to keep, where only
  // it offers the extension, and keeping it: the error the call gives, or
  // GL_NO_ERROR.
  bool KeepsProvokingVertex() const;
  GLenum SetProvokingVertex(GLenum mode);

  // Keeps what a shader is translated from as it compiles, until it is
  // deleted.
  void OnCompileShader(gl::GLApi& api,
                       GLuint shader,
                       const gfx::ExtensionSet& enabled_extensions);
  void OnDeleteShader(GLuint shader);
  // Keeps a link from source of a program the host linked, as
  // WebGlDebugShaders describes.
  void OnLinkProgram(gl::GLApi& api,
                     GLuint program,
                     base::FunctionRef<bool(std::string_view)> seen_before);
  // The text WEBGL_debug_shaders gives, or nothing to keep the host's.
  std::optional<std::string> TranslatedShaderSource(GLuint shader) const;

  // KHR_parallel_shader_compile where the host lacks it: every compile and
  // link completes before its status can be read.
  bool CompletesShadersItself() const;

 private:
  std::optional<GlValue> Numeric(gl::GLApi& api, GLenum pname) const;
  // The extensions the backend does not offer, which the host's ANGLE may.
  base::span<const std::string_view> HiddenExtensions() const;
  // Whether the driver reports lowp and mediump floats at half precision.
  bool HalfPrecisionFloats() const;
  // Each multisampled format's sample counts: the powers of two from the
  // Persona's largest down to 1 on Direct3D 11, and down to 2 on Linux's
  // drivers.
  std::vector<GLint> SampleCounts() const;
  std::optional<GLsizei> PresentedSamples(GLuint renderbuffer) const;
  // The presented samples of the bound framebuffer's attachments, when every
  // one is a renderbuffer whose storage this context presents.
  std::optional<std::set<GLsizei>> AttachmentSamples(gl::GLApi& api,
                                                     GLenum target) const;
  // Whether a renderbuffer format is one only an extension this presentation
  // offers adds, which the host does not know, so it is never asked.
  bool PresentsOnlyFormat(GLenum format) const;

  const SessionGraphics graphics_;
  const bool webgl2_;
  // What Direct3D 11 gives WebGL, for a Windows Persona, and what the GPU's
  // OpenGL driver gives it, for a Linux Persona.
  const std::optional<Direct3D11Parameters> direct3d11_;
  const std::optional<LinuxGl> linux_gl_;
  // The parameters of whichever of those applies, or null for neither.
  const raw_ptr<const GlParameters> parameters_;
  // The images and viewport the host allows, where the Persona's may be
  // larger, and the images presented.
  ImageLimits host_images_;
  ImageLimits presented_images_;
  std::array<GLint, 2> host_viewport_{};
  // Extensions this presentation offers that the host lacks, and those of
  // them the page has enabled.
  gfx::ExtensionSet presented_only_extensions_;
  gfx::ExtensionSet enabled_presented_extensions_;
  // Each renderbuffer's samples as presented, by host name, from every
  // storage call that took effect: 0 for single-sample storage, so that it
  // replaces an earlier count. WebGL 2 only, which can read them.
  base::flat_map<GLuint, GLsizei> renderbuffer_samples_;
  // A viewport the host clamped, as the page set it.
  std::optional<std::array<GLint, 4>> viewport_;
  GLenum provoking_vertex_ = GL_LAST_VERTEX_CONVENTION_ANGLE;
  // The text WEBGL_debug_shaders gives, for a Windows or Linux Persona.
  std::unique_ptr<WebGlDebugShaders> debug_shaders_;
};

}  // namespace xrio

#endif  // XRIO_GPU_SESSION_WEBGL_H_
