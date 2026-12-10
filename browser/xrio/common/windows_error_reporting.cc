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

// kernelbase's CompareObjectHandles, of Windows 10 1607 and later, found as
// the hook is installed, so that the hook itself never asks the loader for a
// function while its caller may hold the loader's lock.
using CompareObjectHandlesFunction = BOOL(WINAPI*)(HANDLE first,
                                                   HANDLE second);
CompareObjectHandlesFunction g_compare_object_handles = nullptr;

// Reads the error mode a caller passed at `information` into `mode`, or
// gives false when it cannot be read, as when the caller passed memory it
// does not have. It is read with ReadProcessMemory, which checks the
// address and fails, rather than by a load under __try, which clang does not
// guarantee to catch when the load faults in the same function. The
// thread's last error, which a failed read sets, is put back.
bool ReadMode(PVOID information, ULONG* mode) {
  const DWORD last_error = ::GetLastError();
  const bool read = ::ReadProcessMemory(::GetCurrentProcess(), information,
                                        mode, sizeof(*mode), nullptr);
  ::SetLastError(last_error);
  return read;
}

// Writes the error mode a caller passed at `information` for this process,
// open as `process`, with SEM_NOGPFAULTERRORBOX added. The service is given
// the hook's own copy, never the caller's buffer, which another thread could
// change between the hook's read and the service's: a mode that cannot be
// read is refused here, as the service refuses memory a caller does not
// have.
NTSTATUS WriteKeepingNoFaultErrorBox(NtSetInformationProcessFunction original,
                                     HANDLE process,
                                     PVOID information) {
  ULONG mode = 0;
  if (!ReadMode(information, &mode)) {
    return STATUS_ACCESS_VIOLATION;
  }
  mode |= SEM_NOGPFAULTERRORBOX;
  return original(process, kProcessDefaultHardErrorMode, &mode, sizeof(mode));
}

// A write of this process's own error mode, through the pseudo-handle
// SetErrorMode passes or a real handle to it, whatever rights that handle
// has, keeps SEM_NOGPFAULTERRORBOX. Every other call goes to the service as
// it came: another class of information, a write of another length, which
// the service refuses by itself, and a write of another process's mode,
// which is that process's own. The one call the hook answers itself is a
// write of the mode through a real handle it cannot duplicate, which it
// refuses with STATUS_INVALID_HANDLE, as the service refuses a handle that
// names nothing.
//
// A real handle's object is held by a duplicate of it, with the handle's own
// rights, for the check and the write, so that another thread closing the
// handle, and Windows giving its value to another object in between, changes
// neither. The duplicate is compared with this process by
// CompareObjectHandles, which needs no right on either, since a handle with
// the right to set information alone can write the mode. The thread's last
// error, which these calls set, is put back, since the caller of the service
// never asked for it.
NTSTATUS WINAPI SetInformationKeepingNoFaultErrorBox(
    NtSetInformationProcessFunction original,
    HANDLE process,
    PROCESSINFOCLASS information_class,
    PVOID information,
    ULONG length) {
  if (information_class != kProcessDefaultHardErrorMode ||
      length != sizeof(ULONG)) {
    return original(process, information_class, information, length);
  }
  if (process == ::GetCurrentProcess()) {
    return WriteKeepingNoFaultErrorBox(original, process, information);
  }
  const DWORD last_error = ::GetLastError();
  HANDLE held = nullptr;
  if (!::DuplicateHandle(::GetCurrentProcess(), process, ::GetCurrentProcess(),
                         &held, 0, FALSE, DUPLICATE_SAME_ACCESS)) {
    ::SetLastError(last_error);
    return STATUS_INVALID_HANDLE;
  }
  const bool this_process =
      g_compare_object_handles(held, ::GetCurrentProcess());
  ::SetLastError(last_error);
  const NTSTATUS status =
      this_process
          ? WriteKeepingNoFaultErrorBox(original, held, information)
          : original(held, information_class, information, length);
  ::CloseHandle(held);
  ::SetLastError(last_error);
  return status;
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
  g_compare_object_handles = reinterpret_cast<CompareObjectHandlesFunction>(
      ::GetProcAddress(::GetModuleHandleW(L"kernelbase.dll"),
                       "CompareObjectHandles"));
  if (g_compare_object_handles == nullptr) {
    return STATUS_PROCEDURE_NOT_FOUND;
  }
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
  // The original is only run from here on, never written. A page that
  // cannot be made read-only again stays writable and executable, which the
  // process's log is to say, so its failure is the install's result, even
  // where the hook itself is in place.
  if (!::VirtualProtect(g_original, sizeof(g_original), PAGE_EXECUTE_READ,
                        &protection)) {
    return FromLastError();
  }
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
