// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests, whose test suite sets up GL as a headless
// launch's GPU process has it: ANGLE on SwiftShader. These tests run the GPU
// service's own shared image factory, backings and representations, with a
// Dawn device on SwiftShader's CPU adapter.
#include "xrio/gpu/webgpu_on_software_gl.h"

#include <algorithm>
#include <array>
#include <cstdint>
#include <memory>

#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/debug/dump_without_crashing.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/scoped_refptr.h"
#include "base/test/task_environment.h"
#include "base/threading/platform_thread.h"
#include "base/time/time.h"
#include "components/viz/common/resources/shared_image_format.h"
#include "gpu/command_buffer/common/mailbox.h"
#include "gpu/command_buffer/common/shared_image_info.h"
#include "gpu/command_buffer/common/shared_image_usage.h"
#include "gpu/command_buffer/service/dawn_context_provider.h"
#include "gpu/command_buffer/service/shared_context_state.h"
#include "gpu/command_buffer/service/shared_image/shared_image_factory.h"
#include "gpu/command_buffer/service/shared_image/shared_image_manager.h"
#include "gpu/command_buffer/service/shared_image/shared_image_representation.h"
#include "gpu/config/gpu_driver_bug_workarounds.h"
#include "gpu/config/gpu_feature_info.h"
#include "gpu/config/gpu_finch_features.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/dawn/include/dawn/dawn_proc.h"
#include "third_party/dawn/include/dawn/native/DawnNative.h"
#include "third_party/dawn/include/dawn/webgpu_cpp.h"
#include "ui/gfx/color_space.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gl/gl_context.h"
#include "ui/gl/gl_implementation.h"
#include "ui/gl/gl_share_group.h"
#include "ui/gl/gl_surface.h"
#include "ui/gl/gl_utils.h"
#include "ui/gl/init/gl_factory.h"

namespace xrio {
namespace {

// The usages Blink asks of a WebGPU canvas's swap chain.
constexpr gpu::SharedImageUsageSet kSwapChainUsage =
    gpu::SHARED_IMAGE_USAGE_WEBGPU_READ | gpu::SHARED_IMAGE_USAGE_WEBGPU_WRITE |
    gpu::SHARED_IMAGE_USAGE_WEBGPU_SWAP_CHAIN_TEXTURE |
    gpu::SHARED_IMAGE_USAGE_GLES2_READ | gpu::SHARED_IMAGE_USAGE_RASTER_READ |
    gpu::SHARED_IMAGE_USAGE_DISPLAY_READ;

constexpr gfx::Size kSize(4, 2);
// A texel whose channels all differ, so a swap of any two shows.
constexpr std::array<uint8_t, 4> kTexel = {255, 64, 0, 255};

int g_dumps = 0;
void CountDump() {
  ++g_dumps;
}

class WebGpuOnSoftwareGlTest : public testing::Test {
 protected:
  void SetUp() override {
    ASSERT_EQ(gl::GetANGLEImplementation(),
              gl::ANGLEImplementation::kSwiftShader);
    dawnProcSetProcs(&dawn::native::GetProcs());
    preferences_.use_passthrough_cmd_decoder = true;
    preferences_.gr_context_type = gpu::GrContextType::kNone;

    surface_ = gl::init::CreateOffscreenGLSurface(gl::GetDefaultDisplayEGL(),
                                                  gfx::Size());
    ASSERT_TRUE(surface_);
    context_ = gl::init::CreateGLContext(nullptr, surface_.get(),
                                         gl::GLContextAttribs());
    ASSERT_TRUE(context_);
    ASSERT_TRUE(context_->MakeCurrent(surface_.get()));
    context_state_ = base::MakeRefCounted<gpu::SharedContextState>(
        base::MakeRefCounted<gl::GLShareGroup>(), surface_, context_,
        /*use_virtualized_gl_contexts=*/false, base::DoNothing(),
        gpu::GrContextType::kNone);
    ASSERT_TRUE(context_state_->InitializeGL(preferences_, workarounds_,
                                             gpu::GpuFeatureInfo()));
    ASSERT_TRUE(context_state_->InitializeSkia(preferences_, workarounds_));

    factory_ = std::make_unique<gpu::SharedImageFactory>(
        preferences_, workarounds_, gpu::GpuFeatureInfo(), context_state_.get(),
        &manager_, /*memory_tracker=*/nullptr,
        /*is_for_display_compositor=*/false);
    // Chromium's Dawn context provider reads Graphite's parameters, which
    // tests set to their defaults.
    features::InitSkiaGraphiteDefaultParamsForTesting();
    dawn_ = gpu::DawnContextProvider::CreateWithBackend(
        wgpu::BackendType::Vulkan, /*force_fallback_adapter=*/true,
        preferences_, gpu::GpuFeatureInfo());
    ASSERT_TRUE(dawn_);

    // A context of another of the GPU service's clients, such as a page's
    // WebGL context, which may be current when WebGPU's commands run.
    other_context_ = gl::init::CreateGLContext(nullptr, surface_.get(),
                                               gl::GLContextAttribs());
    ASSERT_TRUE(other_context_);

    base::debug::ResetDumpWithoutCrashingThrottlingForTesting();
    g_dumps = 0;
    base::debug::SetDumpWithoutCrashingFunction(&CountDump);
  }

