// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests, whose test suite sets up GL as a headless
// launch's GPU process has it: ANGLE on SwiftShader. These tests run an
// in-process GPU service without Skia, as in that launch, with a WebGPU
// client and GL clients of it, as a renderer has, and a WebGPU device on
// SwiftShader's CPU adapter.
#include "xrio/renderer/webgpu_canvas_readback.h"

#include <array>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/test/bind.h"
#include "base/test/task_environment.h"
#include "base/test/test_simple_task_runner.h"
#include "base/test/test_timeouts.h"
#include "base/threading/platform_thread.h"
#include "base/time/time.h"
#include "build/build_config.h"
#include "components/viz/test/test_gpu_service_holder.h"
#include "gpu/GLES2/gl2extchromium.h"
#include "gpu/command_buffer/client/gles2_implementation.h"
#include "gpu/command_buffer/client/webgpu_implementation.h"
#include "gpu/command_buffer/common/capabilities.h"
#include "gpu/command_buffer/service/webgpu_decoder.h"
#include "gpu/config/gpu_feature_info.h"
#include "gpu/config/gpu_preferences.h"
#include "gpu/ipc/gl_in_process_context.h"
#include "gpu/ipc/in_process_command_buffer.h"
#include "gpu/ipc/webgpu_in_process_context.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/platform/web_graphics_context_3d_provider.h"
#include "third_party/skia/include/core/SkColorSpace.h"
#include "third_party/skia/include/core/SkPixmap.h"
#include "ui/gl/gl_implementation.h"

#if BUILDFLAG(IS_WIN)
#include "ui/gl/gl_angle_util_win.h"
#endif

namespace xrio {
namespace {

constexpr uint32_t kSize = 2;

// Four texels, from the top left: blue, green, red and yellow, each channel
// 0x66 with alpha 0x66, as a premultiplied canvas holds them.
constexpr std::array<uint8_t, 16> kRgba = {
    0, 0, 0x66, 0x66, 0, 0x66, 0, 0x66, 0x66, 0, 0, 0x66, 0x66, 0x66, 0, 0x66,
};

// The same texels in another channel order or type.
std::vector<uint8_t> Bgra(const std::array<uint8_t, 16>& rgba) {
  std::vector<uint8_t> bgra(rgba.begin(), rgba.end());
  for (size_t i = 0; i < bgra.size(); i += 4) {
    std::swap(bgra[i], bgra[i + 2]);
  }
  return bgra;
}

// Half floats of the texels, whose channels are 0 or 0x66, which is 0.4.
std::vector<uint16_t> Halves(const std::array<uint8_t, 16>& rgba) {
  std::vector<uint16_t> halves;
  for (const uint8_t channel : rgba) {
    halves.push_back(channel ? 0x3666 : 0);
  }
  return halves;
}

// The texels of an 8-bit image, in RGBA order.
std::vector<uint8_t> Texels(const SkImage& image) {
  std::vector<uint8_t> texels(image.width() * image.height() * 4);
  const SkImageInfo info =
      SkImageInfo::Make(image.width(), image.height(), kRGBA_8888_SkColorType,
                        image.alphaType(), image.refColorSpace());
  EXPECT_TRUE(image.readPixels(info, texels.data(), image.width() * 4, 0, 0));
  return texels;
}

void KeepError(const wgpu::Device&,
               wgpu::ErrorType,
               wgpu::StringView message,
               std::vector<std::string>* errors) {
  errors->emplace_back(std::string_view(message));
}

// A renderer's GL context, as the readback gets it from Blink.
class GlContextProvider : public blink::WebGraphicsContext3DProvider {
 public:
  explicit GlContextProvider(std::unique_ptr<gpu::GLInProcessContext> context)
      : context_(std::move(context)) {}

