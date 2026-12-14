// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/renderer/webgpu_canvas_readback.h"

#include <iterator>
#include <utility>

#include "gpu/GLES2/gl2extchromium.h"
#include "gpu/command_buffer/client/client_shared_image.h"
#include "gpu/command_buffer/client/gles2_interface.h"
#include "gpu/command_buffer/client/shared_image_interface.h"
#include "gpu/command_buffer/client/webgpu_interface.h"
#include "gpu/command_buffer/common/shared_image_usage.h"
#include "gpu/command_buffer/common/webgpu_cmd_enums.h"
#include "gpu/ipc/common/surface_handle.h"
#include "third_party/blink/public/platform/web_graphics_context_3d_provider.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkColorSpace.h"
#include "third_party/skia/include/core/SkImageInfo.h"
#include "ui/gfx/geometry/size.h"

namespace xrio {
namespace {

// Copies `texture` into `image` with the canvas's device, as
// GPUCanvasContext::CopyTextureToResourceProvider copies it into Chrome's
// snapshot, and returns the sync token of the copy.
gpu::SyncToken CopyTexture(gpu::webgpu::WebGPUInterface* webgpu,
                           const wgpu::Device& device,
                           const wgpu::Texture& texture,
                           wgpu::TextureFormat image_format,
                           SkAlphaType alpha_type,
                           gpu::ClientSharedImage& image) {
  std::unique_ptr<gpu::WebGPUTextureScopedAccess> access =
      image.BeginWebGPUTextureAccess(
          webgpu, image.creation_sync_token(), device,
          wgpu::TextureDescriptor{.usage =
                                      wgpu::TextureUsage::CopyDst |
                                      wgpu::TextureUsage::RenderAttachment},
          0, gpu::webgpu::WEBGPU_MAILBOX_NONE);
  const wgpu::TexelCopyTextureInfo source = {
      .texture = texture,
      .aspect = wgpu::TextureAspect::All,
  };
  const wgpu::TexelCopyTextureInfo destination = {
      .texture = access->texture(),
      .aspect = wgpu::TextureAspect::All,
  };
  const wgpu::Extent3D size = {
      .width = texture.GetWidth(),
      .height = texture.GetHeight(),
      .depthOrArrayLayers = 1,
  };
  // The copy runs on the page's device, so an error it raises, as for a
  // texture the GPU service could not give it, would reach the page's own
  // error scopes or its uncapturederror event: the copy's own scopes keep them,
  // as a GPU's internal work raises none.
  constexpr wgpu::ErrorFilter kKeptErrors[] = {wgpu::ErrorFilter::Validation,
                                               wgpu::ErrorFilter::OutOfMemory,
                                               wgpu::ErrorFilter::Internal};
  for (const wgpu::ErrorFilter filter : kKeptErrors) {
    device.PushErrorScope(filter);
  }
  // As in Chrome's copy, an opaque canvas's alpha is made 1 and a texture of
  // another format, such as a bgra8unorm canvas's on Linux, is converted;
  // otherwise the texels are copied as they are.
  if (alpha_type == kOpaque_SkAlphaType ||
      texture.GetFormat() != image_format) {
    const wgpu::AlphaMode alpha_mode = alpha_type == kOpaque_SkAlphaType
                                           ? wgpu::AlphaMode::Opaque
                                           : wgpu::AlphaMode::Premultiplied;
    const wgpu::CopyTextureForBrowserOptions options = {
        .srcAlphaMode = alpha_mode,
        .dstAlphaMode = alpha_mode,
        .internalUsage = true,
    };
    device.GetQueue().CopyTextureForBrowser(&source, &destination, &size,
                                            &options);
  } else {
    wgpu::DawnEncoderInternalUsageDescriptor internal_usage = {{
        .useInternalUsages = true,
    }};
    const wgpu::CommandEncoderDescriptor encoder_descriptor = {
        .nextInChain = &internal_usage,
    };
    wgpu::CommandEncoder encoder =
        device.CreateCommandEncoder(&encoder_descriptor);
    encoder.CopyTextureToTexture(&source, &destination, &size);
    const wgpu::CommandBuffer commands = encoder.Finish();
    device.GetQueue().Submit(1, &commands);
  }
  for (size_t i = 0; i < std::size(kKeptErrors); ++i) {
    device.PopErrorScope(
        wgpu::CallbackMode::AllowSpontaneous,
        [](wgpu::PopErrorScopeStatus, wgpu::ErrorType, wgpu::StringView) {});
  }
  return gpu::WebGPUTextureScopedAccess::EndAccess(std::move(access));
}

// Reads `image` into `bitmap` with `gl`, once the copy whose sync token is
// `copied` has run. Returns whether it read, and moves `last_use` past the
// read if GL used the image.
bool ReadImage(gpu::gles2::GLES2Interface* gl,
               gpu::ClientSharedImage& image,
               const gpu::SyncToken& copied,
               SkBitmap& bitmap,
               gpu::SyncToken* last_use) {
  const bool half_float = bitmap.colorType() == kRGBA_F16_SkColorType;
  // GL reads a half-float framebuffer only as 32-bit floats.
  SkBitmap read;
  if (half_float) {
    gl->RequestExtensionCHROMIUM("GL_EXT_color_buffer_float");
    if (!read.tryAllocPixels(
            bitmap.info().makeColorType(kRGBA_F32_SkColorType))) {
      return false;
    }
  } else {
    read = bitmap;
  }

  std::unique_ptr<gpu::SharedImageTexture> texture = image.CreateGLTexture(gl);
  std::unique_ptr<gpu::SharedImageTexture::ScopedAccess> access =
      texture->BeginAccess(copied, /*readonly=*/true);
  GLuint framebuffer = 0;
  gl->GenFramebuffers(1, &framebuffer);
  gl->BindFramebuffer(GL_FRAMEBUFFER, framebuffer);
  gl->FramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
                           image.GetTextureTarget(), access->texture_id(), 0);
  gl->ReadPixels(0, 0, read.width(), read.height(), GL_RGBA,
                 half_float ? GL_FLOAT : GL_UNSIGNED_BYTE, read.getPixels());
  gl->BindFramebuffer(GL_FRAMEBUFFER, 0);
  gl->DeleteFramebuffers(1, &framebuffer);
  *last_use =
      gpu::SharedImageTexture::ScopedAccess::EndAccess(std::move(access));
  texture.reset();

