// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_WINDOWS_ERROR_REPORTING_LOG_H_
#define XRIO_COMMON_WINDOWS_ERROR_REPORTING_LOG_H_

namespace xrio {

// Says once, in the process's log, that chrome.exe could not keep
// Windows Error Reporting off in this process (windows_error_reporting.h),
// with the status the install gave, so that a dump Windows may then save is
// not left unexplained. Reads the status from chrome.exe's export, since the
// hook is installed there before chrome.dll is loaded; says nothing in a
// process that chrome.exe did not start, as a test binary, or once the
// install succeeded. Called once logging is set up.
void LogErrorReportingHookFailure();

}  // namespace xrio

#endif  // XRIO_COMMON_WINDOWS_ERROR_REPORTING_LOG_H_
