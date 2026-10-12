// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/session_webgpu.h"

#include <algorithm>
#include <array>
#include <bit>
#include <utility>

#include "base/check.h"
#include "base/compiler_specific.h"
#include "base/containers/span.h"
#include "base/numerics/safe_conversions.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "src/dawn/common/GPUInfo.h"
#include "third_party/dawn/include/dawn/native/DawnNative.h"
#include "xrio/gpu/image_limits.h"

namespace xrio {

BASE_FEATURE(kXrioSessionWebGpuAdapters, base::FEATURE_DISABLED_BY_DEFAULT);

namespace {

// Returns the presentation of the decoder whose commands are running.
SessionWebGpu* (*g_current)() = nullptr;

const DawnProcTable& Native() {
  return dawn::native::GetProcs();
}

// The features every Direct3D 12 adapter reports in Chrome.
constexpr std::array<WGPUFeatureName, 14> kDirect3D12Features = {
    WGPUFeatureName_CoreFeaturesAndLimits,
    WGPUFeatureName_DepthClipControl,
    WGPUFeatureName_Depth32FloatStencil8,
    WGPUFeatureName_TextureCompressionBC,
    WGPUFeatureName_TextureCompressionBCSliced3D,
    WGPUFeatureName_IndirectFirstInstance,
    WGPUFeatureName_RG11B10UfloatRenderable,
    WGPUFeatureName_Float32Filterable,
    WGPUFeatureName_Float32Blendable,
    WGPUFeatureName_DualSourceBlending,
    WGPUFeatureName_ClipDistances,
    WGPUFeatureName_TextureFormatsTier1,
    WGPUFeatureName_TextureComponentSwizzle,
    WGPUFeatureName_PrimitiveIndex,
};

// The features that differ between Direct3D 12 adapters, which a Persona
// holds.
constexpr std::array<std::pair<std::string_view, WGPUFeatureName>, 6>
    kOptionalFeatures = {{
        {"timestamp-query", WGPUFeatureName_TimestampQuery},
        {"shader-f16", WGPUFeatureName_ShaderF16},
        {"subgroups", WGPUFeatureName_Subgroups},
        {"subgroup-size-control", WGPUFeatureName_SubgroupSizeControl},
        {"bgra8unorm-storage", WGPUFeatureName_BGRA8UnormStorage},
        {"texture-formats-tier2", WGPUFeatureName_TextureFormatsTier2},
    }};

// Compressed formats Direct3D 12 lacks, which other platforms report.
constexpr std::array<WGPUFeatureName, 3> kOtherCompressionFeatures = {
    WGPUFeatureName_TextureCompressionETC2,
    WGPUFeatureName_TextureCompressionASTC,
    WGPUFeatureName_TextureCompressionASTCSliced3D,
};

// Every limit a device request may set, in the order Dawn validates them
// (LIMITS in dawn/native/Limits.cpp), so that a refusal names the limit
// Dawn names.
struct RequiredLimit {
  std::string_view name;
  bool alignment = false;
  uint32_t WGPULimits::* u32 = nullptr;
  uint64_t WGPULimits::* u64 = nullptr;
  uint32_t WGPUCompatibilityModeLimits::* compatibility = nullptr;
};
constexpr RequiredLimit kRequiredLimits[] = {
    {"maxComputeWorkgroupStorageSize", false,
     &WGPULimits::maxComputeWorkgroupStorageSize},
    {"maxComputeInvocationsPerWorkgroup", false,
     &WGPULimits::maxComputeInvocationsPerWorkgroup},
    {"maxComputeWorkgroupSizeX", false, &WGPULimits::maxComputeWorkgroupSizeX},
    {"maxComputeWorkgroupSizeY", false, &WGPULimits::maxComputeWorkgroupSizeY},
    {"maxComputeWorkgroupSizeZ", false, &WGPULimits::maxComputeWorkgroupSizeZ},
    {"maxComputeWorkgroupsPerDimension", false,
     &WGPULimits::maxComputeWorkgroupsPerDimension},
    {"maxStorageBufferBindingSize", false, nullptr,
     &WGPULimits::maxStorageBufferBindingSize},
    {"maxBufferSize", false, nullptr, &WGPULimits::maxBufferSize},
    {"maxDynamicUniformBuffersPerPipelineLayout", false,
     &WGPULimits::maxDynamicUniformBuffersPerPipelineLayout},
    {"maxDynamicStorageBuffersPerPipelineLayout", false,
     &WGPULimits::maxDynamicStorageBuffersPerPipelineLayout},
    {"maxSampledTexturesPerShaderStage", false,
     &WGPULimits::maxSampledTexturesPerShaderStage},
    {"maxSamplersPerShaderStage", false,
     &WGPULimits::maxSamplersPerShaderStage},
    {"maxStorageTexturesPerShaderStage", false,
     &WGPULimits::maxStorageTexturesPerShaderStage},
    {"maxStorageTexturesInFragmentStage", false, nullptr, nullptr,
     &WGPUCompatibilityModeLimits::maxStorageTexturesInFragmentStage},
    {"maxStorageTexturesInVertexStage", false, nullptr, nullptr,
     &WGPUCompatibilityModeLimits::maxStorageTexturesInVertexStage},
    {"maxUniformBuffersPerShaderStage", false,
     &WGPULimits::maxUniformBuffersPerShaderStage},
    {"maxStorageBuffersPerShaderStage", false,
     &WGPULimits::maxStorageBuffersPerShaderStage},
    {"maxStorageBuffersInFragmentStage", false, nullptr, nullptr,
     &WGPUCompatibilityModeLimits::maxStorageBuffersInFragmentStage},
    {"maxStorageBuffersInVertexStage", false, nullptr, nullptr,
     &WGPUCompatibilityModeLimits::maxStorageBuffersInVertexStage},
    {"maxColorAttachmentBytesPerSample", false,
     &WGPULimits::maxColorAttachmentBytesPerSample},
    {"maxInterStageShaderVariables", false,
     &WGPULimits::maxInterStageShaderVariables},
    {"maxTextureDimension1D", false, &WGPULimits::maxTextureDimension1D},
    {"maxTextureDimension2D", false, &WGPULimits::maxTextureDimension2D},
    {"maxTextureDimension3D", false, &WGPULimits::maxTextureDimension3D},
    {"maxTextureArrayLayers", false, &WGPULimits::maxTextureArrayLayers},
    {"maxImmediateSize", false, &WGPULimits::maxImmediateSize},
    {"maxBindGroups", false, &WGPULimits::maxBindGroups},
    {"maxBindGroupsPlusVertexBuffers", false,
     &WGPULimits::maxBindGroupsPlusVertexBuffers},
    {"maxBindingsPerBindGroup", false, &WGPULimits::maxBindingsPerBindGroup},
    {"maxUniformBufferBindingSize", false, nullptr,
     &WGPULimits::maxUniformBufferBindingSize},
    {"minUniformBufferOffsetAlignment", true,
     &WGPULimits::minUniformBufferOffsetAlignment},
    {"minStorageBufferOffsetAlignment", true,
     &WGPULimits::minStorageBufferOffsetAlignment},
    {"maxVertexBuffers", false, &WGPULimits::maxVertexBuffers},
    {"maxVertexAttributes", false, &WGPULimits::maxVertexAttributes},
    {"maxVertexBufferArrayStride", false,
     &WGPULimits::maxVertexBufferArrayStride},
    {"maxColorAttachments", false, &WGPULimits::maxColorAttachments},
};

template <typename T>
bool IsDefined(T value) {
  if constexpr (sizeof(T) == sizeof(uint64_t)) {
    return value != WGPU_LIMIT_U64_UNDEFINED;
  } else {
    return value != WGPU_LIMIT_U32_UNDEFINED;
  }
}

// A limit the page set, clamped to the host's for Dawn's device: a maximum
// down to the host's, an alignment up to it.
template <typename T>
void ClampToHost(T requested, T host, bool alignment, T& clamped) {
  if (IsDefined(requested)) {
    clamped = alignment ? std::max(requested, host) : std::min(requested, host);
  }
}

// A maximum the device reports: the page's request where the host's is lower.
template <typename T>
void RaiseToPresented(T presented, T& reported) {
  if (IsDefined(presented)) {
    reported = std::max(reported, presented);
  }
}

// The compatibility limits chained to a limits structure, if any.
WGPUCompatibilityModeLimits* CompatibilityLimits(const WGPULimits& limits) {
  for (WGPUChainedStruct* chained = limits.nextInChain; chained;
       chained = chained->next) {
    if (chained->sType == WGPUSType_CompatibilityModeLimits) {
      return reinterpret_cast<WGPUCompatibilityModeLimits*>(chained);
    }
  }
  return nullptr;
}

std::string Architecture(const SessionGraphics& graphics) {
  return dawn::gpu_info::GetArchitectureName(graphics.vendor_id(),
                                             graphics.device_id);
}

WGPUBackendType Backend(SessionGraphics::OperatingSystem operating_system) {
  switch (operating_system) {
    case SessionGraphics::OperatingSystem::kWindows:
      return WGPUBackendType_D3D12;
    case SessionGraphics::OperatingSystem::kMacos:
      return WGPUBackendType_Metal;
    case SessionGraphics::OperatingSystem::kLinux:
      return WGPUBackendType_Vulkan;
  }
}

WGPUAdapterType AdapterType(SessionGraphics::Vendor vendor) {
  switch (vendor) {
    case SessionGraphics::Vendor::kNvidia:
    case SessionGraphics::Vendor::kAmd:
      return WGPUAdapterType_DiscreteGPU;
    case SessionGraphics::Vendor::kIntel:
    case SessionGraphics::Vendor::kQualcomm:
      return WGPUAdapterType_IntegratedGPU;
  }
}

// What Chrome reports for every Direct3D 12 adapter once its limits are put in
// tiers. Qualcomm GPUs before Adreno 8xx bind less storage.
void Direct3D12Limits(const SessionGraphics& graphics,
                      WGPULimits& limits,
                      WGPUCompatibilityModeLimits* compatibility) {
  limits.maxTextureDimension1D = 16384;
  limits.maxTextureDimension2D = 16384;
  limits.maxTextureDimension3D = 2048;
  limits.maxTextureArrayLayers = 2048;
  limits.maxBindGroups = 4;
  limits.maxBindGroupsPlusVertexBuffers = 24;
  limits.maxBindingsPerBindGroup = 1000;
  limits.maxDynamicUniformBuffersPerPipelineLayout = 10;
  limits.maxDynamicStorageBuffersPerPipelineLayout = 8;
  limits.maxSampledTexturesPerShaderStage = 48;
  limits.maxSamplersPerShaderStage = 16;
  limits.maxStorageBuffersPerShaderStage = 16;
  limits.maxStorageTexturesPerShaderStage = 8;
  limits.maxUniformBuffersPerShaderStage = 12;
  limits.maxUniformBufferBindingSize = 65536;
  const std::string architecture = Architecture(graphics);
  limits.maxStorageBufferBindingSize =
      architecture == "adreno-6xx" || architecture == "adreno-7xx" ? 268435456
                                                                   : 2147483644;
  limits.minUniformBufferOffsetAlignment = 256;
  limits.minStorageBufferOffsetAlignment = 256;
  limits.maxVertexBuffers = 8;
  limits.maxBufferSize = 2147483648;
  limits.maxVertexAttributes = 30;
  limits.maxVertexBufferArrayStride = 2048;
  limits.maxInterStageShaderVariables = 28;
  limits.maxColorAttachments = 8;
  limits.maxColorAttachmentBytesPerSample = 128;
  limits.maxComputeWorkgroupStorageSize = 32768;
  limits.maxComputeInvocationsPerWorkgroup = 1024;
  limits.maxComputeWorkgroupSizeX = 1024;
  limits.maxComputeWorkgroupSizeY = 1024;
  limits.maxComputeWorkgroupSizeZ = 64;
  limits.maxComputeWorkgroupsPerDimension = 65535;
  limits.maxImmediateSize = 64;
  if (compatibility) {
    compatibility->maxStorageBuffersInVertexStage = 16;
    compatibility->maxStorageTexturesInVertexStage = 8;
    compatibility->maxStorageBuffersInFragmentStage = 16;
    compatibility->maxStorageTexturesInFragmentStage = 8;
  }
}

// Checks a request's limits against the presented adapter's as Dawn checks
// them against a device's (ValidateLimits), and gives Dawn's message for the
// first that fails.
std::optional<std::string> RefuseLimits(
    const WGPULimits& supported,
    const WGPUCompatibilityModeLimits& supported_compatibility,
    const WGPULimits& required,
    const WGPUCompatibilityModeLimits& required_compatibility) {
  for (const RequiredLimit& limit : kRequiredLimits) {
    uint64_t want = 0;
    uint64_t have = 0;
    if (limit.u64) {
      if (!IsDefined(required.*limit.u64)) {
        continue;
      }
      want = required.*limit.u64;
      have = supported.*limit.u64;
    } else {
      const uint32_t value = limit.u32
                                 ? required.*limit.u32
                                 : required_compatibility.*limit.compatibility;
      if (!IsDefined(value)) {
        continue;
      }
      want = value;
      have = limit.u32 ? supported.*limit.u32
                       : supported_compatibility.*limit.compatibility;
    }
    std::string reason;
    if (limit.alignment && want < have) {
      reason = base::StrCat({"Required limit (", base::NumberToString(want),
                             ") is lower than the supported limit (",
                             base::NumberToString(have), ")."});
    } else if (limit.alignment && !std::has_single_bit(want)) {
      reason = base::StrCat({"Required limit (", base::NumberToString(want),
                             ") is not a power of two."});
    } else if (!limit.alignment && want > have) {
      reason = base::StrCat({"Required limit (", base::NumberToString(want),
                             ") is greater than the supported limit (",
                             base::NumberToString(have), ")."});
    } else {
      continue;
    }
    return base::StrCat({reason, "\n - While validating ", limit.name,
                         "\n - While validating required limits\n"});
  }
  return std::nullopt;
}

// A device's texture limits, as the GL images of the same bounds have them.
ImageLimits ImagesOf(const WGPULimits& limits) {
  const auto side = base::saturated_cast<GLint>(limits.maxTextureDimension2D);
  return {.texture_size = side,
          .cube_map_size = side,
          .renderbuffer_size = side,
          .texture_3d_size =
              base::saturated_cast<GLint>(limits.maxTextureDimension3D),
          .array_layers =
              base::saturated_cast<GLint>(limits.maxTextureArrayLayers)};
}

// Strings the wire server frees through AdapterInfoFreeMembers below.
WGPUStringView OwnedString(std::string_view value) {
  if (value.empty()) {
    return {nullptr, 0};
  }
  char* data = new char[value.size()];
  // SAFETY: `data` was just allocated with room for `value`.
  UNSAFE_BUFFERS(base::span(data, value.size())).copy_from(base::span(value));
  return {data, value.size()};
}

// Feature arrays the wire server frees through SupportedFeaturesFreeMembers
// below, since the procs that return features are this file's.
WGPUSupportedFeatures OwnedFeatures(
    const std::vector<WGPUFeatureName>& features) {
  auto* data = new WGPUFeatureName[features.size()];
  // SAFETY: `data` was just allocated with room for `features`.
  UNSAFE_BUFFERS(base::span(data, features.size()))
      .copy_from(base::span(features));
  return {features.size(), data};
}

std::vector<WGPUFeatureName> FeaturesOf(WGPUSupportedFeatures features) {
  // SAFETY: Dawn returns `featureCount` features.
  const auto span =
      UNSAFE_BUFFERS(base::span(features.features, features.featureCount));
  return {span.begin(), span.end()};
}

// The procs the wire server calls in place of Dawn's.

WGPUStatus AdapterGetInfo(WGPUAdapter adapter, WGPUAdapterInfo* info) {
  const WGPUStatus status = Native().adapterGetInfo(adapter, info);
  if (status == WGPUStatus_Success) {
    g_current()->GetAdapterInfo(adapter, *info);
  }
  return status;
}

void SupportedFeaturesFreeMembers(WGPUSupportedFeatures features) {
  delete[] features.features;
}

void AdapterInfoFreeMembers(WGPUAdapterInfo info) {
  delete[] info.vendor.data;
  delete[] info.architecture.data;
  delete[] info.device.data;
  delete[] info.description.data;
}

WGPUStatus AdapterGetLimits(WGPUAdapter adapter, WGPULimits* limits) {
  const WGPUStatus status = Native().adapterGetLimits(adapter, limits);
  if (status == WGPUStatus_Success) {
    g_current()->GetAdapterLimits(*limits);
  }
  return status;
}

void AdapterGetFeatures(WGPUAdapter adapter, WGPUSupportedFeatures* features) {
  *features = OwnedFeatures(g_current()->AdapterFeatures(adapter));
}

WGPUBool AdapterHasFeature(WGPUAdapter adapter, WGPUFeatureName feature) {
  return std::ranges::contains(g_current()->AdapterFeatures(adapter), feature);
}

WGPUStatus DeviceGetLimits(WGPUDevice device, WGPULimits* limits) {
  const WGPUStatus status = Native().deviceGetLimits(device, limits);
  if (status == WGPUStatus_Success) {
    g_current()->GetDeviceLimits(device, *limits);
  }
  return status;
}

void DeviceGetFeatures(WGPUDevice device, WGPUSupportedFeatures* features) {
  *features = OwnedFeatures(g_current()->DeviceFeatures(device));
}

WGPUBool DeviceHasFeature(WGPUDevice device, WGPUFeatureName feature) {
  return std::ranges::contains(g_current()->DeviceFeatures(device), feature);
}

WGPUBuffer DeviceCreateBuffer(WGPUDevice device,
                              const WGPUBufferDescriptor* descriptor) {
  if (descriptor && g_current()->MustFailAsOutOfMemory(device, *descriptor)) {
    Native().deviceInjectError(
        device, WGPUErrorType_OutOfMemory,
        {"Out of memory allocating the buffer.", WGPU_STRLEN});
    // An empty descriptor, so that making the error buffer adds no error.
    WGPUBufferDescriptor error = WGPU_BUFFER_DESCRIPTOR_INIT;
    error.usage = descriptor->usage;
    return Native().deviceCreateErrorBuffer(device, &error);
  }
  return Native().deviceCreateBuffer(device, descriptor);
}

WGPUTexture DeviceCreateTexture(WGPUDevice device,
                                const WGPUTextureDescriptor* descriptor) {
  if (descriptor && g_current()->MustFailAsOutOfMemory(device, *descriptor)) {
    Native().deviceInjectError(
        device, WGPUErrorType_OutOfMemory,
        {"Out of memory allocating the texture.", WGPU_STRLEN});
    return Native().deviceCreateErrorTexture(device, descriptor);
  }
  return Native().deviceCreateTexture(device, descriptor);
}

}  // namespace

// static
std::unique_ptr<SessionWebGpu> SessionWebGpu::Create(
    std::string_view session_graphics) {
  if (session_graphics.empty() ||
      !base::FeatureList::IsEnabled(kXrioSessionWebGpuAdapters)) {
    return nullptr;
  }
  // The browser encoded these from a Persona the schema admits, so a string
  // that does not decode is a broken build, not a context outside a Session.
  auto graphics = DecodeSessionGraphics(session_graphics);
  CHECK(graphics) << "Session graphics the GPU service cannot decode";
  return std::make_unique<SessionWebGpu>(std::move(*graphics));
}

SessionWebGpu::SessionWebGpu(SessionGraphics graphics)
    : graphics_(std::move(graphics)) {}

SessionWebGpu::~SessionWebGpu() = default;

bool SessionWebGpu::GivesAdapter(bool force_fallback_adapter) const {
  return graphics_.webgpu.has_value() && !force_fallback_adapter;
}

bool SessionWebGpu::UsesLimitTiers() const {
  return !graphics_.IsWindows();
}

// static
void SessionWebGpu::PresentProcs(DawnProcTable& procs,
                                 SessionWebGpu* (*current)()) {
  g_current = current;
  procs.adapterGetInfo = &AdapterGetInfo;
  procs.adapterInfoFreeMembers = &AdapterInfoFreeMembers;
  procs.adapterGetLimits = &AdapterGetLimits;
  procs.adapterGetFeatures = &AdapterGetFeatures;
  procs.supportedFeaturesFreeMembers = &SupportedFeaturesFreeMembers;
  procs.adapterHasFeature = &AdapterHasFeature;
  procs.deviceGetLimits = &DeviceGetLimits;
  procs.deviceGetFeatures = &DeviceGetFeatures;
  procs.deviceHasFeature = &DeviceHasFeature;
  procs.deviceCreateBuffer = &DeviceCreateBuffer;
  procs.deviceCreateTexture = &DeviceCreateTexture;
}

std::vector<WGPUFeatureName> SessionWebGpu::AdapterFeatures(
    WGPUAdapter adapter) const {
  std::vector<WGPUFeatureName> features;
  if (graphics_.IsWindows()) {
    features.assign(kDirect3D12Features.begin(), kDirect3D12Features.end());
  } else {
    // Elsewhere only the Persona's optional features replace the host's.
    WGPUSupportedFeatures host = WGPU_SUPPORTED_FEATURES_INIT;
    Native().adapterGetFeatures(adapter, &host);
    for (const auto feature : FeaturesOf(host)) {
      if (std::ranges::contains(kDirect3D12Features, feature) ||
          std::ranges::contains(kOtherCompressionFeatures, feature)) {
        features.push_back(feature);
      }
    }
    Native().supportedFeaturesFreeMembers(host);
  }
  for (const auto& [name, feature] : kOptionalFeatures) {
    if (graphics_.webgpu &&
        std::ranges::contains(graphics_.webgpu->optional_features, name)) {
      features.push_back(feature);
    }
  }
  return features;
}

void SessionWebGpu::GetAdapterInfo(WGPUAdapter adapter,
                                   WGPUAdapterInfo& info) const {
  // The host's strings go now; the presented ones are freed with the info.
  Native().adapterInfoFreeMembers(info);
  info.vendor =
      OwnedString(dawn::gpu_info::GetVendorName(graphics_.vendor_id()));
  info.architecture = OwnedString(Architecture(graphics_));
  // Chrome gives pages neither without its developer features.
  info.device = OwnedString("");
  info.description = OwnedString("");
  info.vendorID = graphics_.vendor_id();
  info.deviceID = graphics_.device_id;
  info.backendType = Backend(graphics_.operating_system);
  // Chrome reports a fallback adapter only for a CPU adapter.
  info.adapterType = AdapterType(graphics_.vendor);
  if (graphics_.webgpu) {
    info.subgroupMinSize = graphics_.webgpu->subgroup_min_size;
    info.subgroupMaxSize = graphics_.webgpu->subgroup_max_size;
  }
}

void SessionWebGpu::GetAdapterLimits(WGPULimits& limits) const {
  if (graphics_.IsWindows()) {
    Direct3D12Limits(graphics_, limits, CompatibilityLimits(limits));
  }
}

std::optional<std::string> SessionWebGpu::PrepareDeviceRequest(
    WGPUAdapter adapter,
    wgpu::DeviceDescriptor& descriptor,
    std::vector<wgpu::FeatureName>& required_features) {
  Device device;
  const auto presented = AdapterFeatures(adapter);
  std::vector<wgpu::FeatureName> host_features;
  for (const auto feature : required_features) {
    const auto name = static_cast<WGPUFeatureName>(feature);
    // Blink refuses a feature the presented adapter lacks before asking.
    if (!std::ranges::contains(presented, name)) {
      return "Requested feature is not supported.\n";
    }
    if (Native().adapterHasFeature(adapter, name)) {
      host_features.push_back(feature);
    } else {
      device.features.push_back(name);
    }
  }

  if (descriptor.requiredLimits) {
    // The page's request, the presented adapter's limits and the host's.
    const auto& request =
        *reinterpret_cast<const WGPULimits*>(descriptor.requiredLimits);
    device.limits = request;
    device.limits.nextInChain = nullptr;
    const auto* requested_compatibility = CompatibilityLimits(request);
    if (requested_compatibility) {
      device.compatibility_limits = *requested_compatibility;
      device.compatibility_limits.chain.next = nullptr;
    }

    WGPUCompatibilityModeLimits adapter_compatibility =
        WGPU_COMPATIBILITY_MODE_LIMITS_INIT;
    WGPULimits adapter_limits = WGPU_LIMITS_INIT;
    adapter_limits.nextInChain = &adapter_compatibility.chain;
    Native().adapterGetLimits(adapter, &adapter_limits);
    WGPUCompatibilityModeLimits host_compatibility = adapter_compatibility;
    WGPULimits host = adapter_limits;
    GetAdapterLimits(adapter_limits);

    if (auto refusal =
            RefuseLimits(adapter_limits, adapter_compatibility, device.limits,
                         device.compatibility_limits)) {
      return refusal;
    }
    WGPULimits clamped = device.limits;
    WGPUCompatibilityModeLimits clamped_compatibility =
        device.compatibility_limits;
    for (const RequiredLimit& limit : kRequiredLimits) {
      if (limit.u32) {
        ClampToHost(device.limits.*limit.u32, host.*limit.u32, limit.alignment,
                    clamped.*limit.u32);
      } else if (limit.u64) {
        ClampToHost(device.limits.*limit.u64, host.*limit.u64, limit.alignment,
                    clamped.*limit.u64);
      } else {
        ClampToHost(device.compatibility_limits.*limit.compatibility,
                    host_compatibility.*limit.compatibility, limit.alignment,
                    clamped_compatibility.*limit.compatibility);
      }
    }

    // The C++ structures share the C layout, which Dawn asserts.
    pending_host_limits_ = *reinterpret_cast<wgpu::Limits*>(&clamped);
    pending_host_limits_.nextInChain = nullptr;
    if (requested_compatibility) {
      pending_host_compatibility_limits_ =
          *reinterpret_cast<wgpu::CompatibilityModeLimits*>(
              &clamped_compatibility);
      pending_host_compatibility_limits_.nextInChain = nullptr;
      pending_host_limits_.nextInChain = &pending_host_compatibility_limits_;
    }
    descriptor.requiredLimits = &pending_host_limits_;
  }

  required_features = std::move(host_features);
  pending_device_ = std::move(device);
  return std::nullopt;
}

void SessionWebGpu::FinishDeviceRequest(WGPUDevice device) {
  if (device && pending_device_) {
    devices_[device] = std::move(*pending_device_);
  }
  pending_device_.reset();
}

const SessionWebGpu::Device* SessionWebGpu::FindDevice(
    WGPUDevice device) const {
  const auto found = devices_.find(device);
  return found == devices_.end() ? nullptr : &found->second;
}

void SessionWebGpu::GetDeviceLimits(WGPUDevice device,
                                    WGPULimits& limits) const {
  const Device* presented = FindDevice(device);
  if (!presented) {
    return;
  }
  // The device reports the maxima requested where the host's are lower, and
  // keeps the host's alignments, which its work follows.
  auto* compatibility = CompatibilityLimits(limits);
  for (const RequiredLimit& limit : kRequiredLimits) {
    if (limit.alignment) {
      continue;
    }
    if (limit.u32) {
      RaiseToPresented(presented->limits.*limit.u32, limits.*limit.u32);
    } else if (limit.u64) {
      RaiseToPresented(presented->limits.*limit.u64, limits.*limit.u64);
    } else if (compatibility) {
      RaiseToPresented(presented->compatibility_limits.*limit.compatibility,
                       compatibility->*limit.compatibility);
    }
  }
}

std::vector<WGPUFeatureName> SessionWebGpu::DeviceFeatures(
    WGPUDevice device) const {
  WGPUSupportedFeatures host = WGPU_SUPPORTED_FEATURES_INIT;
  Native().deviceGetFeatures(device, &host);
  std::vector<WGPUFeatureName> features = FeaturesOf(host);
  Native().supportedFeaturesFreeMembers(host);
  if (const Device* presented = FindDevice(device)) {
    features.insert(features.end(), presented->features.begin(),
                    presented->features.end());
  }
  return features;
}

bool SessionWebGpu::MustFailAsOutOfMemory(
    WGPUDevice device,
    const WGPUBufferDescriptor& descriptor) const {
  WGPULimits host = WGPU_LIMITS_INIT;
  Native().deviceGetLimits(device, &host);
  WGPULimits presented = host;
  GetDeviceLimits(device, presented);
  return descriptor.size > host.maxBufferSize &&
         descriptor.size <= presented.maxBufferSize;
}

bool SessionWebGpu::MustFailAsOutOfMemory(
    WGPUDevice device,
    const WGPUTextureDescriptor& descriptor) const {
  WGPULimits host = WGPU_LIMITS_INIT;
  Native().deviceGetLimits(device, &host);
  WGPULimits presented = host;
  GetDeviceLimits(device, presented);
  // WebGL's rule on the GL image of the same bounds: a 2D texture and its
  // layers as an array texture, a 3D one as a 3D texture, and a 1D one as a
  // 2D texture one texel high.
  const GLenum target = descriptor.dimension == WGPUTextureDimension_3D
                            ? GL_TEXTURE_3D
                            : GL_TEXTURE_2D_ARRAY;
  return xrio::MustFailAsOutOfMemory(
      ImagesOf(host), ImagesOf(presented), target, /*level=*/0,
      base::saturated_cast<GLsizei>(descriptor.size.width),
      base::saturated_cast<GLsizei>(descriptor.size.height),
      base::saturated_cast<GLsizei>(descriptor.size.depthOrArrayLayers),
      base::saturated_cast<GLsizei>(descriptor.sampleCount));
}

}  // namespace xrio