  // A lost context reads nothing and reports no error, but GetError() waits
  // for the GPU process, after which the reset status shows the loss.
  return gl->GetError() == GL_NO_ERROR &&
         gl->GetGraphicsResetStatusKHR() == GL_NO_ERROR &&
         (!half_float || read.readPixels(bitmap.info(), bitmap.getPixels(),
                                         bitmap.rowBytes(), 0, 0));
}

}  // namespace

sk_sp<SkImage> ReadWebGpuCanvasTexture(gpu::webgpu::WebGPUInterface* webgpu,
                                       gpu::SharedImageInterface* shared_images,
                                       const wgpu::Device& device,
                                       const wgpu::Texture& texture,
                                       const WebGpuCanvasImageInfo& image_info,
                                       gpu::gles2::GLES2Interface* gl) {
  const gfx::Size size(texture.GetWidth(), texture.GetHeight());
  const bool half_float =
      image_info.format == viz::SinglePlaneFormat::kRGBA_F16;
  SkBitmap bitmap;
  if (size.IsEmpty() ||
      !bitmap.tryAllocPixels(SkImageInfo::Make(
          size.width(), size.height(),
          half_float ? kRGBA_F16_SkColorType : kRGBA_8888_SkColorType,
          image_info.alpha_type, image_info.color_space.ToSkColorSpace()))) {
    return nullptr;
  }

  scoped_refptr<gpu::ClientSharedImage> image =
      shared_images->CreateSharedImage(
          {half_float ? viz::SinglePlaneFormat::kRGBA_F16
                      : viz::SinglePlaneFormat::kRGBA_8888,
           size, image_info.color_space, kTopLeft_GrSurfaceOrigin,
           image_info.alpha_type,
           gpu::SHARED_IMAGE_USAGE_WEBGPU_WRITE |
               gpu::SHARED_IMAGE_USAGE_GLES2_READ,
           "XrioWebGpuCanvasReadback"},
          gpu::kNullSurfaceHandle);
  if (!image) {
    return nullptr;
  }

  const gpu::SyncToken copied =
      CopyTexture(webgpu, device, texture,
                  half_float ? wgpu::TextureFormat::RGBA16Float
                             : wgpu::TextureFormat::RGBA8Unorm,
                  image_info.alpha_type, *image);
  // GL waits for the copy only once the GPU process has the WebGPU commands.
  webgpu->FlushCommands();
  // The image is destroyed, as its last reference goes, only after its last
  // use, which a failed read may leave at the copy: otherwise its destruction
  // could overtake the copy.
  gpu::SyncToken last_use = copied;
  const bool read = ReadImage(gl, *image, copied, bitmap, &last_use);
  image->UpdateDestructionSyncToken(last_use);
  image.reset();
  if (!read) {
    return nullptr;
  }
  bitmap.setImmutable();
  return SkImages::RasterFromBitmap(bitmap);
}

WebGpuCanvasReadback::WebGpuCanvasReadback(CreateGlContext create_gl_context)
    : create_gl_context_(std::move(create_gl_context)) {}

WebGpuCanvasReadback::~WebGpuCanvasReadback() = default;

sk_sp<SkImage> WebGpuCanvasReadback::Read(
    gpu::webgpu::WebGPUInterface* webgpu,
    gpu::SharedImageInterface* shared_images,
    const wgpu::Device& device,
    const wgpu::Texture& texture,
    const WebGpuCanvasImageInfo& image_info) {
  // A GL-only provider's IsContextLost() asks a raster interface it lacks.
  if (!gl_context_ ||
      gl_context_->ContextGL()->GetGraphicsResetStatusKHR() != GL_NO_ERROR) {
    gl_context_ = create_gl_context_.Run();
    if (!gl_context_ || !gl_context_->BindToCurrentSequence()) {
      gl_context_.reset();
      return nullptr;
    }
  }
  return ReadWebGpuCanvasTexture(webgpu, shared_images, device, texture,
                                 image_info, gl_context_->ContextGL());
}

}  // namespace xrio
