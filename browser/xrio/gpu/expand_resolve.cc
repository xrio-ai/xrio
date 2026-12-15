// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/expand_resolve.h"

#include <utility>

#include "base/functional/bind.h"
#include "base/location.h"
#include "base/task/thread_pool.h"
#include "base/trace_event/trace_event.h"

namespace xrio {

void WarmExpandResolvePipelines(const wgpu::Device& device,
                                uint32_t sample_count) {
  // Graphite asks for the load only where the device has it and its
  // multisampled attachments can be transient or partly loaded; elsewhere it
  // loads and resolves in passes of its own.
  const bool transient =
      device.HasFeature(wgpu::FeatureName::TransientAttachments);
  if (sample_count <= 1 ||
      !device.HasFeature(wgpu::FeatureName::DawnLoadResolveTexture) ||
      !(transient ||
        device.HasFeature(wgpu::FeatureName::DawnPartialLoadResolveTexture))) {
    return;
  }
  TRACE_EVENT0("gpu", "xrio::WarmExpandResolvePipelines");
  const wgpu::TextureUsage attachment_usage =
      wgpu::TextureUsage::RenderAttachment |
      (transient ? wgpu::TextureUsage::TransientAttachment
                 : wgpu::TextureUsage::None);

  // A pipeline's key is the pass's color formats, depth-stencil format and
  // sample count. Every multisampled pass Graphite makes has a depth-stencil
  // attachment of the combined format its caps choose, Depth24PlusStencil8,
  // which every Dawn device renders multisampled.
  wgpu::TextureDescriptor depth_stencil_descriptor;
  depth_stencil_descriptor.usage = attachment_usage;
  depth_stencil_descriptor.size = {1, 1};
  depth_stencil_descriptor.format = wgpu::TextureFormat::Depth24PlusStencil8;
  depth_stencil_descriptor.sampleCount = sample_count;
  wgpu::Texture depth_stencil = device.CreateTexture(&depth_stencil_descriptor);

  wgpu::CommandEncoder encoder = device.CreateCommandEncoder();
  for (wgpu::TextureFormat format :
       {wgpu::TextureFormat::BGRA8Unorm, wgpu::TextureFormat::RGBA16Float}) {
    wgpu::TextureDescriptor multisampled_descriptor;
    multisampled_descriptor.usage = attachment_usage;
    multisampled_descriptor.size = {1, 1};
    multisampled_descriptor.format = format;
    multisampled_descriptor.sampleCount = sample_count;
    wgpu::Texture multisampled = device.CreateTexture(&multisampled_descriptor);

    wgpu::TextureDescriptor resolve_descriptor;
    resolve_descriptor.usage = wgpu::TextureUsage::RenderAttachment |
                               wgpu::TextureUsage::TextureBinding;
    resolve_descriptor.size = {1, 1};
    resolve_descriptor.format = format;
    wgpu::Texture resolve = device.CreateTexture(&resolve_descriptor);

    wgpu::RenderPassColorAttachment color;
    color.view = multisampled.CreateView();
    color.resolveTarget = resolve.CreateView();
    color.loadOp = wgpu::LoadOp::ExpandResolveTexture;
    color.storeOp = wgpu::StoreOp::Discard;

    wgpu::RenderPassDepthStencilAttachment depth_stencil_attachment;
    depth_stencil_attachment.view = depth_stencil.CreateView();
    depth_stencil_attachment.depthLoadOp = wgpu::LoadOp::Clear;
    depth_stencil_attachment.depthStoreOp = wgpu::StoreOp::Discard;
    depth_stencil_attachment.depthClearValue = 1.0f;
    depth_stencil_attachment.stencilLoadOp = wgpu::LoadOp::Clear;
    depth_stencil_attachment.stencilStoreOp = wgpu::StoreOp::Discard;

    wgpu::RenderPassDescriptor pass;
    pass.colorAttachmentCount = 1;
    pass.colorAttachments = &color;
    pass.depthStencilAttachment = &depth_stencil_attachment;
    // Dawn compiles the pipeline as it begins encoding the pass, so the
    // passes need never run.
    encoder.BeginRenderPass(&pass).End();
  }
  encoder.Finish();
}

void StartWarmingExpandResolvePipelines(wgpu::Device device,
                                        uint32_t sample_count,
                                        base::OnceClosure done) {
  constexpr base::TaskTraits kTraits = {
      base::TaskPriority::USER_BLOCKING, base::MayBlock(),
      base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN};
  base::OnceClosure warm = base::BindOnce(
      [](wgpu::Device device, uint32_t sample_count) {
        WarmExpandResolvePipelines(device, sample_count);
      },
      std::move(device), sample_count);
  if (done) {
    base::ThreadPool::PostTaskAndReply(FROM_HERE, kTraits, std::move(warm),
                                       std::move(done));
  } else {
    base::ThreadPool::PostTask(FROM_HERE, kTraits, std::move(warm));
  }
}

}  // namespace xrio
