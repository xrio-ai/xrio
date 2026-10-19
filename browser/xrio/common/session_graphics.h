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
  // The display server Chrome on Linux draws through, which chooses ANGLE's
  // backend for WebGL: OpenGL ES under Wayland, desktop OpenGL under X11.
  enum class DisplayServer { kWayland, kX11 };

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
  // The display server a Linux Persona names.
  static std::optional<DisplayServer> DisplayServerNamed(std::string_view name);
  // Whether the GPU service presents WebGL for a GPU on Linux under a display
  // server. Chrome's values were measured on Intel's Ice Lake (Gen11) and an
  // NVIDIA RTX 4060 Ti (Lovelace) under X11:
  // - Intel's Gen11, and Gen9's big cores (Skylake to Comet Lake), under
  //   either. Mesa's iris driver gives them the same limits, and Gen9 no
  //   ASTC HDR, which Mesa's format table starts at Gen11 (LinuxGl).
  // - NVIDIA's Turing to Blackwell under X11, which its current driver serves
  //   and gives the same OpenGL limits, as the one measured is assumed to.
  // Not Intel's Gen8, which Mesa gives no ASTC, and with it no OpenGL ES 3.2;
  // nor Gen9's low-power Gemini Lake and Broxton, which have ASTC HDR; nor
  // Gen7 and older, which Mesa's crocus driver runs at a lower OpenGL
  // version; nor Gen12 and newer, to which Chrome on Linux gives a WebGPU
  // adapter. Not AMD's GPUs, nor NVIDIA's under Wayland, nor its older
  // architectures. Generations and architectures are Dawn's, by device id.
  static bool PresentsOnLinux(Vendor vendor,
                              uint32_t device_id,
                              DisplayServer display_server);
  // Of the Intel GPUs presented, whether Mesa gives it ASTC HDR: Gen11 does,
  // and Gen9's big cores do not.
  static bool IntelHasAstcHdr(uint32_t device_id);

  bool IsWindows() const {
    return operating_system == OperatingSystem::kWindows;
  }
  bool IsLinux() const { return operating_system == OperatingSystem::kLinux; }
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
  // Present exactly for Linux.
  std::optional<DisplayServer> display_server;

  bool operator==(const SessionGraphics&) const = default;
};

std::string EncodeSessionGraphics(const SessionGraphics& graphics);

// The GPU service holds what the browser encoded for each renderer's channel,
// and decodes it as strictly as it would anything it receives: anything outside
// the Persona's bounds decodes to nothing.
std::optional<SessionGraphics> DecodeSessionGraphics(std::string_view encoded);

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_GRAPHICS_H_
