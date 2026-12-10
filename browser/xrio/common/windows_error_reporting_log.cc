// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/common/windows_error_reporting_log.h"

#include <windows.h>

#include <cstdint>
#include <ios>

#include "base/logging.h"

namespace xrio {

void LogErrorReportingHookFailure() {
  using StatusFunction = LONG (*)();
  const auto status = reinterpret_cast<StatusFunction>(::GetProcAddress(
      ::GetModuleHandleW(nullptr), "XrioErrorReportingHookStatus"));
  if (status == nullptr) {
    return;
  }
  const LONG result = status();
  if (result != 0) {
    LOG(ERROR) << "Windows Error Reporting may save a dump of this process: "
                  "the hook that keeps its error mode's SEM_NOGPFAULTERRORBOX "
                  "was not set, or left its page writable, status 0x"
               << std::hex << static_cast<uint32_t>(result);
  }
}

}  // namespace xrio