  gpu::InterfaceBase* InterfaceBase() override {
    return context_->GetImplementation();
  }
  gpu::gles2::GLES2Interface* ContextGL() override {
    return context_->GetImplementation();
  }
  gpu::raster::RasterInterface* RasterInterface() override { return nullptr; }
  gpu::webgpu::WebGPUInterface* WebGPUInterface() override { return nullptr; }
  gpu::ContextSupport* ContextSupport() override {
    return context_->GetImplementation();
  }
  // As Chrome's provider answers for a GL context, which has no raster
  // interface to ask.
  bool IsContextLost() override { return false; }
  bool BindToCurrentSequence() override { return true; }
  const gpu::Capabilities& GetCapabilities() const override {
    return capabilities_;
  }
  const gpu::GpuFeatureInfo& GetGpuFeatureInfo() const override {
    return feature_info_;
  }
  const blink::WebglPreferences& GetWebglPreferences() const override {
    return preferences_;
  }
  void SetLostContextCallback(base::RepeatingClosure) override {}
  void SetErrorMessageCallback(
      base::RepeatingCallback<void(const char*, int32_t)>) override {}
  cc::ImageDecodeCache* ImageDecodeCache(SkColorType) override {
    return nullptr;
  }
  gpu::SharedImageInterface* SharedImageInterface() override {
    return context_->GetSharedImageInterface();
  }
  viz::RasterContextProvider* RasterContextProvider() const override {
    return nullptr;
  }

 private:
  const std::unique_ptr<gpu::GLInProcessContext> context_;
  const gpu::Capabilities capabilities_;
  const gpu::GpuFeatureInfo feature_info_;
  const blink::WebglPreferences preferences_;
};

class WebGpuCanvasReadbackTest : public testing::Test {
 protected:
  void SetUp() override {
#if BUILDFLAG(IS_WIN)
    // On Windows the WebGPU decoder takes its adapter by the LUID of ANGLE's
    // Direct3D 11 device (CreatePreferredAdapter), and where ANGLE has none,
    // as on SwiftShader, it gives no adapter before it lists any, SwiftShader's
    // included. Chrome on Windows then offers no WebGPU over this GL; elsewhere
    // a missing adapter is a failure.
    if (!gl::QueryD3D11DeviceObjectFromANGLE()) {
      GTEST_SKIP() << "Chrome on Windows gives WebGPU no adapter where ANGLE "
                      "has no Direct3D 11 device, as on SwiftShader";
    }
#endif
    ASSERT_EQ(gl::GetANGLEImplementation(),
              gl::ANGLEImplementation::kSwiftShader);
    gpu::GpuPreferences preferences;
    preferences.enable_webgpu = true;
    preferences.use_passthrough_cmd_decoder = true;
    preferences.gr_context_type = gpu::GrContextType::kNone;
    // SwiftShader's CPU adapter, which Chrome otherwise refuses.
    preferences.enable_unsafe_webgpu = true;
    preferences.disabled_dawn_features_list = {"adapter_blocklist"};
    gpu_service_ = std::make_unique<viz::TestGpuServiceHolder>(preferences);

    webgpu_context_ = std::make_unique<gpu::WebGPUInProcessContext>();
    ASSERT_EQ(webgpu_context_->Initialize(gpu_service_->task_executor()),
              gpu::ContextResult::kSuccess);
    gl_context_ = CreateGlContext();
    ASSERT_TRUE(gl_context_);

    wgpu::Instance instance(webgpu()->GetAPIChannel()->GetWGPUInstance());
    wgpu::RequestAdapterOptions adapter_options;
    adapter_options.forceFallbackAdapter = true;
    wgpu::Adapter adapter;
    bool done = false;
    instance.RequestAdapter(&adapter_options,
                            wgpu::CallbackMode::AllowSpontaneous,
                            [&](wgpu::RequestAdapterStatus,
                                wgpu::Adapter result, wgpu::StringView) {
                              adapter = std::move(result);
                              done = true;
                            });
    WaitFor(done, "the adapter request");
    ASSERT_TRUE(adapter);

    // The GPU service gives every device the internal usages the canvas
    // copies use.
    wgpu::DeviceDescriptor device_descriptor;
    device_descriptor.SetUncapturedErrorCallback(&KeepError, &device_errors_);
    std::string device_error;
    done = false;
    adapter.RequestDevice(&device_descriptor,
                          wgpu::CallbackMode::AllowSpontaneous,
                          [&](wgpu::RequestDeviceStatus, wgpu::Device result,
                              wgpu::StringView message) {
                            device_ = std::move(result);
                            device_error = std::string_view(message);
                            done = true;
                          });
    WaitFor(done, "the device request");
    ASSERT_TRUE(device_) << device_error;
  }

