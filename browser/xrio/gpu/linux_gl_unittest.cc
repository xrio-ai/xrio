// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/gpu/linux_gl.h"

#include <algorithm>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>

#include "testing/gtest/include/gtest/gtest.h"
#include "ui/gfx/extension_set.h"
#include "ui/gl/gl_bindings.h"
#include "xrio/common/session_graphics.h"

namespace xrio {
namespace {

using DisplayServer = SessionGraphics::DisplayServer;
using Vendor = SessionGraphics::Vendor;

SessionGraphics Linux(Vendor vendor,
                      uint32_t device_id,
                      std::string_view description,
                      int max_samples,
                      DisplayServer display_server) {
  return {.operating_system = SessionGraphics::OperatingSystem::kLinux,
          .vendor = vendor,
          .device_id = device_id,
          .description = std::string(description),
          .max_samples = max_samples,
          .display_server = display_server};
}

// The GPUs Chrome on Linux was measured on: a laptop's Intel Ice Lake
// graphics under Wayland and under X11, and a desktop's NVIDIA GeForce RTX
// 4060 Ti under X11.
SessionGraphics IntelWayland() {
  return Linux(Vendor::kIntel, 0x8a56, "Mesa Intel(R) UHD Graphics (ICL GT1)",
               16, DisplayServer::kWayland);
}
SessionGraphics IntelX11() {
  return Linux(Vendor::kIntel, 0x8a56, "Mesa Intel(R) UHD Graphics (ICL GT1)",
               16, DisplayServer::kX11);
}
SessionGraphics NvidiaX11() {
  return Linux(Vendor::kNvidia, 0x2803, "NVIDIA GeForce RTX 4060 Ti/PCIe/SSE2",
               8, DisplayServer::kX11);
}

// The acceptance probe's vertex shader.
constexpr std::string_view kProbeShader =
    "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";

TEST(LinuxGlTest, NamesTheGpuAsAngleOnTheDriverDoes) {
  const auto wayland = LinuxGl::For(IntelWayland());
  const auto x11 = LinuxGl::For(IntelX11());
  const auto nvidia = LinuxGl::For(NvidiaX11());
  ASSERT_TRUE(wayland && x11 && nvidia);
  EXPECT_EQ(wayland->UnmaskedVendor(), "Google Inc. (Intel)");
  EXPECT_EQ(
      wayland->UnmaskedRenderer(IntelWayland().description),
      "ANGLE (Intel, Mesa Intel(R) UHD Graphics (ICL GT1), OpenGL ES 3.2)");
  EXPECT_EQ(x11->UnmaskedVendor(), "Google Inc. (Intel)");
  EXPECT_EQ(x11->UnmaskedRenderer(IntelX11().description),
            "ANGLE (Intel, Mesa Intel(R) UHD Graphics (ICL GT1), OpenGL 4.6)");
  EXPECT_EQ(nvidia->UnmaskedVendor(), "Google Inc. (NVIDIA Corporation)");
  EXPECT_EQ(nvidia->UnmaskedRenderer(NvidiaX11().description),
            "ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4060 Ti/PCIe/SSE2, "
            "OpenGL 4.5.0)");
}

TEST(LinuxGlTest, GivesEachDriversLimits) {
  const auto mesa = LinuxGl::For(IntelX11());
  const auto nvidia = LinuxGl::For(NvidiaX11());
  ASSERT_TRUE(mesa && nvidia);
  EXPECT_EQ(mesa->parameters().Get(GL_MAX_TEXTURE_SIZE), 16384);
  EXPECT_EQ(nvidia->parameters().Get(GL_MAX_TEXTURE_SIZE), 32768);
  EXPECT_EQ(mesa->parameters().At(GL_ALIASED_LINE_WIDTH_RANGE).components[1],
            7.375);
  EXPECT_EQ(nvidia->parameters().Get(GL_MAX_3D_TEXTURE_SIZE), 16384);
  EXPECT_EQ(mesa->parameters().Get(GL_UNIFORM_BUFFER_OFFSET_ALIGNMENT), 32);
  EXPECT_EQ(nvidia->parameters().Get(GL_UNIFORM_BUFFER_OFFSET_ALIGNMENT), 256);
  // libANGLE caps multiview at 4 views on every backend, whatever the
  // drivers' 16 viewports would give.
  EXPECT_EQ(mesa->parameters().Get(GL_MAX_VIEWS_OVR), 4);
  EXPECT_EQ(nvidia->parameters().Get(GL_MAX_VIEWS_OVR), 4);
  // WebGL 2's own parameters are not WebGL 1's.
  EXPECT_FALSE(mesa->parameters().Find(GL_MAX_3D_TEXTURE_SIZE, false));
  EXPECT_TRUE(mesa->parameters().Find(GL_MAX_3D_TEXTURE_SIZE, true));
  // The display server chooses the backend, not the limits.
  const auto wayland = LinuxGl::For(IntelWayland());
  ASSERT_TRUE(wayland);
  EXPECT_EQ(wayland->parameters().Get(GL_MAX_VARYING_VECTORS),
            mesa->parameters().Get(GL_MAX_VARYING_VECTORS));
  // NVIDIA's driver reports lowp and mediump floats at half precision.
  EXPECT_TRUE(nvidia->ReportsHalfPrecisionFloats());
  EXPECT_FALSE(mesa->ReportsHalfPrecisionFloats());
  EXPECT_FALSE(wayland->ReportsHalfPrecisionFloats());
}

TEST(LinuxGlTest, OffersWhatEachBackendAndDriverOffer) {
  const auto wayland = LinuxGl::For(IntelWayland());
  const auto x11 = LinuxGl::For(IntelX11());
  const auto nvidia = LinuxGl::For(NvidiaX11());
  ASSERT_TRUE(wayland && x11 && nvidia);
  EXPECT_TRUE(std::ranges::contains(wayland->HiddenExtensions(),
                                    "GL_ANGLE_polygon_mode"));
  EXPECT_TRUE(std::ranges::contains(wayland->HiddenExtensions(),
                                    "GL_OVR_multiview2"));
  EXPECT_TRUE(x11->HiddenExtensions().empty());
  EXPECT_TRUE(std::ranges::contains(nvidia->HiddenExtensions(),
                                    "GL_KHR_texture_compression_astc_ldr"));
  // The provoking vertex, which ANGLE builds only on desktop OpenGL, whether
  // or not the host's ANGLE offers it.
  EXPECT_TRUE(std::ranges::contains(wayland->HiddenExtensions(),
                                    "GL_ANGLE_provoking_vertex"));
  EXPECT_FALSE(std::ranges::contains(nvidia->HiddenExtensions(),
                                     "GL_ANGLE_provoking_vertex"));
}

// Mesa gives Intel's Gen9 big cores ASTC LDR but not HDR, which starts at
// Gen11, on either backend; and everything else as Ice Lake.
TEST(LinuxGlTest, HidesAstcHdrWhereTheGpuLacksIt) {
  constexpr std::string_view kHdr = "GL_KHR_texture_compression_astc_hdr";
  for (const DisplayServer display_server :
       {DisplayServer::kWayland, DisplayServer::kX11}) {
    const auto kaby_lake = LinuxGl::For(Linux(
        Vendor::kIntel, 0x5917, "Mesa Intel(R) UHD Graphics 620 (KBL GT2)", 16,
        display_server));
    const auto ice_lake = LinuxGl::For(display_server == DisplayServer::kWayland
                                           ? IntelWayland()
                                           : IntelX11());
    ASSERT_TRUE(kaby_lake && ice_lake);
    EXPECT_TRUE(std::ranges::contains(kaby_lake->HiddenExtensions(), kHdr));
    EXPECT_FALSE(std::ranges::contains(ice_lake->HiddenExtensions(), kHdr));
    EXPECT_FALSE(std::ranges::contains(kaby_lake->HiddenExtensions(),
                                       "GL_KHR_texture_compression_astc_ldr"));
    for (const auto extension : ice_lake->HiddenExtensions()) {
      EXPECT_TRUE(std::ranges::contains(kaby_lake->HiddenExtensions(),
                                        extension))
          << extension;
    }
    EXPECT_EQ(kaby_lake->UnmaskedRenderer("x"),
              ice_lake->UnmaskedRenderer("x"));
  }
}

// GPUs and display servers the gate refuses get no presentation.
TEST(LinuxGlTest, PresentsNoGpuOrDisplayServerTheGateRefuses) {
  EXPECT_FALSE(LinuxGl::For(Linux(Vendor::kAmd, 0x7480, "AMD Radeon RX 7600",
                                  8, DisplayServer::kWayland)));
  EXPECT_FALSE(LinuxGl::For(Linux(Vendor::kAmd, 0x7480, "AMD Radeon RX 7600",
                                  8, DisplayServer::kX11)));
  EXPECT_FALSE(LinuxGl::For(Linux(Vendor::kNvidia, 0x2882,
                                  "NVIDIA GeForce RTX 4060/PCIe/SSE2", 8,
                                  DisplayServer::kWayland)));
  // Intel's Gen12, with a WebGPU adapter, Gen8, without ASTC, and Gen7, on
  // crocus.
  EXPECT_FALSE(LinuxGl::For(Linux(Vendor::kIntel, 0x1616,
                                  "Mesa Intel(R) HD Graphics 5500 (BDW GT2)",
                                  16, DisplayServer::kWayland)));
  EXPECT_FALSE(LinuxGl::For(Linux(Vendor::kIntel, 0x9a49,
                                  "Mesa Intel(R) Iris(R) Xe Graphics (TGL GT2)",
                                  16, DisplayServer::kWayland)));
  EXPECT_FALSE(LinuxGl::For(Linux(Vendor::kIntel, 0x0166,
                                  "Mesa Intel(R) HD Graphics 4000 (IVB GT2)",
                                  16, DisplayServer::kX11)));
  SessionGraphics windows = IntelX11();
  windows.operating_system = SessionGraphics::OperatingSystem::kWindows;
  windows.display_server.reset();
  EXPECT_FALSE(LinuxGl::For(windows));
}

// WEBGL_debug_shaders gives what Chrome on Linux gave for the probe's shader,
// in WebGL 1 and WebGL 2: ESSL under Wayland, with each constant's precision
// recorded, and GLSL 4.50 under X11, where NVIDIA's driver also gets its
// vector constructors' arguments scalarized.
TEST(LinuxGlTest, TranslatesAsChromeOnLinux) {
  struct Case {
    SessionGraphics graphics;
    std::string_view translated;
  };
  const Case cases[] = {
      {IntelWayland(),
       "attribute highp vec2 _up;\n"
       "void main(){\n"
       "  (gl_Position = vec4(0.0, 0.0, 0.0, 0.0));\n"
       "  const highp float sbbb = 0.0;\n"
       "  const highp float sbbc = 1.0;\n"
       "  (gl_Position = vec4(_up, sbbb, sbbc));\n"
       "}\n"},
      {IntelX11(),
       "#version 450\n"
       "in vec2 _up;\n"
       "void main(){\n"
       "  (gl_Position = vec4(0.0, 0.0, 0.0, 0.0));\n"
       "  (gl_Position = vec4(_up, 0.0, 1.0));\n"
       "}\n"},
      {NvidiaX11(),
       "#version 450\n"
       "vec4 sbbb(in vec2 sbbc, in float sbbd, in float sbbe){\n"
       "  return vec4(sbbc.x, sbbc.y, sbbd, sbbe);\n"
       "}\n"
       "in vec2 _up;\n"
       "void main(){\n"
       "  (gl_Position = vec4(0.0, 0.0, 0.0, 0.0));\n"
       "  (gl_Position = sbbb(_up, 0.0, 1.0));\n"
       "}\n"},
  };
  for (const Case& test : cases) {
    const auto linux_gl = LinuxGl::For(test.graphics);
    ASSERT_TRUE(linux_gl);
    for (const bool webgl2 : {false, true}) {
      EXPECT_EQ(linux_gl->Translate(test.graphics.max_samples, GL_VERTEX_SHADER,
                                    webgl2, kProbeShader, gfx::ExtensionSet()),
                test.translated)
          << test.graphics.description << " WebGL " << (webgl2 ? 2 : 1);
    }
  }
  // A shader that does not compile gives no text, as in Chrome.
  const auto x11 = LinuxGl::For(IntelX11());
  EXPECT_EQ(x11->Translate(16, GL_VERTEX_SHADER, false, "void main(){ x; }",
                           gfx::ExtensionSet()),
            "");
}

}  // namespace
}  // namespace xrio
