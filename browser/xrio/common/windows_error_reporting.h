// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_WINDOWS_ERROR_REPORTING_H_
#define XRIO_COMMON_WINDOWS_ERROR_REPORTING_H_

#include "base/win/windows_types.h"

namespace xrio {

// Keeps Windows Error Reporting away from this process's crashes for as long
// as it runs. Windows Error Reporting saves a dump of a crashed process's
// memory, which holds the data of the pages and Sessions it served, unless
// the process's error mode has SEM_NOGPFAULTERRORBOX when it crashes. Setting
// the flag once is not enough: Windows' own GetLongPathNameW, PathFileExistsW
// and DirectWrite's file opening each save the process's error mode, set one
// without the flag and set the saved one back, and two of them on different
// threads at once leave the mode without the flag for good.
//
// So this hooks ntdll's NtSetInformationProcess in this process, through the
// sandbox's ServiceResolverThunk, so that every write of this process's own
// error mode keeps SEM_NOGPFAULTERRORBOX. Every other call, and every other
// bit of the mode, passes through unchanged. It installs the hook once,
// however often it is called, and gives what the install gave:
// STATUS_SUCCESS; the status the patch failed with, the process then running
// as it would without the hook; or, when the hook is in place but the page
// that holds the original service could not be made read-only again, the
// status of that. It does not set the flag itself.
NTSTATUS KeepErrorReportingOff();

}  // namespace xrio

// What KeepErrorReportingOff gave in this process, or STATUS_UNSUCCESSFUL
// before it ran. Exported by chrome.exe, so that chrome.dll can log a failed
// install once its logging is set up.
extern "C" __declspec(dllexport) NTSTATUS XrioErrorReportingHookStatus();

#endif  // XRIO_COMMON_WINDOWS_ERROR_REPORTING_H_