  void TearDown() override {
    base::debug::SetDumpWithoutCrashingFunction(nullptr);
    if (factory_) {
      factory_->DestroyAllSharedImages(!context_state_->context_lost());
      factory_.reset();
    }
  }

  // Creates the swap chain's shared image, as the GPU service does for a
  // WebGPU canvas.
  bool CreateSwapChain(const gpu::Mailbox& mailbox,
                       viz::SharedImageFormat format,
                       gpu::SharedImageUsageSet usage = kSwapChainUsage) {
    return factory_->CreateSharedImage(
        mailbox,
        gpu::SharedImageInfo(format, kSize, gfx::ColorSpace::CreateSRGB(),
                             usage, "WebGpuOnSoftwareGlTest"),
        gpu::kNullSurfaceHandle);
  }

  std::unique_ptr<gpu::DawnImageRepresentation> ProduceDawn(
      const gpu::Mailbox& mailbox) {
    return representations_.ProduceDawn(mailbox, dawn_->GetDevice(),
                                        wgpu::BackendType::Vulkan, {},
                                        context_state_);
  }

  void MakeOtherContextCurrent() {
    ASSERT_TRUE(other_context_->MakeCurrent(surface_.get()));
  }

  // Reads the first texel of `texture` through Dawn.
  std::array<uint8_t, 4> ReadTexel(const wgpu::Texture& texture) {
    wgpu::Device device = dawn_->GetDevice();
    wgpu::BufferDescriptor descriptor = {
        .usage = wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::MapRead,
        .size = 4};
    wgpu::Buffer buffer = device.CreateBuffer(&descriptor);
    wgpu::CommandEncoder encoder = device.CreateCommandEncoder();
    wgpu::TexelCopyTextureInfo source = {.texture = texture};
    wgpu::TexelCopyBufferInfo destination = {.layout = {.bytesPerRow = 256},
                                             .buffer = buffer};
    wgpu::Extent3D extent = {1, 1, 1};
    encoder.CopyTextureToBuffer(&source, &destination, &extent);
    wgpu::CommandBuffer commands = encoder.Finish();
    device.GetQueue().Submit(1, &commands);
    bool mapped = false;
    buffer.MapAsync(wgpu::MapMode::Read, 0, 4,
                    wgpu::CallbackMode::AllowProcessEvents,
                    [&mapped](wgpu::MapAsyncStatus status, wgpu::StringView) {
                      mapped = status == wgpu::MapAsyncStatus::Success;
                    });
    for (int i = 0; !mapped && i < 10000; ++i) {
      dawn_->GetInstance().ProcessEvents();
      base::PlatformThread::Sleep(base::Milliseconds(1));
    }
    std::array<uint8_t, 4> texel = {};
    if (!mapped) {
      ADD_FAILURE() << "the readback never mapped";
      return texel;
    }
    // SAFETY: Dawn maps the 4 bytes asked for.
    const auto bytes = UNSAFE_BUFFERS(base::span(
        static_cast<const uint8_t*>(buffer.GetConstMappedRange(0, 4)), 4u));
    std::ranges::copy(bytes, texel.begin());
    buffer.Unmap();
    return texel;
  }

  void WriteTexel(const wgpu::Texture& texture,
                  const std::array<uint8_t, 4>& texel) {
    wgpu::TexelCopyTextureInfo destination = {.texture = texture};
    wgpu::TexelCopyBufferLayout layout = {.bytesPerRow = 4};
    wgpu::Extent3D extent = {1, 1, 1};
    dawn_->GetDevice().GetQueue().WriteTexture(&destination, texel.data(), 4,
                                               &layout, &extent);
  }

