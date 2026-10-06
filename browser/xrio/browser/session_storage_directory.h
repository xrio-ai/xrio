// SPDX-License-Identifier: AGPL-3.0-only

#ifndef XRIO_BROWSER_SESSION_STORAGE_DIRECTORY_H_
#define XRIO_BROWSER_SESSION_STORAGE_DIRECTORY_H_

#include <string>
#include <string_view>
#include <variant>

namespace xrio {

// The failing operation and native errno remain observable to the lifetime
// owner. Allocation failure grants no permission to remove existing data.
struct SessionStorageDirectoryError {
  enum class Operation {
    kValidatePath,
    kOpenProfile,
    kAdmitProfile,
    kCreateCollection,
    kOpenCollection,
    kAdmitCollection,
    kGenerateIdentity,
    kCreateSession,
    kOpenSession,
    kAdmitSession,
    kSynchronize,
    kCheckIdentity,
  };
  Operation operation;
  int error;
};

// Success carries a private path; failure carries the precise admission stage.
using SessionStorageDirectoryResult =
    std::variant<std::string, SessionStorageDirectoryError>;

// Creates one blank private Session directory beneath an existing canonical
// private profile. Linux admission rejects symlinks, mount crossings below
// the profile and unsafe ownership/permissions. No existing entry is repaired
// or removed. Partial allocation remains inside the supplied profile for its
// lifetime owner. Call before exposing a usable Session or starting its
// writers.
SessionStorageDirectoryResult CreateSessionStorageDirectory(
    std::string_view profile_directory);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_STORAGE_DIRECTORY_H_
