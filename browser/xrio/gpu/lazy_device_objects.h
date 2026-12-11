// SPDX-License-Identifier: AGPL-3.0-only
//
// What a cache partition (cache_partition.h) keeps on ANGLE's Direct3D 11
// backend: one object of each type it names, each made at its first use and
// kept for the contexts that name the partition, such as the blitter and
// clearer whose shaders, made at their first use, a page could otherwise time
// from another BrowserContext's work. A device reset lets them all go with
// the device they were made on, and the next use makes each again. Kept in
// context_partitions.h's ContextPartitions, which gives each partition its
// own, and generic over the objects' types, so that native tests check the
// lifetimes with objects of their own.
#ifndef XRIO_GPU_LAZY_DEVICE_OBJECTS_H_
#define XRIO_GPU_LAZY_DEVICE_OBJECTS_H_

#include <memory>
#include <tuple>
#include <utility>

namespace xrio {

// One object of each of `Objects`, made at its first use. Not thread-safe:
// its users reach it under the lock the device's contexts already share.
template <typename... Objects>
class LazyDeviceObjects {
 public:
  LazyDeviceObjects() = default;
  LazyDeviceObjects(const LazyDeviceObjects&) = delete;
  LazyDeviceObjects& operator=(const LazyDeviceObjects&) = delete;

  // The object of type `Object`, made now from `arguments` where there is
  // none, since the first use or the last ReleaseDeviceResources().
  template <typename Object, typename... Arguments>
  Object* Get(Arguments&&... arguments) {
    std::unique_ptr<Object>& object =
        std::get<std::unique_ptr<Object>>(objects_);
    if (!object) {
      object = std::make_unique<Object>(std::forward<Arguments>(arguments)...);
    }
    return object.get();
  }

  // Lets every object go, as the device they were made on goes.
  void ReleaseDeviceResources() {
    (std::get<std::unique_ptr<Objects>>(objects_).reset(), ...);
  }

 private:
  std::tuple<std::unique_ptr<Objects>...> objects_;
};

}  // namespace xrio

#endif  // XRIO_GPU_LAZY_DEVICE_OBJECTS_H_
