// SPDX-License-Identifier: AGPL-3.0-only

#include <cstdio>
#include <span>
#include <string>
#include <string_view>
#include <variant>

#include "base/compiler_specific.h"
#include "xrio/browser/session_storage_directory.h"

namespace {

int HexDigit(char value) {
  if (value >= '0' && value <= '9') {
    return value - '0';
  }
  if (value >= 'a' && value <= 'f') {
    return value - 'a' + 10;
  }
  return -1;
}

}  // namespace

int main(int argc, char** argv) {
  // The C runtime supplies exactly argc entries; the span bounds decoding.
  const auto arguments =
      UNSAFE_BUFFERS(std::span(argv, static_cast<size_t>(argc)));
  std::string path;
  if (argc == 2) {
    path = arguments[1];
  } else if (argc == 3 && std::string_view(arguments[1]) == "--hex") {
    const std::string_view encoded(arguments[2]);
    if (encoded.size() > 16384 || encoded.size() % 2 != 0) {
      return 64;
    }
    for (size_t offset = 0; offset < encoded.size(); offset += 2) {
      const int high = HexDigit(encoded[offset]);
      const int low = HexDigit(encoded[offset + 1]);
      if (high < 0 || low < 0) {
        return 64;
      }
      path.push_back(static_cast<char>((high << 4) | low));
    }
  } else {
    return 64;
  }
  const auto result = xrio::CreateSessionStorageDirectory(path);
  if (const auto* allocated_path = std::get_if<std::string>(&result)) {
    std::printf("allocated ");
    for (const unsigned char byte : *allocated_path) {
      std::printf("%02x", byte);
    }
    std::printf("\n");
    return 0;
  }
  const auto& error = std::get<xrio::SessionStorageDirectoryError>(result);
  std::printf("retained %d %d\n", error.error,
              static_cast<int>(error.operation));
  return 2;
}
