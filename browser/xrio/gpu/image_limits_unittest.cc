// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/gpu/image_limits.h"

#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

// A host whose images are half the size of Direct3D 11's.
constexpr ImageLimits kHost = {.texture_size = 8192,
                               .cube_map_size = 8192,
                               .renderbuffer_size = 8192,
                               .texture_3d_size = 1024,
                               .array_layers = 256};
constexpr ImageLimits kDirect3D11 = {.texture_size = 16384,
                                     .cube_map_size = 16384,
                                     .renderbuffer_size = 16384,
                                     .texture_3d_size = 2048,
                                     .array_layers = 2048};

bool Fails(GLenum target,
           GLint level,
           GLsizei width,
           GLsizei height,
           GLsizei depth = 1,
           GLsizei samples = 0) {
  return MustFailAsOutOfMemory(kHost, kDirect3D11, target, level, width, height,
                               depth, samples);
}

TEST(ImageLimitsTest, FailsOnlyImagesAGpuCouldRunOutOfMemoryOn) {
  // Images the host holds, and images no presented limit accepts.
  EXPECT_FALSE(Fails(GL_TEXTURE_2D, 0, 8192, 8192));
  EXPECT_FALSE(Fails(GL_TEXTURE_2D, 0, 16385, 16384));
  // Beyond the host, but too small for a GPU to run out of memory on.
  EXPECT_FALSE(Fails(GL_TEXTURE_2D, 0, 16384, 1));
  EXPECT_FALSE(Fails(GL_RENDERBUFFER, 0, 16384, 4095));
  // As large as the host's largest image, or larger.
  EXPECT_TRUE(Fails(GL_TEXTURE_2D, 0, 16384, 4096));
  EXPECT_TRUE(Fails(GL_RENDERBUFFER, 0, 16384, 16384));
  EXPECT_TRUE(Fails(GL_RENDERBUFFER, 0, 16384, 1024, 1, 4));
}

TEST(ImageLimitsTest, TakesEachLevelAtItsOwnSize) {
  EXPECT_FALSE(Fails(GL_TEXTURE_2D, 1, 4096, 4096));
  EXPECT_FALSE(Fails(GL_TEXTURE_2D, 1, 8192, 1));
  EXPECT_TRUE(Fails(GL_TEXTURE_2D, 1, 8192, 8192));
  EXPECT_FALSE(Fails(GL_TEXTURE_2D, 1, 8193, 8192));
}

TEST(ImageLimitsTest, CountsEveryFaceOfACubeMap) {
  EXPECT_FALSE(Fails(GL_TEXTURE_CUBE_MAP_POSITIVE_X, 0, 8192, 8192));
  // A face beyond the host's limit is never small: six such faces hold more
  // than the host's largest image.
  EXPECT_TRUE(Fails(GL_TEXTURE_CUBE_MAP_NEGATIVE_Z, 0, 8200, 8200));
  EXPECT_TRUE(Fails(GL_TEXTURE_CUBE_MAP, 0, 8200, 8200));
  EXPECT_FALSE(Fails(GL_TEXTURE_CUBE_MAP, 0, 16385, 16385));
}

TEST(ImageLimitsTest, TakesDepthAndLayersAgainstTheirOwnLimits) {
  EXPECT_FALSE(Fails(GL_TEXTURE_2D_ARRAY, 0, 1024, 1024, 256));
  EXPECT_TRUE(Fails(GL_TEXTURE_2D_ARRAY, 0, 4096, 4096, 512));
  EXPECT_FALSE(Fails(GL_TEXTURE_2D_ARRAY, 0, 16, 16, 512));
  EXPECT_TRUE(Fails(GL_TEXTURE_3D, 0, 2048, 2048, 16));
  EXPECT_FALSE(Fails(GL_TEXTURE_3D, 0, 2048, 1, 1));
  EXPECT_FALSE(Fails(GL_TEXTURE_3D, 1, 600, 600, 1));
  EXPECT_FALSE(Fails(GL_TEXTURE_3D, 1, 1025, 1, 1));
}

TEST(ImageLimitsTest, KnowsRenderbuffersOnlyTheHostRefusesForSize) {
  // The host refuses these, and Direct3D 11 accepts them.
  EXPECT_TRUE(ExceedsOnlyHostRenderbufferSize(kHost, kDirect3D11, 16384, 1));
  EXPECT_TRUE(ExceedsOnlyHostRenderbufferSize(kHost, kDirect3D11, 1, 8193));
  // Both accept these, or both refuse them.
  EXPECT_FALSE(ExceedsOnlyHostRenderbufferSize(kHost, kDirect3D11, 8192, 8192));
  EXPECT_FALSE(ExceedsOnlyHostRenderbufferSize(kHost, kDirect3D11, 16385, 4));
  EXPECT_FALSE(ExceedsOnlyHostRenderbufferSize(kHost, kDirect3D11, 4, 16385));
}

}  // namespace
}  // namespace xrio