  void TearDown() override {
    device_ = nullptr;
    gl_context_.reset();
    webgpu_context_.reset();
    gpu_service_.reset();
  }

  gpu::webgpu::WebGPUInterface* webgpu() {
    return webgpu_context_->GetImplementation();
  }
  gpu::SharedImageInterface* shared_images() {
    return webgpu_context_->GetCommandBufferForTest()
        ->GetSharedImageInterface();
  }

  std::unique_ptr<gpu::GLInProcessContext> CreateGlContext() {
    auto context = std::make_unique<gpu::GLInProcessContext>();
    if (context->Initialize(gpu_service_->task_executor()) !=
        gpu::ContextResult::kSuccess) {
      return nullptr;
    }
    return context;
  }

  // Runs the client's and the GPU service's pending work until `done`, as
  // WebGPU's own in-process tests do, and fails naming `what` if that takes
  // longer than an action may.
  void WaitFor(const bool& done, const char* what) {
    webgpu()->FlushCommands();
    const base::TimeTicks deadline =
        base::TimeTicks::Now() + TestTimeouts::action_timeout();
    while (!done) {
      if (base::TimeTicks::Now() > deadline) {
        ADD_FAILURE() << what << " never completed";
        return;
      }
      base::PlatformThread::Sleep(TestTimeouts::tiny_timeout());
      webgpu_context_->GetTaskRunner()->RunPendingTasks();
      gpu_service_->ScheduleGpuMainTask(base::BindOnce(
          [](gpu::webgpu::WebGPUDecoder* decoder) {
            if (decoder->HasPollingWork()) {
              decoder->PerformPollingWork();
            }
          },
          webgpu_context_->GetCommandBufferForTest()
              ->GetWebGPUDecoderForTest()));
    }
  }

  // A canvas texture of `format` holding `texels`, with the usages Blink
  // gives a canvas's texture.
  wgpu::Texture CreateTexture(wgpu::TextureFormat format,
                              const void* texels,
                              size_t bytes_per_texel) {
    const wgpu::TextureDescriptor descriptor = {
        .usage = wgpu::TextureUsage::RenderAttachment |
                 wgpu::TextureUsage::CopySrc | wgpu::TextureUsage::CopyDst |
                 wgpu::TextureUsage::TextureBinding,
        .size = {kSize, kSize},
        .format = format,
    };
    wgpu::Texture texture = device_.CreateTexture(&descriptor);
    Write(texture, texels, bytes_per_texel);
    return texture;
  }

  void Write(const wgpu::Texture& texture,
             const void* texels,
             size_t bytes_per_texel) {
    const wgpu::TexelCopyTextureInfo destination = {.texture = texture};
    const wgpu::TexelCopyBufferLayout layout = {
        .bytesPerRow = static_cast<uint32_t>(kSize * bytes_per_texel),
        .rowsPerImage = kSize,
    };
    const wgpu::Extent3D size = {kSize, kSize};
    device_.GetQueue().WriteTexture(
        &destination, texels, kSize * kSize * bytes_per_texel, &layout, &size);
  }

  // Loses `gl`'s context, and delivers the loss to its client, as the GPU
  // process's notice delivers it to a renderer.
  void Lose(gpu::gles2::GLES2Interface* gl) {
    gl->LoseContextCHROMIUM(GL_GUILTY_CONTEXT_RESET_ARB,
                            GL_INNOCENT_CONTEXT_RESET_ARB);
    gl->Finish();
    task_environment_.RunUntilIdle();
    ASSERT_NE(gl->GetGraphicsResetStatusKHR(),
              static_cast<GLenum>(GL_NO_ERROR));
  }

  sk_sp<SkImage> Read(const wgpu::Texture& texture,
                      viz::SharedImageFormat format,
                      SkAlphaType alpha_type = kPremul_SkAlphaType) {
    return ReadWebGpuCanvasTexture(
        webgpu(), shared_images(), device_, texture,
        {format, alpha_type, gfx::ColorSpace::CreateSRGB()},
        gl_context_->GetImplementation());
  }

  // Runs the device's queue to the end, so that the errors its work raised
  // have reached `device_errors_`.
  void FinishQueue() {
    bool done = false;
    device_.GetQueue().OnSubmittedWorkDone(
        wgpu::CallbackMode::AllowSpontaneous,
        [&](wgpu::QueueWorkDoneStatus, wgpu::StringView) { done = true; });
    WaitFor(done, "the queue");
  }

