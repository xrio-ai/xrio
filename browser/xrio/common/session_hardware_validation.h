// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_HARDWARE_VALIDATION_H_
#define XRIO_COMMON_SESSION_HARDWARE_VALIDATION_H_

#include <cstdint>

namespace xrio {

// The navigator.deviceMemory that Chrome on a desktop gives for
// `physical_memory`, the bytes the operating system reports (a Persona holds
// 1 GiB to 4 TiB): it drops any part of a MiB, rounds the MiB to the nearer
// power of two (the lower one when both are as near), and clamps the GiB to
// 2..32, as blink::ApproximatedDeviceMemory computes it.
// SessionHardwareValidationTest holds this to that class.
double DesktopDeviceMemory(uint64_t physical_memory);

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_HARDWARE_VALIDATION_H_
