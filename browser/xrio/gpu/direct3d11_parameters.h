// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_DIRECT3D11_PARAMETERS_H_
#define XRIO_GPU_DIRECT3D11_PARAMETERS_H_

#include "xrio/common/session_graphics.h"
#include "xrio/gpu/gl_parameters.h"

namespace xrio {

// In direct3d11_link.h, which brings in ANGLE's translator types.
struct Direct3D11LinkLimits;

// The parameters ANGLE on Direct3D 11 gives WebGL, at feature level 11_0 and
// above, which Windows 10 and 11 require. They are the same for every GPU,
// except that NVIDIA gives up one vertex uniform vector to a driver
// workaround.
class Direct3D11Parameters : public GlParameters {
 public:
  explicit Direct3D11Parameters(const SessionGraphics& graphics);

  // The limits ANGLE's link step reads.
  Direct3D11LinkLimits LinkLimits() const;
};

}  // namespace xrio

#endif  // XRIO_GPU_DIRECT3D11_PARAMETERS_H_
