// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_GPU_SESSION_WEBGPU_H_
#define XRIO_GPU_SESSION_WEBGPU_H_

#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/containers/flat_map.h"
#include "base/feature_list.h"
#include "third_party/dawn/include/dawn/dawn_proc_table.h"
#include "third_party/dawn/include/dawn/webgpu_cpp.h"
#include "xrio/common/session_graphics.h"

namespace xrio {

// Gives Sessions whose Persona has a WebGPU adapter the presented adapter.
// Off until the host can back WebGPU canvases: on a host without a GPU, a
// canvas's swap chain fails in the GPU service, which then stops the
// renderer's whole GPU channel, losing its WebGL contexts and its other
// WebGPU devices. Off, a Session gets no adapter, as Chrome gives a regular
// page on the host.
BASE_DECLARE_FEATURE(kXrioSessionWebGpuAdapters);

// The WebGPU adapter a Session's renderer is given: the adapter Chrome on the
// Session's operating system reports for its GPU, backed by the host's own.
// Devices run on the host, with the limits and features a page requests
// clamped to what the host has, and report what was requested. Allocations
// the Persona's GPU holds but the host cannot fail as a GPU that runs out of
// memory fails them. On Windows the adapter reports Direct3D 12's limits and
// features; for other operating systems it presents only what the Persona
// holds, its identity and its optional features.
class SessionWebGpu {
 public:
  // Null outside a Session, so that other renderers keep Chrome's adapter,
  // and while kXrioSessionWebGpuAdapters is off.
  static std::unique_ptr<SessionWebGpu> Create(
      std::string_view session_graphics);

  explicit SessionWebGpu(SessionGraphics graphics);
  SessionWebGpu(const SessionWebGpu&) = delete;
  SessionWebGpu& operator=(const SessionWebGpu&) = delete;
  ~SessionWebGpu();

  // Whether a request is given the host's adapter. A Persona without an
  // adapter gets none, as Chrome refuses some GPUs, and no request for a
  // fallback adapter gets one, as Chrome refuses the CPU adapters that are
  // the only fallbacks.
  bool GivesAdapter(bool force_fallback_adapter) const;

  // Chrome reports adapter limits in tiers. Where this presentation reports
  // Direct3D 12's limits itself, for a Windows Persona, the host's adapter
  // runs without them, so that devices execute every limit the host has.
  bool UsesLimitTiers() const;

  // Replaces the procs through which the WebGPU wire server reads adapters
  // and devices and creates resources. `current` returns the presentation of
  // the decoder whose commands are running.
  static void PresentProcs(DawnProcTable& procs, SessionWebGpu* (*current)());

  // Checks a device request against the presented adapter and clamps it to
  // the host's for Dawn. Returns the reason to refuse it, as Dawn would.
  std::optional<std::string> PrepareDeviceRequest(
      WGPUAdapter adapter,
      wgpu::DeviceDescriptor& descriptor,
      std::vector<wgpu::FeatureName>& required_features);

  // Called with the device Dawn created for the prepared request, or null,
  // before the wire server reads it, so the device presents what was
  // requested.
  void FinishDeviceRequest(WGPUDevice device);

  // What the procs that PresentProcs installs present, over what Dawn's own
  // give for the host's adapter and devices.
  std::vector<WGPUFeatureName> AdapterFeatures(WGPUAdapter adapter) const;
  void GetAdapterInfo(WGPUAdapter adapter, WGPUAdapterInfo& info) const;
  void GetAdapterLimits(WGPULimits& limits) const;
  void GetDeviceLimits(WGPUDevice device, WGPULimits& limits) const;
  std::vector<WGPUFeatureName> DeviceFeatures(WGPUDevice device) const;
  // Whether creating a buffer or texture the device accepts must fail as out
  // of memory: the host cannot hold it, and it is large enough for a GPU to
  // run out of memory on.
  bool MustFailAsOutOfMemory(WGPUDevice device,
                             const WGPUBufferDescriptor& descriptor) const;
  bool MustFailAsOutOfMemory(WGPUDevice device,
                             const WGPUTextureDescriptor& descriptor) const;

 private:
  // What a device presents beyond the host's own device.
  struct Device {
    WGPULimits limits = WGPU_LIMITS_INIT;
    WGPUCompatibilityModeLimits compatibility_limits =
        WGPU_COMPATIBILITY_MODE_LIMITS_INIT;
    std::vector<WGPUFeatureName> features;
  };

  const Device* FindDevice(WGPUDevice device) const;

  const SessionGraphics graphics_;
  // The request being prepared, kept until Dawn has answered it.
  std::optional<Device> pending_device_;
  wgpu::Limits pending_host_limits_;
  wgpu::CompatibilityModeLimits pending_host_compatibility_limits_;
  // Each device the page requested, by handle. A device Dawn creates at a
  // released device's address replaces its entry.
  base::flat_map<WGPUDevice, Device> devices_;
};

}  // namespace xrio

#endif  // XRIO_GPU_SESSION_WEBGPU_H_
