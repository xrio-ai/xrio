// SPDX-License-Identifier: AGPL-3.0-only
//
// The Vulkan part of the cache partitions in cache_partition.h: how ANGLE
// names a context's partition to the device, and how the GPU process
// releases one. Shared by Chromium, ANGLE and SwiftShader, whose C++ each
// includes it with its own Vulkan headers.
#ifndef XRIO_GPU_CACHE_PARTITION_VULKAN_H_
#define XRIO_GPU_CACHE_PARTITION_VULKAN_H_

#include <stdint.h>
#include <vulkan/vulkan_core.h>

// Chained to a VkSubmitInfo, a VkSubmitInfo2, a VkGraphicsPipelineCreateInfo
// or a VkComputePipelineCreateInfo: the submitted work, or the pipeline's
// compilation, finds and keeps compiled work in `partition`'s caches only,
// made when a submission or pipeline first names it. The value is that of an
// extension number Vulkan's registry is far from reaching.
#define VK_STRUCTURE_TYPE_CACHE_PARTITION_INFO_XRIO \
  ((VkStructureType)0x58524900)

struct VkCachePartitionInfoXRIO {
  // The structure's type and the next in its chain, as every Vulkan
  // structure begins.
  VkBaseInStructure base;
  uint32_t partition;
};

// A device function, from vkGetDeviceProcAddr under this name: the device
// forgets `partition`, whose caches go once the work holding them finishes.
// A later submission or pipeline that names the number starts a new one.
#define VK_XRIO_RELEASE_CACHE_PARTITION_NAME "vkReleaseCachePartitionXRIO"
typedef void(VKAPI_PTR* PFN_vkReleaseCachePartitionXRIO)(VkDevice device,
                                                         uint32_t partition);

namespace xrio {

// A copy of `info` whose chain names `partition` first, through
// `partition_info`, which must outlive the copy; `info` itself for 0.
template <typename Info>
Info WithCachePartition(const Info& info,
                        uint32_t partition,
                        VkCachePartitionInfoXRIO* partition_info) {
  if (partition == 0) {
    return info;
  }
  *partition_info = {{VK_STRUCTURE_TYPE_CACHE_PARTITION_INFO_XRIO,
                      static_cast<const VkBaseInStructure*>(info.pNext)},
                     partition};
  Info named = info;
  named.pNext = partition_info;
  return named;
}

}  // namespace xrio

#endif  // XRIO_GPU_CACHE_PARTITION_VULKAN_H_
