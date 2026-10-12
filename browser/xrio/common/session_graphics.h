// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_GRAPHICS_H_
#define XRIO_COMMON_SESSION_GRAPHICS_H_

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace xrio {

// The GPU a Session presents and the values its Persona holds about it. The
// GPU service derives every other WebGL and WebGPU value from these, as Chrome
// derives them from the operating system's graphics stack.
struct SessionGraphics {
  enum class OperatingSystem { kWindows, kMacos, kLinux };
  enum class Vendor { kNvidia, kAmd, kIntel, kQualcomm };

  // The WebGPU adapter's values that differ between GPUs.
  struct WebGpu {
    // Zero for an adapter without subgroups.
    int subgroup_min_size = 0;
    int subgroup_max_size = 0;
    // Names from the WebGPU features that differ between Direct3D 12 GPUs.
    std::vector<std::string> optional_features;

    bool operator==(const WebGpu&) const = default;
  };

  // The PCI vendor id the operating system reports for the vendor.
  static uint32_t VendorId(Vendor vendor);
  static std::optional<Vendor> VendorOf(uint32_t vendor_id);
  // The operating system a Persona names.
  static std::optional<OperatingSystem> OperatingSystemNamed(
      std::string_view name);

  bool IsWindows() const {
    return operating_system == OperatingSystem::kWindows;
  }
  uint32_t vendor_id() const { return VendorId(vendor); }

  OperatingSystem operating_system = OperatingSystem::kWindows;
  Vendor vendor = Vendor::kIntel;
  uint32_t device_id = 0;
  // The adapter description the driver gives, without commas.
  std::string description;
  // WebGL 2's MAX_SAMPLES.
  int max_samples = 4;
  // Absent where a page gets no WebGPU adapter.
  std::optional<WebGpu> webgpu;

  bool operator==(const SessionGraphics&) const = default;
};

std::string EncodeSessionGraphics(const SessionGraphics& graphics);

// The GPU service holds what the browser encoded for each renderer's channel,
// and decodes it as strictly as it would anything it receives: anything outside
// the Persona's bounds decodes to nothing.
std::optional<SessionGraphics> DecodeSessionGraphics(std::string_view encoded);

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_GRAPHICS_H_
