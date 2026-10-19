// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_GL_PARAMETERS_H_
#define XRIO_GPU_GL_PARAMETERS_H_

#include <array>
#include <optional>
#include <string_view>
#include <utility>
#include <vector>

#include "base/containers/flat_map.h"
#include "ui/gl/gl_bindings.h"

namespace xrio {

// The ASTC and ETC compressed formats, which neither Direct3D 11 nor NVIDIA's
// Linux driver decodes natively, so ANGLE offers them on neither, where the
// host's ANGLE may.
inline constexpr std::array<std::string_view, 5> kAstcAndEtcExtensions = {
    "GL_KHR_texture_compression_astc_ldr",
    "GL_KHR_texture_compression_astc_hdr",
    "GL_KHR_texture_compression_astc_sliced_3d",
    "GL_ANGLE_compressed_texture_etc",
    "GL_OES_compressed_ETC1_RGB8_texture",
};

// A value WebGL reads, as GL's typed getters see it.
struct GlValue {
  std::array<double, 4> components{};
  int count = 1;
};

// The parameters a graphics backend gives WebGL, by name, each for both
// versions of WebGL or for WebGL 2 alone. A Session's context reports these,
// and ANGLE's translator is given them, from one table.
class GlParameters {
 public:
  struct Entry {
    GlValue value;
    bool webgl2_only = false;
  };

  static GlValue Scalar(double value);
  static GlValue Pair(double first, double second);

  explicit GlParameters(std::vector<std::pair<GLenum, Entry>> entries);
  GlParameters(const GlParameters&);
  GlParameters& operator=(const GlParameters&);
  ~GlParameters();

  // The value a context of the WebGL version reads, or nothing for a
  // parameter the version does not have or the backend does not set.
  std::optional<GlValue> Find(GLenum name, bool webgl2) const;

  // A parameter of either version, and its first component.
  const GlValue& At(GLenum name) const;
  int Get(GLenum name) const;

 private:
  base::flat_map<GLenum, Entry> entries_;
};

}  // namespace xrio

#endif  // XRIO_GPU_GL_PARAMETERS_H_
