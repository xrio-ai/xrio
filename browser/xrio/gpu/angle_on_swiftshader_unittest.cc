// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/gpu/angle_on_swiftshader.h"

#include <initializer_list>
#include <string>
#include <utility>

#include "base/command_line.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

// A GPU process's command line with these switches and their values.
base::CommandLine GpuCommandLine(
    std::initializer_list<std::pair<std::string, std::string>> switches) {
  base::CommandLine command_line(base::CommandLine::NO_PROGRAM);
  for (const auto& [name, value] : switches) {
    command_line.AppendSwitchASCII(name, value);
  }
  return command_line;
}

// Headless Chrome asks for ANGLE on SwiftShader for WebGL with both switches,
// and so does the GPU process's own fallback to SwiftShader.
TEST(AngleOnSwiftShaderTest, SwiftShaderForWebGl) {
  EXPECT_TRUE(RequestsAngleOnSwiftShader(GpuCommandLine(
      {{"use-gl", "angle"}, {"use-angle", "swiftshader-webgl"}})));
}

TEST(AngleOnSwiftShaderTest, SwiftShader) {
  EXPECT_TRUE(RequestsAngleOnSwiftShader(
      GpuCommandLine({{"use-gl", "angle"}, {"use-angle", "swiftshader"}})));
  EXPECT_TRUE(RequestsAngleOnSwiftShader(
      GpuCommandLine({{"use-angle", "swiftshader"}})));
}

// Other GL implementations keep Chromium's own order, though some start threads
// too, such as ANGLE on a hardware Vulkan driver: a sandbox that cannot start
// over their threads is a failure, which the GPU process reports, and which
// --gpu-sandbox-failures-fatal makes fatal.
TEST(AngleOnSwiftShaderTest, OtherImplementations) {
  EXPECT_FALSE(RequestsAngleOnSwiftShader(GpuCommandLine({})));
  EXPECT_FALSE(
      RequestsAngleOnSwiftShader(GpuCommandLine({{"use-angle", "vulkan"}})));
  EXPECT_FALSE(
      RequestsAngleOnSwiftShader(GpuCommandLine({{"use-angle", "gl"}})));
  EXPECT_FALSE(
      RequestsAngleOnSwiftShader(GpuCommandLine({{"use-gl", "disabled"}})));
}

}  // namespace
}  // namespace xrio