  base::test::TaskEnvironment task_environment_;
  std::unique_ptr<viz::TestGpuServiceHolder> gpu_service_;
  std::unique_ptr<gpu::WebGPUInProcessContext> webgpu_context_;
  std::unique_ptr<gpu::GLInProcessContext> gl_context_;
  wgpu::Device device_;
  std::vector<std::string> device_errors_;
};

TEST_F(WebGpuCanvasReadbackTest, ReadsAnRgbaCanvas) {
  const wgpu::Texture texture =
      CreateTexture(wgpu::TextureFormat::RGBA8Unorm, kRgba.data(), 4);
  const sk_sp<SkImage> image =
      Read(texture, viz::SinglePlaneFormat::kRGBA_8888);
  ASSERT_TRUE(image);
  EXPECT_EQ(image->colorType(), kRGBA_8888_SkColorType);
  EXPECT_EQ(image->alphaType(), kPremul_SkAlphaType);
  EXPECT_TRUE(image->colorSpace()->isSRGB());
  EXPECT_FALSE(image->isTextureBacked());
  EXPECT_EQ(Texels(*image), std::vector<uint8_t>(kRgba.begin(), kRgba.end()));
}

// A bgra8unorm canvas's texture is copied into RGBA, as Chrome's is on Linux.
TEST_F(WebGpuCanvasReadbackTest, ConvertsABgraCanvas) {
  const std::vector<uint8_t> bgra = Bgra(kRgba);
  const wgpu::Texture texture =
      CreateTexture(wgpu::TextureFormat::BGRA8Unorm, bgra.data(), 4);
  const sk_sp<SkImage> image =
      Read(texture, viz::SinglePlaneFormat::kBGRA_8888);
  ASSERT_TRUE(image);
  EXPECT_EQ(image->colorType(), kRGBA_8888_SkColorType);
  EXPECT_EQ(Texels(*image), std::vector<uint8_t>(kRgba.begin(), kRgba.end()));
}

// An rgba16float canvas keeps its half floats, as Chrome's snapshot does.
TEST_F(WebGpuCanvasReadbackTest, KeepsAHalfFloatCanvasHalfFloat) {
  const std::vector<uint16_t> halves = Halves(kRgba);
  const wgpu::Texture texture =
      CreateTexture(wgpu::TextureFormat::RGBA16Float, halves.data(), 8);
  const sk_sp<SkImage> image = Read(texture, viz::SinglePlaneFormat::kRGBA_F16);
  ASSERT_TRUE(image);
  ASSERT_EQ(image->colorType(), kRGBA_F16_SkColorType);
  SkPixmap pixmap;
  ASSERT_TRUE(image->peekPixels(&pixmap));
  // SAFETY: the image holds its 4 texels' 16 half floats.
  const auto read = UNSAFE_BUFFERS(
      base::span(static_cast<const uint16_t*>(pixmap.addr()), halves.size()));
  EXPECT_EQ(std::vector<uint16_t>(read.begin(), read.end()), halves);
}

// An opaque canvas's alpha is made 1, whatever its texture holds.
TEST_F(WebGpuCanvasReadbackTest, MakesAnOpaqueCanvasAlphaOne) {
  const wgpu::Texture texture =
      CreateTexture(wgpu::TextureFormat::RGBA8Unorm, kRgba.data(), 4);
  const sk_sp<SkImage> image =
      Read(texture, viz::SinglePlaneFormat::kRGBA_8888, kOpaque_SkAlphaType);
  ASSERT_TRUE(image);
  EXPECT_EQ(image->alphaType(), kOpaque_SkAlphaType);
  std::vector<uint8_t> opaque(kRgba.begin(), kRgba.end());
  for (size_t i = 3; i < opaque.size(); i += 4) {
    opaque[i] = 0xff;
  }
  EXPECT_EQ(Texels(*image), opaque);
}

// Each read copies the texture afresh, so a read after the texture changes
// shows its new texels.
TEST_F(WebGpuCanvasReadbackTest, ReadsTheTexelsTheTextureHoldsWhenRead) {
  const wgpu::Texture texture =
      CreateTexture(wgpu::TextureFormat::RGBA8Unorm, kRgba.data(), 4);
  ASSERT_TRUE(Read(texture, viz::SinglePlaneFormat::kRGBA_8888));
  std::array<uint8_t, 16> changed = kRgba;
  changed[0] = 0x33;
  Write(texture, changed.data(), 4);
  const sk_sp<SkImage> image =
      Read(texture, viz::SinglePlaneFormat::kRGBA_8888);
  ASSERT_TRUE(image);
  EXPECT_EQ(Texels(*image),
            std::vector<uint8_t>(changed.begin(), changed.end()));
}

// A copy that fails, as from a destroyed texture, raises no error on the
// canvas's device, which is the page's, though the same copy made by the page
// raises one.
TEST_F(WebGpuCanvasReadbackTest, RaisesNoErrorOnTheCanvasDevice) {
  wgpu::Texture texture =
      CreateTexture(wgpu::TextureFormat::RGBA8Unorm, kRgba.data(), 4);
  texture.Destroy();
  Read(texture, viz::SinglePlaneFormat::kRGBA_8888);
  FinishQueue();
  EXPECT_EQ(device_errors_, std::vector<std::string>());

  const wgpu::Texture destination =
      CreateTexture(wgpu::TextureFormat::RGBA8Unorm, kRgba.data(), 4);
  const wgpu::TexelCopyTextureInfo source_info = {.texture = texture};
  const wgpu::TexelCopyTextureInfo destination_info = {.texture = destination};
  const wgpu::Extent3D size = {kSize, kSize};
  wgpu::CommandEncoder encoder = device_.CreateCommandEncoder();
  encoder.CopyTextureToTexture(&source_info, &destination_info, &size);
  const wgpu::CommandBuffer commands = encoder.Finish();
  device_.GetQueue().Submit(1, &commands);
  FinishQueue();
  EXPECT_EQ(device_errors_.size(), 1u);
}

// A lost GL context reads nothing, and the canvas's device keeps working.
TEST_F(WebGpuCanvasReadbackTest, ReadsNothingWithALostGlContext) {
  const wgpu::Texture texture =
      CreateTexture(wgpu::TextureFormat::RGBA8Unorm, kRgba.data(), 4);
  Lose(gl_context_->GetImplementation());
  EXPECT_FALSE(Read(texture, viz::SinglePlaneFormat::kRGBA_8888));

  gl_context_ = CreateGlContext();
  ASSERT_TRUE(gl_context_);
  const sk_sp<SkImage> image =
      Read(texture, viz::SinglePlaneFormat::kRGBA_8888);
  ASSERT_TRUE(image);
  EXPECT_EQ(Texels(*image), std::vector<uint8_t>(kRgba.begin(), kRgba.end()));
}

// The reader makes its GL context when first needed, keeps it, and makes
// another once it is lost, though the provider never says it is lost.
TEST_F(WebGpuCanvasReadbackTest, MakesItsGlContextAgainOnceLost) {
  const wgpu::Texture texture =
      CreateTexture(wgpu::TextureFormat::RGBA8Unorm, kRgba.data(), 4);
  std::vector<gpu::gles2::GLES2Interface*> made;
  WebGpuCanvasReadback readback(base::BindLambdaForTesting(
      [&]() -> std::unique_ptr<blink::WebGraphicsContext3DProvider> {
        auto provider = std::make_unique<GlContextProvider>(CreateGlContext());
        made.push_back(provider->ContextGL());
        return provider;
      }));
  const WebGpuCanvasImageInfo image_info = {viz::SinglePlaneFormat::kRGBA_8888,
                                            kPremul_SkAlphaType,
                                            gfx::ColorSpace::CreateSRGB()};
  EXPECT_TRUE(
      readback.Read(webgpu(), shared_images(), device_, texture, image_info));
  EXPECT_TRUE(
      readback.Read(webgpu(), shared_images(), device_, texture, image_info));
  ASSERT_EQ(made.size(), 1u);

  Lose(made[0]);
  const sk_sp<SkImage> image =
      readback.Read(webgpu(), shared_images(), device_, texture, image_info);
  ASSERT_EQ(made.size(), 2u);
  ASSERT_TRUE(image);
  EXPECT_EQ(Texels(*image), std::vector<uint8_t>(kRgba.begin(), kRgba.end()));
}

}  // namespace
}  // namespace xrio
