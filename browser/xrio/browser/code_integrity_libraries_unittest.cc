// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/code_integrity_libraries.h"

#include <algorithm>
#include <cstdint>
#include <string_view>
#include <vector>

#include "build/build_config.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "xrio/browser/codecs_buildflags.h"

namespace xrio {
namespace {

using sandbox::mojom::Sandbox;

std::vector<std::wstring_view> Admitted(Sandbox sandbox_type) {
  const base::span<const std::wstring_view> libraries =
      LibrariesAdmittedUnderCodeIntegrity(sandbox_type);
  return {libraries.begin(), libraries.end()};
}

// The process types that, on Windows, load chrome.dll under the rule at
// Chromium's defaults: renderers, and the WebNN compiler, a process type on
// Windows and macOS that runs under the rule on Windows alone. The rule
// itself is Windows's; on other systems this list only selects what the
// library list returns, which these cases hold.
std::vector<Sandbox> TypesThatLoadTheCodecLibrary() {
  return {
      Sandbox::kRenderer,
#if BUILDFLAG(IS_WIN)
      Sandbox::kWebNNModelCompilation,
#endif
  };
}

#if BUILDFLAG(CODECS_IN_OWN_LIBRARY)
// The codec library by its file name alone, which the browser joins to its
// own folder: no pattern, and no other library.
TEST(CodeIntegrityLibrariesTest, AdmitsTheCodecLibraryToWhatLoadsIt) {
  for (Sandbox sandbox_type : TypesThatLoadTheCodecLibrary()) {
    EXPECT_EQ(Admitted(sandbox_type),
              std::vector<std::wstring_view>{L"ffmpeg.dll"})
        << sandbox_type;
  }
}
#else
// With the codecs inside chrome.dll, no process imports a library of their
// own, and a name with no file behind it would stop every such launch.
TEST(CodeIntegrityLibrariesTest, AdmitsNothingWithTheCodecsLinkedIn) {
  for (Sandbox sandbox_type : TypesThatLoadTheCodecLibrary()) {
    EXPECT_TRUE(Admitted(sandbox_type).empty()) << sandbox_type;
  }
}
#endif

// Every other process type keeps Chrome's rule, among them the two others
// the rule is set for on Windows: services with JIT, which no service of
// Chromium's asks for there, and the network service, whose rule is off by
// default.
TEST(CodeIntegrityLibrariesTest, AdmitsNothingToAnyOtherProcessType) {
  const std::vector<Sandbox> loading = TypesThatLoadTheCodecLibrary();
  int checked = 0;
  for (int32_t value = static_cast<int32_t>(Sandbox::kMinValue);
       value <= static_cast<int32_t>(Sandbox::kMaxValue); ++value) {
    const auto sandbox_type = static_cast<Sandbox>(value);
    if (!sandbox::mojom::IsKnownEnumValue(sandbox_type) ||
        std::ranges::contains(loading, sandbox_type)) {
      continue;
    }
    EXPECT_TRUE(Admitted(sandbox_type).empty()) << sandbox_type;
    ++checked;
  }
  EXPECT_GT(checked, 0);
}

}  // namespace
}  // namespace xrio
