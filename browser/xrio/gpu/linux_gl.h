// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_LINUX_GL_H_
#define XRIO_GPU_LINUX_GL_H_

#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/containers/span.h"
#include "ui/gfx/extension_set.h"
#include "ui/gl/gl_bindings.h"
#include "xrio/common/session_graphics.h"
#include "xrio/gpu/gl_parameters.h"

namespace xrio {

// What Chrome on Linux gives WebGL for a GPU: ANGLE on the vendor's OpenGL
// driver, through the backend the display server chooses, OpenGL ES under
// Wayland and desktop OpenGL under X11. The driver gives the limits; the
// backend gives the version in the renderer string, the shading language
// ANGLE translates shaders to, and some of the extensions ANGLE offers.
class LinuxGl {
 public:
  enum class Driver { kMesa, kNvidia };
  enum class Backend { kOpenGlEs, kOpenGl };

  // Null for a GPU and display server whose values the GPU service does not
  // present (SessionGraphics::PresentsOnLinux).
  static std::optional<LinuxGl> For(const SessionGraphics& graphics);

  LinuxGl(const LinuxGl&);
  LinuxGl& operator=(const LinuxGl&);
  ~LinuxGl();

  const GlParameters& parameters() const { return parameters_; }

  // WebGL's unmasked GL_VENDOR and GL_RENDERER, as ANGLE builds them from
  // the driver's: its vendor, the GPU's description and the version ANGLE
  // keeps of the driver's, without the driver's own version.
  std::string UnmaskedVendor() const;
  std::string UnmaskedRenderer(std::string_view description) const;

  // Whether the driver reports lowp and mediump floats at half precision,
  // as NVIDIA's does; Mesa's reports every precision qualifier at full.
  bool ReportsHalfPrecisionFloats() const {
    return driver_ == Driver::kNvidia;
  }

  // The extensions this backend and driver do not offer, which the host's
  // ANGLE may.
  base::span<const std::string_view> HiddenExtensions() const;

  // ANGLE's translation of a WebGL shader for this backend, with the
  // vendor's workarounds and the extensions enabled when it compiled: the
  // text WEBGL_debug_shaders gives, or empty where it does not compile.
  std::string Translate(int max_samples,
                        GLenum shader_type,
                        bool webgl2,
                        std::string_view source,
                        const gfx::ExtensionSet& enabled_extensions) const;

 private:
  LinuxGl(Driver driver, Backend backend, bool astc_hdr);

  Driver driver_;
  Backend backend_;
  GlParameters parameters_;
  // The extensions this backend and driver do not offer: what OpenGL ES
  // lacks, the compressed formats NVIDIA's driver lacks, and ASTC HDR where
  // the GPU's sampler lacks it.
  std::vector<std::string_view> hidden_extensions_;
};

}  // namespace xrio

#endif  // XRIO_GPU_LINUX_GL_H_