  // Dawn's platform posts its work to the thread pool.
  base::test::TaskEnvironment task_environment_;
  gpu::GpuPreferences preferences_;
  gpu::GpuDriverBugWorkarounds workarounds_;
  scoped_refptr<gl::GLSurface> surface_;
  scoped_refptr<gl::GLContext> context_;
  scoped_refptr<gl::GLContext> other_context_;
  scoped_refptr<gpu::SharedContextState> context_state_;
  gpu::SharedImageManager manager_{/*thread_safe=*/false};
  gpu::SharedImageRepresentationFactory representations_{&manager_, nullptr};
  std::unique_ptr<gpu::SharedImageFactory> factory_;
  std::unique_ptr<gpu::DawnContextProvider> dawn_;
};

TEST_F(WebGpuOnSoftwareGlTest, HoldsOnlyWithoutSkia) {
  EXPECT_TRUE(IsWebGpuOnSoftwareGl(gpu::GrContextType::kNone));
  EXPECT_FALSE(IsWebGpuOnSoftwareGl(gpu::GrContextType::kGL));
  EXPECT_FALSE(IsWebGpuOnSoftwareGl(gpu::GrContextType::kVulkan));
}

// Each format a WebGPU canvas's swap chain can have, bgra8unorm's included,
// which Blink swaps in RGBA, and with the storage usage a canvas configured
// for STORAGE_BINDING adds.
TEST_F(WebGpuOnSoftwareGlTest, BacksEveryCanvasSwapChain) {
  for (const viz::SharedImageFormat format :
       {viz::SinglePlaneFormat::kRGBA_8888,
        viz::SinglePlaneFormat::kRGBA_F16}) {
    for (const gpu::SharedImageUsageSet usage :
         {kSwapChainUsage,
          kSwapChainUsage | gpu::SHARED_IMAGE_USAGE_WEBGPU_STORAGE_TEXTURE}) {
      const gpu::Mailbox mailbox = gpu::Mailbox::Generate();
      EXPECT_TRUE(CreateSwapChain(mailbox, format, usage)) << format.ToString();
      EXPECT_TRUE(ProduceDawn(mailbox)) << format.ToString();
    }
  }
}

// The backing copies a Dawn texture through the shared GL context, whichever
// context was current when access began and ends.
TEST_F(WebGpuOnSoftwareGlTest, CopiesThroughTheSharedContext) {
  const gpu::Mailbox mailbox = gpu::Mailbox::Generate();
  ASSERT_TRUE(CreateSwapChain(mailbox, viz::SinglePlaneFormat::kRGBA_8888));
  auto representation = ProduceDawn(mailbox);
  ASSERT_TRUE(representation);

  MakeOtherContextCurrent();
  auto access = representation->BeginScopedAccess(
      wgpu::TextureUsage::CopyDst,
      gpu::SharedImageRepresentation::AllowUnclearedAccess::kYes);
  ASSERT_TRUE(access);
  EXPECT_TRUE(context_->IsCurrent(nullptr));
  EXPECT_FALSE(other_context_->IsCurrent(nullptr));
  WriteTexel(access->texture(), kTexel);
  MakeOtherContextCurrent();
  access.reset();
  EXPECT_TRUE(context_->IsCurrent(nullptr));
  EXPECT_FALSE(other_context_->IsCurrent(nullptr));
  EXPECT_TRUE(representation->IsCleared());

  // A later access starts from what the backing holds.
  MakeOtherContextCurrent();
  access = representation->BeginScopedAccess(
      wgpu::TextureUsage::CopySrc,
      gpu::SharedImageRepresentation::AllowUnclearedAccess::kNo);
  ASSERT_TRUE(access);
  EXPECT_EQ(ReadTexel(access->texture()), kTexel);
}

// Once the shared context is lost, the backing copies nothing, so no GL call
// reaches whichever context is current.
TEST_F(WebGpuOnSoftwareGlTest, CopiesNothingOnceTheSharedContextIsLost) {
  const gpu::Mailbox mailbox = gpu::Mailbox::Generate();
  ASSERT_TRUE(CreateSwapChain(mailbox, viz::SinglePlaneFormat::kRGBA_8888));
  auto representation = ProduceDawn(mailbox);
  ASSERT_TRUE(representation);
  auto access = representation->BeginScopedAccess(
      wgpu::TextureUsage::CopyDst,
      gpu::SharedImageRepresentation::AllowUnclearedAccess::kYes);
  ASSERT_TRUE(access);
  WriteTexel(access->texture(), kTexel);

  context_state_->MarkContextLost();
  MakeOtherContextCurrent();
  access.reset();
  EXPECT_TRUE(other_context_->IsCurrent(surface_.get()));
  EXPECT_FALSE(representation->IsCleared());
  EXPECT_FALSE(representation->BeginScopedAccess(
      wgpu::TextureUsage::CopyDst,
      gpu::SharedImageRepresentation::AllowUnclearedAccess::kYes));
  EXPECT_TRUE(other_context_->IsCurrent(surface_.get()));
}

// Chromium dumps the GPU process the first time a GL texture is copied for
// Dawn, to learn whether that path is used. Over software GL it is the path
// by design, so a dump would tell nothing, and asking for one stops the GPU
// process while Crashpad's handler reads it, though the handler writes none.
TEST_F(WebGpuOnSoftwareGlTest, WritesNoMinidumpForTheCopies) {
  const gpu::Mailbox mailbox = gpu::Mailbox::Generate();
  ASSERT_TRUE(CreateSwapChain(mailbox, viz::SinglePlaneFormat::kRGBA_8888));
  ASSERT_TRUE(ProduceDawn(mailbox));
  EXPECT_EQ(g_dumps, 0);
}

}  // namespace
}  // namespace xrio
