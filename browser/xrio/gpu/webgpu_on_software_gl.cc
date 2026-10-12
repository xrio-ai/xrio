// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/webgpu_on_software_gl.h"

#include "ui/gl/gl_implementation.h"

namespace xrio {

bool IsWebGpuOnSoftwareGl(gpu::GrContextType gr_context_type) {
  return gr_context_type == gpu::GrContextType::kNone &&
         gl::GetGLImplementation() == gl::kGLImplementationEGLANGLE &&
         gl::GetANGLEImplementation() == gl::ANGLEImplementation::kSwiftShader;
}

}  // namespace xrio
