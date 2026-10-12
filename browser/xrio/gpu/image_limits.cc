// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/image_limits.h"

#include <algorithm>
#include <cstdint>

namespace xrio {
namespace {

// The last level of the largest image any limit presents, 16384 texels on a
// side, beyond which no image has texels. It also keeps the shifts below
// defined.
constexpr GLint kLastLevel = 14;

// An image kind's limit on its sides at level 0, and on its depth or layers.
struct Bounds {
  GLint side = 0;
  GLint depth = 1;
};

bool IsCubeMap(GLenum target) {
  return target == GL_TEXTURE_CUBE_MAP ||
         (target >= GL_TEXTURE_CUBE_MAP_POSITIVE_X &&
          target <= GL_TEXTURE_CUBE_MAP_NEGATIVE_Z);
}

Bounds BoundsOf(const ImageLimits& limits, GLenum target, GLint level) {
  switch (target) {
    case GL_TEXTURE_2D:
      return {limits.texture_size >> level};
    case GL_RENDERBUFFER:
      return {limits.renderbuffer_size >> level};
    case GL_TEXTURE_3D:
      // A 3D texture's depth halves at each level, as its sides do.
      return {limits.texture_3d_size >> level, limits.texture_3d_size >> level};
    case GL_TEXTURE_2D_ARRAY:
      return {limits.texture_size >> level, limits.array_layers};
    default:
      return {IsCubeMap(target) ? limits.cube_map_size >> level : 0};
  }
}

}  // namespace

bool MustFailAsOutOfMemory(const ImageLimits& host,
                           const ImageLimits& presented,
                           GLenum target,
                           GLint level,
                           GLsizei width,
                           GLsizei height,
                           GLsizei depth,
                           GLsizei samples) {
  if (level < 0 || level > kLastLevel || width < 0 || height < 0 || depth < 0) {
    return false;
  }
  if (target != GL_TEXTURE_3D && target != GL_TEXTURE_2D_ARRAY) {
    depth = 1;
  }
  const auto fits = [&](const Bounds& bounds) {
    return width <= bounds.side && height <= bounds.side &&
           depth <= bounds.depth;
  };
  if (fits(BoundsOf(host, target, level)) ||
      !fits(BoundsOf(presented, target, level))) {
    return false;
  }
  const uint64_t faces = IsCubeMap(target) ? 6 : 1;
  const uint64_t texels = static_cast<uint64_t>(width) * height * depth *
                          faces * std::max(samples, 1);
  return texels >= static_cast<uint64_t>(host.texture_size) * host.texture_size;
}

bool ExceedsOnlyHostRenderbufferSize(const ImageLimits& host,
                                     const ImageLimits& presented,
                                     GLsizei width,
                                     GLsizei height) {
  return (width > host.renderbuffer_size || height > host.renderbuffer_size) &&
         width <= presented.renderbuffer_size &&
         height <= presented.renderbuffer_size;
}

}  // namespace xrio
