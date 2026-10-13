// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_RENDERER_WEBGPU_CANVAS_READBACK_H_
#define XRIO_RENDERER_WEBGPU_CANVAS_READBACK_H_

#include <dawn/wire/client/webgpu_cpp.h>

#include <memory>

#include "base/functional/callback.h"
#include "components/viz/common/resources/shared_image_format.h"
#include "third_party/skia/include/core/SkAlphaType.h"
#include "third_party/skia/include/core/SkImage.h"
#include "third_party/skia/include/core/SkRefCnt.h"
#include "ui/gfx/color_space.h"

namespace blink {
class WebGraphicsContext3DProvider;
}  // namespace blink

namespace gpu {
class SharedImageInterface;
namespace gles2 {
class GLES2Interface;
}  // namespace gles2
namespace webgpu {
class WebGPUInterface;
}  // namespace webgpu
}  // namespace gpu

namespace xrio {

// The format, alpha and color space of a WebGPU canvas's image, as
// GPUCanvasContext gives them for its snapshots.
struct WebGpuCanvasImageInfo {
  // The format of the canvas's swap buffers. The copy in memory is 8-bit RGBA,
  // or half-float RGBA for an rgba16float canvas, as Chrome's snapshot is on
  // Linux.
  viz::SharedImageFormat format;
  SkAlphaType alpha_type;
  gfx::ColorSpace color_space;
};

// Copies `texture`, a WebGPU canvas's current or presented texture, into
// memory, for a renderer without a GPU raster context. Chrome copies the
// texture into the canvas's snapshot through that context, which a renderer
// gets only when the GPU process runs Skia, so in a headless launch without a
// GL or ANGLE switch every copy Blink makes of the canvas would read as
// transparent. This copies the texture with the canvas's device into a shared
// image, as Chrome copies it into the snapshot, then reads that with `gl`, a
// GL context on the same GPU channel, whose ReadPixels waits for the GPU
// process, as WebGL's own copies do without GPU compositing. A WebGPU buffer's
// mapping cannot be waited for instead: its replies arrive as tasks of the
// thread that would wait. Returns null if a step fails.
sk_sp<SkImage> ReadWebGpuCanvasTexture(gpu::webgpu::WebGPUInterface* webgpu,
                                       gpu::SharedImageInterface* shared_images,
                                       const wgpu::Device& device,
                                       const wgpu::Texture& texture,
                                       const WebGpuCanvasImageInfo& image_info,
                                       gpu::gles2::GLES2Interface* gl);

// Reads WebGPU canvases into memory with a GL context of its own, made when
// first needed and again after it is lost. Blink keeps one for each WebGPU
// context, so the canvases of a document or worker share one GL context.
class WebGpuCanvasReadback {
 public:
  // Makes a GL context on the GPU channel the canvas's WebGPU context uses.
  using CreateGlContext = base::RepeatingCallback<
      std::unique_ptr<blink::WebGraphicsContext3DProvider>()>;

  explicit WebGpuCanvasReadback(CreateGlContext create_gl_context);
  WebGpuCanvasReadback(const WebGpuCanvasReadback&) = delete;
  WebGpuCanvasReadback& operator=(const WebGpuCanvasReadback&) = delete;
  ~WebGpuCanvasReadback();

  // As ReadWebGpuCanvasTexture, with this reader's GL context.
  sk_sp<SkImage> Read(gpu::webgpu::WebGPUInterface* webgpu,
                      gpu::SharedImageInterface* shared_images,
                      const wgpu::Device& device,
                      const wgpu::Texture& texture,
                      const WebGpuCanvasImageInfo& image_info);

 private:
  const CreateGlContext create_gl_context_;
  std::unique_ptr<blink::WebGraphicsContext3DProvider> gl_context_;
};

}  // namespace xrio

#endif  // XRIO_RENDERER_WEBGPU_CANVAS_READBACK_H_
