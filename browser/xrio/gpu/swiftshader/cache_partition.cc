// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/swiftshader/cache_partition.h"

#include "Vulkan/VkDestroy.hpp"
#include "Vulkan/VkObject.hpp"
#include "Vulkan/VkPipelineCache.hpp"
#include "xrio/gpu/cache_partition_vulkan.h"

namespace xrio {
namespace {

// The size of the routine caches each of SwiftShader's renderers kept.
constexpr int kRoutineCacheSize = 1024;

}  // namespace

CachePartition::DrawRoutines::DrawRoutines()
    : vertex(kRoutineCacheSize),
      setup(kRoutineCacheSize),
      pixel(kRoutineCacheSize) {}

CachePartition::DrawRoutines::~DrawRoutines() = default;

CachePartition::CachePartition() {
  const VkPipelineCacheCreateInfo info = {
      VK_STRUCTURE_TYPE_PIPELINE_CACHE_CREATE_INFO};
  // Left null by a failure, which only a lack of memory causes: the
  // partition's pipelines then compile everything anew, and still share
  // nothing.
  vk::PipelineCache::Create(vk::NULL_ALLOCATION_CALLBACKS, &info,
                            &pipeline_cache_);
}

CachePartition::~CachePartition() {
  vk::destroy(pipeline_cache_, vk::NULL_ALLOCATION_CALLBACKS);
}

vk::PipelineCache* CachePartition::pipeline_cache() const {
  return vk::Cast(pipeline_cache_);
}

CachePartitions::CachePartitions() = default;
CachePartitions::~CachePartitions() = default;

std::shared_ptr<CachePartition> CachePartitions::Find(const void* next) {
  const auto* info = vk::GetExtendedStruct<VkCachePartitionInfoXRIO>(
      next, VK_STRUCTURE_TYPE_CACHE_PARTITION_INFO_XRIO);
  return info ? Get(info->partition) : nullptr;
}

void CachePartitions::UpdateSamplingRoutineSnapshots() {
  registry_.ForEach([](CachePartition& partition) {
    partition.sampling_routines().updateSnapshot();
  });
}

}  // namespace xrio

extern "C" VKAPI_ATTR void VKAPI_CALL
vkReleaseCachePartitionXRIO(VkDevice device, uint32_t partition) {
  vk::Cast(device)->getCachePartitions().Release(partition);
}
