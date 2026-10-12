// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_WEBGPU_ON_SOFTWARE_GL_H_
#define XRIO_GPU_WEBGPU_ON_SOFTWARE_GL_H_

#include "gpu/config/gpu_preferences.h"

namespace xrio {

// Whether the GPU service runs WebGPU over software GL: GL is ANGLE on
// SwiftShader and the GPU process runs no Skia, as in a headless launch
// without a GL or ANGLE switch, as Xrio's, also on a host with a GPU. There,
// WebGPU's only adapter is SwiftShader's CPU adapter, and the shared images of
// a WebGPU canvas are GL textures, whose contents their backing copies to and
// from Dawn's textures through memory, with the GPU process's shared GL
// context current. Chromium gives WebGPU usages no backing there, so without
// this a canvas's first getCurrentTexture() stops its renderer's whole GPU
// channel.
bool IsWebGpuOnSoftwareGl(gpu::GrContextType gr_context_type);

}  // namespace xrio

#endif  // XRIO_GPU_WEBGPU_ON_SOFTWARE_GL_H_
