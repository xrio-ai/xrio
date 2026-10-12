// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_IMAGE_LIMITS_H_
#define XRIO_GPU_IMAGE_LIMITS_H_

#include "ui/gl/gl_bindings.h"

namespace xrio {

// The largest images a GPU allocates, by kind.
struct ImageLimits {
  GLint texture_size = 0;
  GLint cube_map_size = 0;
  GLint renderbuffer_size = 0;
  GLint texture_3d_size = 0;
  GLint array_layers = 0;
};

// Whether allocating an image that the presented limits accept must fail as
// out of memory because the host cannot hold it. Only an image with at least
// as many texels as the host's largest two-dimensional one fails so: a GPU
// can run out of memory on that much, where the host holds 8192 by 8192 at
// least 64 MiB in an uncompressed format and 32 MiB in the smallest
// compressed ones, but not on a smaller image, which keeps the host's error.
bool MustFailAsOutOfMemory(const ImageLimits& host,
                           const ImageLimits& presented,
                           GLenum target,
                           GLint level,
                           GLsizei width,
                           GLsizei height,
                           GLsizei depth,
                           GLsizei samples);

// Whether a renderbuffer of this size is beyond the host's limit but within
// the presented one, so that the host refuses storage the presented GPU
// accepts.
bool ExceedsOnlyHostRenderbufferSize(const ImageLimits& host,
                                     const ImageLimits& presented,
                                     GLsizei width,
                                     GLsizei height);

}  // namespace xrio

#endif  // XRIO_GPU_IMAGE_LIMITS_H_
