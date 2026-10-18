// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include "xrio/common/session_hardware_validation.h"

#include <cstdint>

#include "base/system/sys_info.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/common/device_memory/approximated_device_memory.h"

namespace xrio {
namespace {

constexpr uint64_t kMiB = 1024 * 1024;

class SessionHardwareValidationTest : public testing::Test {
 protected:
  // Leaves Blink's process-wide value as the host gives it, as
  // ApproximatedDeviceMemory::Initialize() would, however a test ends.
  void TearDown() override {
    blink::ApproximatedDeviceMemory::SetPhysicalMemoryMBForTesting(
        base::SysInfo::AmountOfTotalPhysicalMemory().InMiB());
  }
};

void ExpectChromesDeviceMemory(uint64_t mib) {
  blink::ApproximatedDeviceMemory::SetPhysicalMemoryMBForTesting(mib);
  const float chrome =
      blink::ApproximatedDeviceMemory::GetApproximatedDeviceMemory();
  ASSERT_EQ(DesktopDeviceMemory(mib * kMiB), chrome) << mib;
  // Chrome drops a part of a MiB.
  ASSERT_EQ(DesktopDeviceMemory((mib + 1) * kMiB - 1), chrome) << mib;
}

TEST_F(SessionHardwareValidationTest, RoundsReportedMemoryAsChromeDoes) {
  // Every whole MiB from a Persona's least, 1 GiB, to well past the 32 GiB
  // Chrome clamps to, then larger amounts up to a Persona's largest, 4 TiB.
  for (uint64_t mib = 1024; mib <= 64 * 1024; ++mib) {
    ASSERT_NO_FATAL_FAILURE(ExpectChromesDeviceMemory(mib));
  }
  for (uint64_t gib : {128, 1024, 4096}) {
    ASSERT_NO_FATAL_FAILURE(ExpectChromesDeviceMemory(gib * 1024));
  }
}

}  // namespace
}  // namespace xrio
