// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_ANGLE_ON_SWIFTSHADER_H_
#define XRIO_GPU_ANGLE_ON_SWIFTSHADER_H_

#include "base/command_line.h"

namespace xrio {

// Whether the GPU process's command line asks for GL on ANGLE over
// SwiftShader, as every headless launch on Linux without --use-gl,
// --use-angle or --enable-gpu does, also on a host with a GPU, and as the GPU
// process's own fallback to SwiftShader does. Initializing it starts
// SwiftShader's worker threads and its queue's thread, and ANGLE its cleanup
// thread, before the GPU sandbox starts, and Chromium starts the sandbox only
// in a process with a single thread, so the GPU process went on without it.
// For this GL, GpuInit has its sandbox helper fork the sandbox's broker
// process, which only a process with a single thread may fork, before GL, if
// the sandbox will start at all on a kernel with seccomp's TSYNC; the
// sandbox's system call filter then applies to every thread at once. Other
// implementations, some of which start threads too, ANGLE on a hardware
// Vulkan driver among them, keep Chromium's order.
bool RequestsAngleOnSwiftShader(const base::CommandLine& command_line);

}  // namespace xrio

#endif  // XRIO_GPU_ANGLE_ON_SWIFTSHADER_H_
