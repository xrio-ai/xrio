// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/common/session_graphics.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <utility>

#include "base/containers/span.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/values.h"
#include "src/dawn/common/GPUInfo.h"

namespace xrio {
namespace {

using OperatingSystem = SessionGraphics::OperatingSystem;
using Vendor = SessionGraphics::Vendor;
using DisplayServer = SessionGraphics::DisplayServer;

constexpr std::array<std::pair<OperatingSystem, std::string_view>, 3>
    kOperatingSystems = {{
        {OperatingSystem::kWindows, "windows"},
        {OperatingSystem::kMacos, "macos"},
        {OperatingSystem::kLinux, "linux"},
    }};

constexpr std::array<std::pair<DisplayServer, std::string_view>, 2>
    kDisplayServers = {{
        {DisplayServer::kWayland, "wayland"},
        {DisplayServer::kX11, "x11"},
    }};

constexpr std::array<Vendor, 4> kVendors = {Vendor::kNvidia, Vendor::kAmd,
                                            Vendor::kIntel, Vendor::kQualcomm};

constexpr std::array<int, 4> kMaxSamples = {4, 8, 16, 32};

constexpr std::array<int, 7> kSubgroupSizes = {0, 4, 8, 16, 32, 64, 128};

constexpr std::array<std::string_view, 7> kOptionalFeatures = {
    "timestamp-query",
    "shader-f16",
    "subgroups",
    "subgroup-size-control",
    "bgra8unorm-storage",
    "texture-formats-tier2",
    "texture-compression-unaligned"};

// Commas would split ANGLE's renderer string, and only printable ASCII fits
// the 127 bytes ANGLE copies, so the Persona's description holds neither.
bool IsDescription(std::string_view description) {
  return !description.empty() && description.size() <= 127 &&
         description.front() != ' ' && description.back() != ' ' &&
         std::ranges::all_of(description, [](char c) {
           return c >= ' ' && c <= '~' && c != ',';
         });
}

std::optional<uint32_t> Unsigned(const base::DictValue& object,
                                 std::string_view key) {
  const auto value = object.FindDouble(key);
  if (!value || *value < 0 || *value > UINT32_MAX ||
      std::trunc(*value) != *value) {
    return std::nullopt;
  }
  return static_cast<uint32_t>(*value);
}

std::optional<int> OneOf(const base::DictValue& object,
                         std::string_view key,
                         base::span<const int> allowed) {
  const auto value = object.FindInt(key);
  if (!value || !std::ranges::contains(allowed, *value)) {
    return std::nullopt;
  }
  return value;
}

std::optional<SessionGraphics::WebGpu> DecodeWebGpu(
    const base::DictValue& object) {
  SessionGraphics::WebGpu webgpu;
  const auto min_size = OneOf(object, "subgroupMinSize", kSubgroupSizes);
  const auto max_size = OneOf(object, "subgroupMaxSize", kSubgroupSizes);
  const auto* features = object.FindList("optionalFeatures");
  if (!min_size || !max_size || *min_size > *max_size || !features) {
    return std::nullopt;
  }
  webgpu.subgroup_min_size = *min_size;
  webgpu.subgroup_max_size = *max_size;
  for (const auto& feature : *features) {
    if (!feature.is_string() ||
        !std::ranges::contains(kOptionalFeatures, feature.GetString()) ||
        std::ranges::contains(webgpu.optional_features, feature.GetString())) {
      return std::nullopt;
    }
    webgpu.optional_features.push_back(feature.GetString());
  }
  return webgpu;
}

}  // namespace

// static
uint32_t SessionGraphics::VendorId(Vendor vendor) {
  switch (vendor) {
    case Vendor::kNvidia:
      return 0x10de;
    case Vendor::kAmd:
      return 0x1002;
    case Vendor::kIntel:
      return 0x8086;
    case Vendor::kQualcomm:
      // "QCOM", as Windows reports it.
      return 0x4d4f4351;
  }
}

// static
std::optional<Vendor> SessionGraphics::VendorOf(uint32_t vendor_id) {
  const auto found = std::ranges::find(kVendors, vendor_id, &VendorId);
  return found == kVendors.end() ? std::nullopt : std::optional(*found);
}

// static
std::optional<OperatingSystem> SessionGraphics::OperatingSystemNamed(
    std::string_view name) {
  const auto found =
      std::ranges::find(kOperatingSystems, name,
                        &std::pair<OperatingSystem, std::string_view>::second);
  return found == kOperatingSystems.end() ? std::nullopt
                                          : std::optional(found->first);
}

// static
std::optional<DisplayServer> SessionGraphics::DisplayServerNamed(
    std::string_view name) {
  const auto found =
      std::ranges::find(kDisplayServers, name,
                        &std::pair<DisplayServer, std::string_view>::second);
  return found == kDisplayServers.end() ? std::nullopt
                                        : std::optional(found->first);
}

// static
bool SessionGraphics::PresentsOnLinux(Vendor vendor,
                                      uint32_t device_id,
                                      DisplayServer display_server) {
  constexpr uint32_t kIntel = dawn::gpu_info::kVendorID_Intel;
  constexpr uint32_t kNvidia = dawn::gpu_info::kVendorID_Nvidia;
  switch (vendor) {
    case Vendor::kIntel:
      switch (dawn::gpu_info::GetIntelGen(kIntel, device_id)) {
        case dawn::gpu_info::IntelGen::Gen9:
          // Dawn's Gen9 holds Gemini Lake (0x31xx) and, with Cannon Lake,
          // Broxton (0x5Axx), whose low-power cores have ASTC HDR.
          return (device_id & 0xff00) != 0x3100 &&
                 (device_id & 0xff00) != 0x5a00;
        case dawn::gpu_info::IntelGen::Gen11:
          return true;
        default:
          return false;
      }
    case Vendor::kNvidia:
      return display_server == DisplayServer::kX11 &&
             (dawn::gpu_info::IsNvidiaTuring(kNvidia, device_id) ||
              dawn::gpu_info::IsNvidiaAmpere(kNvidia, device_id) ||
              dawn::gpu_info::IsNvidiaLovelace(kNvidia, device_id) ||
              dawn::gpu_info::IsNvidiaBlackwell(kNvidia, device_id));
    case Vendor::kAmd:
    case Vendor::kQualcomm:
      return false;
  }
}

// static
bool SessionGraphics::IntelHasAstcHdr(uint32_t device_id) {
  return dawn::gpu_info::GetIntelGen(dawn::gpu_info::kVendorID_Intel,
                                     device_id) ==
         dawn::gpu_info::IntelGen::Gen11;
}

std::string EncodeSessionGraphics(const SessionGraphics& graphics) {
  base::DictValue object;
  for (const auto& [operating_system, name] : kOperatingSystems) {
    if (operating_system == graphics.operating_system) {
      object.Set("operatingSystem", name);
    }
  }
  object.Set("vendorId", static_cast<double>(graphics.vendor_id()));
  object.Set("deviceId", static_cast<double>(graphics.device_id));
  object.Set("description", graphics.description);
  object.Set("maxSamples", graphics.max_samples);
  if (graphics.webgpu) {
    base::ListValue features;
    for (const auto& feature : graphics.webgpu->optional_features) {
      features.Append(feature);
    }
    object.Set("webgpu",
               base::DictValue()
                   .Set("subgroupMinSize", graphics.webgpu->subgroup_min_size)
                   .Set("subgroupMaxSize", graphics.webgpu->subgroup_max_size)
                   .Set("optionalFeatures", std::move(features)));
  } else {
    object.Set("webgpu", base::Value());
  }
  object.Set("displayServer", base::Value());
  for (const auto& [display_server, name] : kDisplayServers) {
    if (display_server == graphics.display_server) {
      object.Set("displayServer", name);
    }
  }
  return base::WriteJson(object).value_or(std::string());
}

std::optional<SessionGraphics> DecodeSessionGraphics(std::string_view encoded) {
  const auto object = base::JSONReader::ReadDict(encoded, base::JSON_PARSE_RFC);
  if (!object || object->size() != 7) {
    return std::nullopt;
  }
  SessionGraphics graphics;
  const auto* name = object->FindString("operatingSystem");
  const auto operating_system =
      name ? SessionGraphics::OperatingSystemNamed(*name) : std::nullopt;
  const auto vendor_id = Unsigned(*object, "vendorId");
  const auto vendor =
      vendor_id ? SessionGraphics::VendorOf(*vendor_id) : std::nullopt;
  const auto device_id = Unsigned(*object, "deviceId");
  const auto* description = object->FindString("description");
  const auto max_samples = OneOf(*object, "maxSamples", kMaxSamples);
  if (!operating_system || !vendor || !device_id || *device_id == 0 ||
      !description || !IsDescription(*description) || !max_samples) {
    return std::nullopt;
  }
  graphics.operating_system = *operating_system;
  graphics.vendor = *vendor;
  graphics.device_id = *device_id;
  graphics.description = *description;
  graphics.max_samples = *max_samples;

  const auto* webgpu = object->Find("webgpu");
  if (!webgpu) {
    return std::nullopt;
  }
  if (webgpu->is_dict()) {
    graphics.webgpu = DecodeWebGpu(webgpu->GetDict());
    if (!graphics.webgpu) {
      return std::nullopt;
    }
  } else if (!webgpu->is_none()) {
    return std::nullopt;
  }

  // A Linux Persona names its display server, and no other does.
  const auto* display_server = object->Find("displayServer");
  if (!display_server) {
    return std::nullopt;
  }
  if (display_server->is_string()) {
    graphics.display_server =
        SessionGraphics::DisplayServerNamed(display_server->GetString());
    if (!graphics.display_server) {
      return std::nullopt;
    }
  } else if (!display_server->is_none()) {
    return std::nullopt;
  }
  if (graphics.display_server.has_value() != graphics.IsLinux()) {
    return std::nullopt;
  }
  return graphics;
}

}  // namespace xrio
