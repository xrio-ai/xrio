// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/code_integrity_libraries.h"

#include <cstdint>
#include <string_view>
#include <vector>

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

#if BUILDFLAG(CODECS_IN_OWN_LIBRARY)
// The codec library by its file name alone, which the browser joins to its
// own folder: no pattern, and no other library.
TEST(CodeIntegrityLibrariesTest, AdmitsTheCodecLibraryToRenderers) {
  EXPECT_EQ(Admitted(Sandbox::kRenderer),
            std::vector<std::wstring_view>{L"ffmpeg.dll"});
}
#else
// With the codecs inside chrome.dll, a renderer imports no library of its
// own, and a name with no file behind it would stop every renderer's launch.
TEST(CodeIntegrityLibrariesTest, AdmitsNothingToRenderersWithTheCodecsLinkedIn) {
  EXPECT_TRUE(Admitted(Sandbox::kRenderer).empty());
}
#endif

// Every other process type keeps Chrome's rule, among them the three others
// the rule is set for on Windows: the WebNN compiler, services with JIT and
// the network service.
TEST(CodeIntegrityLibrariesTest, AdmitsNothingToAnyOtherProcessType) {
  int checked = 0;
  for (int32_t value = static_cast<int32_t>(Sandbox::kMinValue);
       value <= static_cast<int32_t>(Sandbox::kMaxValue); ++value) {
    const auto sandbox_type = static_cast<Sandbox>(value);
    if (!sandbox::mojom::IsKnownEnumValue(sandbox_type) ||
        sandbox_type == Sandbox::kRenderer) {
      continue;
    }
    EXPECT_TRUE(Admitted(sandbox_type).empty()) << sandbox_type;
    ++checked;
  }
  EXPECT_GT(checked, 0);
}

}  // namespace
}  // namespace xrio
