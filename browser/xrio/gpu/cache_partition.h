// SPDX-License-Identifier: AGPL-3.0-only
//
// How the GPU process keeps each BrowserContext's compiled GPU work apart.
// SwiftShader, the software Vulkan device under ANGLE, compiles routines for
// the states work uses and keeps them for the work that follows. A cache
// partition is a set of those caches: the GPU process numbers one for each
// BrowserContext and names it when it creates a WebGL context, ANGLE names it
// in what it submits and compiles for that context, and SwiftShader keeps the
// partition's compiled work for its own work only. So every context of a
// BrowserContext finds what another of its contexts compiled, as Chrome's
// contexts do, and no context finds, or pays for, another BrowserContext's.
// ANGLE's Metal backend keeps the libraries, functions and pipeline states it
// compiles by the same partitions (context_partitions.h), each held until the
// GPU process releases it with the BrowserContext's entries, so that a later
// page of a living BrowserContext finds what an earlier one compiled.
// Shared by Chromium and ANGLE. cache_partition_vulkan.h has the Vulkan part,
// which ANGLE and SwiftShader share.
#ifndef XRIO_GPU_CACHE_PARTITION_H_
#define XRIO_GPU_CACHE_PARTITION_H_

// An attribute of eglCreateContext: the context's cache partition, a number
// other than 0, which ANGLE's Vulkan backend names in the context's queue
// submissions and pipeline creations, and in which its Metal backend keeps
// the context's shader libraries. Contexts that name none use the device's
// own caches, as all contexts did before. The value lies outside the
// ranges from which Khronos assigns EGL enums.
#define EGL_CONTEXT_CACHE_PARTITION_XRIO 0x58524901

// A mode of eglProgramCacheResizeANGLE, whose `limit` is then a cache
// partition: the client has ended what it numbered the partition for, and
// ANGLE's Metal backend lets the partition go with its last context. Other
// backends ignore it. In the same range as the attribute.
#define EGL_PROGRAM_CACHE_RELEASE_PARTITION_XRIO 0x58524902

#endif  // XRIO_GPU_CACHE_PARTITION_H_
