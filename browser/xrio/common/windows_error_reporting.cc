// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/common/windows_error_reporting.h"

#include <windows.h>

#include <winternl.h>

#include <ntstatus.h>

#include <atomic>

#include "sandbox/win/src/service_resolver.h"

namespace xrio {
namespace {

// The information class SetErrorMode writes the process's error mode with,
// which winternl.h does not name. The kernel keeps the mode's
// SEM_FAILCRITICALERRORS bit inverted, as SetErrorMode passes it, and every
// other bit as it is, SEM_NOGPFAULTERRORBOX among them.
constexpr PROCESSINFOCLASS kProcessDefaultHardErrorMode =
    static_cast<PROCESSINFOCLASS>(12);

using NtSetInformationProcessFunction = NTSTATUS(WINAPI*)(HANDLE process,
                                                          PROCESSINFOCLASS
                                                              information_class,
                                                          PVOID information,
                                                          ULONG length);

// The original NtSetInformationProcess, which the thunk's Setup copies here,
// in a page of this module, as chrome_elf keeps its own hook's original. 128
// bytes, which Setup is checked against below.
#pragma section(".xrthunk", read, execute)
__declspec(allocate(".xrthunk")) BYTE g_original[128];

std::atomic<NTSTATUS> g_status{STATUS_UNSUCCESSFUL};

// Whether `process` is this process: the pseudo-handle SetErrorMode passes,
// or a real handle to it. A handle to another process, whose error mode is
// that process's own, is passed through.
// GetProcessId sets the thread's last error for a handle it cannot query,
// which the caller of the service never asked for, so it is put back.
bool IsThisProcess(HANDLE process) {
  if (process == ::GetCurrentProcess()) {
    return true;
  }
  const DWORD last_error = ::GetLastError();
  const bool same = ::GetProcessId(process) == ::GetCurrentProcessId();
  ::SetLastError(last_error);
  return same;
}

// The error mode `information` holds with SEM_NOGPFAULTERRORBOX added, or
// false when it cannot be read, as when a caller passed memory it does not
// have, which the original call then refuses as it would without the hook.
// It is read with ReadProcessMemory, which checks the address and fails,
// rather than by a load under __try, which clang does not guarantee to
// catch when the load faults in the same function. The thread's last error,
// which a failed read sets, is put back.
bool WithNoFaultErrorBox(PVOID information, ULONG* mode) {
  const DWORD last_error = ::GetLastError();
  const bool read = ::ReadProcessMemory(::GetCurrentProcess(), information,
                                        mode, sizeof(*mode), nullptr);
  ::SetLastError(last_error);
  if (!read) {
    return false;
  }
  *mode |= SEM_NOGPFAULTERRORBOX;
  return true;
}

NTSTATUS WINAPI SetInformationKeepingNoFaultErrorBox(
    NtSetInformationProcessFunction original,
    HANDLE process,
    PROCESSINFOCLASS information_class,
    PVOID information,
    ULONG length) {
  ULONG mode = 0;
  if (information_class == kProcessDefaultHardErrorMode &&
      length == sizeof(mode) && information != nullptr &&
      IsThisProcess(process) && WithNoFaultErrorBox(information, &mode)) {
    return original(process, information_class, &mode, length);
  }
  return original(process, information_class, information, length);
}

#if defined(_WIN64)
// On 64-bit Windows the patched service calls this, without the original,
// which it finds in `g_original`; on 32-bit it calls the function above
// directly, as chrome_elf's hook has it.
NTSTATUS WINAPI SetInformationKeepingNoFaultErrorBox64(
    HANDLE process,
    PROCESSINFOCLASS information_class,
    PVOID information,
    ULONG length) {
  return SetInformationKeepingNoFaultErrorBox(
      reinterpret_cast<NtSetInformationProcessFunction>(&g_original[0]),
      process, information_class, information, length);
}
#endif  // defined(_WIN64)

// A Win32 error as an NTSTATUS, of the facility NTSTATUS gives Win32 codes.
NTSTATUS FromLastError() {
  return static_cast<NTSTATUS>(0xC0070000u | (::GetLastError() & 0xFFFFu));
}

NTSTATUS Install() {
  sandbox::ServiceResolverThunk thunk(::GetCurrentProcess(),
                                      /*relaxed=*/false);
  if (sizeof(g_original) < thunk.GetThunkSize()) {
    return STATUS_BUFFER_TOO_SMALL;
  }
  thunk.AllowLocalPatches();

  DWORD protection = 0;
  if (!::VirtualProtect(g_original, sizeof(g_original), PAGE_EXECUTE_READWRITE,
                        &protection)) {
    return FromLastError();
  }
#if defined(_WIN64)
  void* entry_point =
      reinterpret_cast<void*>(&SetInformationKeepingNoFaultErrorBox64);
#else
  void* entry_point =
      reinterpret_cast<void*>(&SetInformationKeepingNoFaultErrorBox);
#endif  // defined(_WIN64)
  // Setup refuses a service whose code is not the system call it knows, as
  // when other software has hooked it first, and patches nothing then.
  const NTSTATUS status =
      thunk.Setup(::GetModuleHandleW(L"ntdll.dll"), "NtSetInformationProcess",
                  entry_point, g_original, sizeof(g_original), nullptr);
  // The original is only run from here on, never written.
  ::VirtualProtect(g_original, sizeof(g_original), PAGE_EXECUTE_READ,
                   &protection);
  return status;
}

}  // namespace

NTSTATUS KeepErrorReportingOff() {
  static const NTSTATUS status = [] {
    const NTSTATUS installed = Install();
    g_status.store(installed, std::memory_order_relaxed);
    return installed;
  }();
  return status;
}

}  // namespace xrio

extern "C" __declspec(dllexport) NTSTATUS XrioErrorReportingHookStatus() {
  return xrio::g_status.load(std::memory_order_relaxed);
}
