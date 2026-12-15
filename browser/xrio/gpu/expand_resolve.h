// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_EXPAND_RESOLVE_H_
#define XRIO_GPU_EXPAND_RESOLVE_H_

#include <cstdint>

#include "third_party/dawn/include/dawn/webgpu_cpp.h"

namespace xrio {

// Has Dawn compile, on `device`, the pipelines with which it loads a
// multisampled attachment from its resolve target, for each color format a
// page's drawing can choose: 8-bit, a canvas's default, and half float, a
// canvas's `colorType: 'float16'`. Graphite draws a path multisampled and,
// where its pass draws over what the target holds, asks for that load
// (`wgpu::LoadOp::ExpandResolveTexture`) on devices that can load a resolve
// target, as Metal's can. Dawn compiles each such pipeline, on the thread that
// encodes the pass, the first time any pass of its formats and sample count
// needs it, and keeps it for the whole device, which every Session's drawing
// shares. Compiled before any Session draws, each Session finds it compiled,
// so that no Session's first such draw tells whether another Session's came
// before it. Does nothing on a device without that load, or where Graphite
// draws paths single-sampled (`sample_count` 1).
void WarmExpandResolvePipelines(const wgpu::Device& device,
                                uint32_t sample_count);

}  // namespace xrio

#endif  // XRIO_GPU_EXPAND_RESOLVE_H_
