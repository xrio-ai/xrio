// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/common/session_hardware.h"

#include <cstdint>

#include "base/test/scoped_command_line.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

TEST(SessionHardwareTest, GivesOnlyRenderersTheReportedMemory) {
  base::test::ScopedCommandLine scoped;
  auto& command_line = *scoped.GetProcessCommandLine();
  command_line.AppendSwitchASCII(kSessionMemorySwitch, "8");
  command_line.AppendSwitchASCII(kSessionPhysicalMemorySwitch, "7278104576");
  // The browser's own isolates keep the host's memory.
  EXPECT_EQ(SessionPhysicalMemory(1), 1u);
  command_line.AppendSwitchASCII("type", "renderer");
  EXPECT_EQ(SessionPhysicalMemory(1), 7'278'104'576u);
  EXPECT_EQ(SessionDeviceMemory(1), 8);
  // Without a reported amount, a renderer's is deviceMemory GiB.
  command_line.RemoveSwitch(kSessionPhysicalMemorySwitch);
  EXPECT_EQ(SessionPhysicalMemory(1), uint64_t{8} * 1024 * 1024 * 1024);
}

}  // namespace
}  // namespace xrio
