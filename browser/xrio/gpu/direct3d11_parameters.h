// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_DIRECT3D11_PARAMETERS_H_
#define XRIO_GPU_DIRECT3D11_PARAMETERS_H_

#include <array>
#include <optional>

#include "base/containers/flat_map.h"
#include "ui/gl/gl_bindings.h"
#include "xrio/common/session_graphics.h"

namespace xrio {

// In direct3d11_link.h, which brings in ANGLE's translator types.
struct Direct3D11LinkLimits;

// A value WebGL reads, as GL's typed getters see it.
struct GlValue {
  std::array<double, 4> components{};
  int count = 1;
};

// The parameters ANGLE on Direct3D 11 gives WebGL, at feature level 11_0 and
// above, which Windows 10 and 11 require. They are the same for every GPU,
// except that NVIDIA gives up one vertex uniform vector to a driver
// workaround. Both what a context reports and what ANGLE's translator is given
// come from this one table.
class Direct3D11Parameters {
 public:
  explicit Direct3D11Parameters(const SessionGraphics& graphics);
  Direct3D11Parameters(const Direct3D11Parameters&);
  Direct3D11Parameters& operator=(const Direct3D11Parameters&);
  ~Direct3D11Parameters();

  // The value a context of the WebGL version reads, or nothing for a
  // parameter the version does not have or Direct3D 11 does not set.
  std::optional<GlValue> Find(GLenum name, bool webgl2) const;

  // A parameter of either version, and its first component.
  const GlValue& At(GLenum name) const;
  int Get(GLenum name) const;

  // The limits ANGLE's link step reads.
  Direct3D11LinkLimits LinkLimits() const;

 private:
  struct Entry {
    GlValue value;
    bool webgl2_only = false;
  };

  base::flat_map<GLenum, Entry> entries_;
};

}  // namespace xrio

#endif  // XRIO_GPU_DIRECT3D11_PARAMETERS_H_
