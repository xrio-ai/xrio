// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests on Windows.
#include "xrio/common/windows_error_reporting.h"

#include <windows.h>

#include <winternl.h>

#include <ntstatus.h>

#include <atomic>
#include <string>
#include <thread>
#include <vector>

#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/win/scoped_handle.h"
#include "testing/gtest/include/gtest/gtest.h"

namespace xrio {
namespace {

constexpr PROCESSINFOCLASS kProcessDefaultHardErrorMode =
    static_cast<PROCESSINFOCLASS>(12);

// The mode Windows' GetLongPathNameW sets while it works, without
// SEM_NOGPFAULTERRORBOX.
constexpr UINT kGetLongPathNameMode =
    SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX;

using NtSetInformationProcessFunction =
    NTSTATUS(WINAPI*)(HANDLE, PROCESSINFOCLASS, PVOID, ULONG);

using NtQueryInformationProcessFunction =
    NTSTATUS(WINAPI*)(HANDLE, PROCESSINFOCLASS, PVOID, ULONG, PULONG);

NtSetInformationProcessFunction SetInformationProcess() {
  return reinterpret_cast<NtSetInformationProcessFunction>(::GetProcAddress(
      ::GetModuleHandleW(L"ntdll.dll"), "NtSetInformationProcess"));
}

NtQueryInformationProcessFunction QueryInformationProcess() {
  return reinterpret_cast<NtQueryInformationProcessFunction>(::GetProcAddress(
      ::GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess"));
}

// Installs the hook, which stays installed for the rest of the test binary,
// and after each case writes back the error mode the case started with. The
// hook keeps SEM_NOGPFAULTERRORBOX in that write too, so a mode the binary
// started without the flag comes back with it.
class ErrorModeHookTest : public testing::Test {
 protected:
  void SetUp() override {
    ASSERT_EQ(KeepErrorReportingOff(), STATUS_SUCCESS);
    mode_ = ::GetErrorMode();
  }
  void TearDown() override { ::SetErrorMode(mode_); }

 private:
  UINT mode_ = 0;
};

TEST_F(ErrorModeHookTest, AddsTheFlagToEveryModeThisProcessSets) {
  ::SetErrorMode(kGetLongPathNameMode);
  EXPECT_EQ(::GetErrorMode(), kGetLongPathNameMode | SEM_NOGPFAULTERRORBOX);
  ::SetErrorMode(0);
  EXPECT_EQ(::GetErrorMode(), static_cast<UINT>(SEM_NOGPFAULTERRORBOX));
  ::SetErrorMode(SEM_NOOPENFILEERRORBOX);
  EXPECT_EQ(::GetErrorMode(),
            static_cast<UINT>(SEM_NOOPENFILEERRORBOX | SEM_NOGPFAULTERRORBOX));
}

// What the browser does on its thread pool: GetLongPathNameW on several
// threads at once, each saving the mode, setting its own and setting the
// saved one back. Without the hook, the mode reads without the flag while
// one of them works, and can stay so once they have all returned.
TEST_F(ErrorModeHookTest, KeepsTheFlagWhileWindowsSetsAndRestoresTheMode) {
  base::ScopedTempDir directory;
  ASSERT_TRUE(directory.CreateUniqueTempDir());
  const base::FilePath file = directory.GetPath().AppendASCII("file");
  ASSERT_TRUE(base::WriteFile(file, ""));
  ::SetErrorMode(::GetErrorMode() | SEM_NOGPFAULTERRORBOX);

  std::atomic<bool> done = false;
  std::atomic<int> without_flag = 0;
  std::thread reader([&] {
    while (!done.load()) {
      if ((::GetErrorMode() & SEM_NOGPFAULTERRORBOX) == 0) {
        without_flag++;
      }
    }
  });
  std::vector<std::thread> writers;
  for (int thread = 0; thread < 8; thread++) {
    writers.emplace_back([&file] {
      wchar_t long_path[MAX_PATH];
      for (int call = 0; call < 2000; call++) {
        ::GetLongPathNameW(file.value().c_str(), long_path, MAX_PATH);
      }
    });
  }
  for (std::thread& writer : writers) {
    writer.join();
  }
  done = true;
  reader.join();

  EXPECT_EQ(without_flag.load(), 0);
  EXPECT_NE(::GetErrorMode() & SEM_NOGPFAULTERRORBOX, 0u);
}

// Another class of information goes through as it came: a process's
// priority boost, which SetProcessPriorityBoost writes with the same service.
TEST_F(ErrorModeHookTest, PassesOtherInformationThrough) {
  const HANDLE self = ::GetCurrentProcess();
  BOOL boost_disabled = FALSE;
  ASSERT_TRUE(::GetProcessPriorityBoost(self, &boost_disabled));
  const BOOL before = boost_disabled;
  ASSERT_TRUE(::SetProcessPriorityBoost(self, !before));
  ASSERT_TRUE(::GetProcessPriorityBoost(self, &boost_disabled));
  EXPECT_EQ(!!boost_disabled, !before);
  ASSERT_TRUE(::SetProcessPriorityBoost(::GetCurrentProcess(), before));
}

// A real handle to this process, with the right to set information and
// none to query it, writes the mode as the pseudo-handle does: the hook knows
// it for this process's all the same, and keeps the flag.
TEST_F(ErrorModeHookTest, AddsTheFlagThroughAHandleThatOnlySets) {
  HANDLE duplicated = nullptr;
  ASSERT_TRUE(::DuplicateHandle(::GetCurrentProcess(), ::GetCurrentProcess(),
                                ::GetCurrentProcess(), &duplicated,
                                PROCESS_SET_INFORMATION, FALSE, 0));
  base::win::ScopedHandle self(duplicated);
  ASSERT_EQ(::GetProcessId(self.get()), 0u)
      << "the handle can query the process, so the case reads nothing";

  // The kernel's form of kGetLongPathNameMode: SEM_FAILCRITICALERRORS
  // inverted.
  ULONG written = kGetLongPathNameMode ^ SEM_FAILCRITICALERRORS;
  EXPECT_EQ(SetInformationProcess()(self.get(), kProcessDefaultHardErrorMode,
                                    &written, sizeof(written)),
            STATUS_SUCCESS);
  EXPECT_EQ(::GetErrorMode(), kGetLongPathNameMode | SEM_NOGPFAULTERRORBOX);
}

// Another process's error mode is that process's own: a write of it goes
// through without the flag.
TEST_F(ErrorModeHookTest, LeavesAnotherProcessesModeAsWritten) {
  wchar_t system[MAX_PATH];
  ASSERT_GT(::GetSystemDirectoryW(system, MAX_PATH), 0u);
  std::wstring command =
      std::wstring(L"\"") + system + L"\\cmd.exe\" /c exit";
  STARTUPINFOW startup = {sizeof(startup)};
  PROCESS_INFORMATION started = {};
  ASSERT_TRUE(::CreateProcessW(nullptr, command.data(), nullptr, nullptr, FALSE,
                               CREATE_SUSPENDED | CREATE_NO_WINDOW, nullptr,
                               nullptr, &startup, &started));
  base::win::ScopedHandle process(started.hProcess);
  base::win::ScopedHandle thread(started.hThread);

  // The kernel's form of kGetLongPathNameMode: SEM_FAILCRITICALERRORS
  // inverted.
  ULONG written = kGetLongPathNameMode ^ SEM_FAILCRITICALERRORS;
  EXPECT_EQ(SetInformationProcess()(process.get(), kProcessDefaultHardErrorMode,
                                    &written, sizeof(written)),
            STATUS_SUCCESS);
  ULONG read = 0;
  EXPECT_EQ(QueryInformationProcess()(process.get(),
                                      kProcessDefaultHardErrorMode, &read,
                                      sizeof(read), nullptr),
            STATUS_SUCCESS);
  EXPECT_EQ(read, written);
  ::TerminateProcess(process.get(), 0);
}

// A call the service refuses is refused as before, the mode unchanged: one
// of another length, and one whose mode the caller does not have, which the
// hook does not read past.
TEST_F(ErrorModeHookTest, RefusesWhatTheServiceRefuses) {
  const UINT before = ::GetErrorMode();
  ULONG mode = 0;
  EXPECT_FALSE(NT_SUCCESS(SetInformationProcess()(
      ::GetCurrentProcess(), kProcessDefaultHardErrorMode, &mode, 2)));
  EXPECT_FALSE(NT_SUCCESS(
      SetInformationProcess()(::GetCurrentProcess(),
                              kProcessDefaultHardErrorMode, nullptr, 4)));
  EXPECT_FALSE(NT_SUCCESS(SetInformationProcess()(
      ::GetCurrentProcess(), kProcessDefaultHardErrorMode,
      reinterpret_cast<PVOID>(0x10), 4)));
  EXPECT_EQ(::GetErrorMode(), before);
}

// A mode the hook cannot read is refused by the hook itself, not passed on
// to the service with the caller's buffer, which another thread could make
// readable in between. A guard page tells the two apart. The hook reads with
// ReadProcessMemory, which fails on a guard page and leaves its guard, while
// the service's own read of a buffer takes the guard away, as it did on a
// hosted Windows runner when an earlier hook passed the buffer on. So a
// guard still on the page after the call shows that the service never read
// the buffer.
TEST_F(ErrorModeHookTest, RefusesAModeItCannotReadRatherThanPassingItOn) {
  SYSTEM_INFO system = {};
  ::GetSystemInfo(&system);
  void* page = ::VirtualAlloc(nullptr, system.dwPageSize,
                              MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  ASSERT_NE(page, nullptr);
  *static_cast<ULONG*>(page) = kGetLongPathNameMode ^ SEM_FAILCRITICALERRORS;
  DWORD protection = 0;
  ASSERT_TRUE(::VirtualProtect(page, system.dwPageSize,
                               PAGE_READWRITE | PAGE_GUARD, &protection));
  const UINT before = ::GetErrorMode();

  EXPECT_FALSE(NT_SUCCESS(SetInformationProcess()(
      ::GetCurrentProcess(), kProcessDefaultHardErrorMode, page, 4)));
  EXPECT_EQ(::GetErrorMode(), before);
  MEMORY_BASIC_INFORMATION region = {};
  ASSERT_EQ(::VirtualQuery(page, &region, sizeof(region)), sizeof(region));
  EXPECT_NE(region.Protect & PAGE_GUARD, 0u)
      << "the service read the buffer, so the hook passed it on";

  // Neither the protection change nor the release reads the page.
  ASSERT_TRUE(
      ::VirtualProtect(page, system.dwPageSize, PAGE_READWRITE, &protection));
  ::VirtualFree(page, 0, MEM_RELEASE);
}

TEST_F(ErrorModeHookTest, InstallsOnce) {
  EXPECT_EQ(KeepErrorReportingOff(), STATUS_SUCCESS);
  EXPECT_EQ(XrioErrorReportingHookStatus(), STATUS_SUCCESS);
}

}  // namespace
}  // namespace xrio
