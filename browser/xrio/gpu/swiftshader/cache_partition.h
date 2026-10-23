// SPDX-License-Identifier: AGPL-3.0-only
//
// SwiftShader's side of the cache partitions in xrio/gpu/cache_partition.h.
// Compiled into SwiftShader's Vulkan library, whose types it uses.
#ifndef XRIO_GPU_SWIFTSHADER_CACHE_PARTITION_H_
#define XRIO_GPU_SWIFTSHADER_CACHE_PARTITION_H_

#include <cstdint>
#include <memory>

#include "Device/Blitter.hpp"
#include "Device/PixelProcessor.hpp"
#include "Device/SetupProcessor.hpp"
#include "Device/VertexProcessor.hpp"
#include "Vulkan/VkDevice.hpp"
#include "marl/mutex.h"
#include "marl/tsa.h"
#include "xrio/gpu/swiftshader/partition_registry.h"

namespace vk {
class PipelineCache;
}

namespace xrio {

// One of a device's sets of caches of compiled work: the JIT routines its
// work samples, draws and blits with, and what its pipelines compile, the
// optimized SPIR-V and compute programs a VkPipelineCache would otherwise
// keep. Each set is as large as the device's own was, so that one partition's
// work never evicts another's.
class CachePartition : public std::enable_shared_from_this<CachePartition> {
 public:
  // The routines draws run, looked up under `mutex`: the device's single
  // queue is what draws, but nothing ties a partition to one queue.
  struct DrawRoutines {
    DrawRoutines();
    ~DrawRoutines();

    marl::mutex mutex;
    sw::VertexProcessor::RoutineCacheType vertex GUARDED_BY(mutex);
    sw::SetupProcessor::RoutineCacheType setup GUARDED_BY(mutex);
    sw::PixelProcessor::RoutineCacheType pixel GUARDED_BY(mutex);
  };

  // The queue holds one while it executes a submission, so that every blit,
  // draw and dispatch the submission starts there uses the caches of the
  // partition it names, or the device's own for null.
  using Binding = PartitionRegistry<CachePartition>::Binding;

  CachePartition();
  ~CachePartition();
  CachePartition(const CachePartition&) = delete;
  CachePartition& operator=(const CachePartition&) = delete;

  vk::Device::SamplingRoutineCache& sampling_routines() {
    return sampling_routines_;
  }
  DrawRoutines& draw_routines() { return draw_routines_; }
  sw::Blitter& blitter() { return blitter_; }
  // Compiles the partition's pipelines in place of the pipeline cache they
  // are created with, which other partitions' pipelines may share.
  vk::PipelineCache* pipeline_cache() const;

 private:
  vk::Device::SamplingRoutineCache sampling_routines_;
  DrawRoutines draw_routines_;
  sw::Blitter blitter_;
  VkPipelineCache pipeline_cache_{};
};

// A device's cache partitions, by the numbers its client gives them.
class CachePartitions {
 public:
  CachePartitions();
  ~CachePartitions();
  CachePartitions(const CachePartitions&) = delete;
  CachePartitions& operator=(const CachePartitions&) = delete;

  // Partition `id`, made when first named, or null for 0, which names the
  // device's own.
  std::shared_ptr<CachePartition> Get(uint32_t id) { return registry_.Get(id); }

  // The partition a VkCachePartitionInfoXRIO in the `next` chain names, as
  // Get() gives it, or null when the chain names none.
  std::shared_ptr<CachePartition> Find(const void* next);

  // The partition the calling thread's work uses: the one bound to it, or the
  // device's own.
  CachePartition& Current() { return registry_.Current(); }

  // Forgets partition `id`. Its caches go once the work holding them, a
  // queued submission or a draw, has finished.
  void Release(uint32_t id) { registry_.Release(id); }

  // Brings each partition's lock-free view of its sampling routines up to
  // date, which only a renderer with no draw in flight may do, as it did for
  // the device's single cache.
  void UpdateSamplingRoutineSnapshots();

 private:
  PartitionRegistry<CachePartition> registry_;
};

}  // namespace xrio

// The device function xrio/gpu/cache_partition.h names, which
// vkGetDeviceProcAddr gives.
extern "C" VKAPI_ATTR void VKAPI_CALL
vkReleaseCachePartitionXRIO(VkDevice device, uint32_t partition);

#endif  // XRIO_GPU_SWIFTSHADER_CACHE_PARTITION_H_
