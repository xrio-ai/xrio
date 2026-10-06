// SPDX-License-Identifier: AGPL-3.0-only

#include "xrio/browser/session_storage_directory.h"

#include <fcntl.h>
#include <limits.h>
#include <linux/fcntl.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <array>
#include <cerrno>
#include <string>

#include "sandbox/linux/system_headers/linux_syscalls.h"

namespace xrio {
namespace {

using Operation = SessionStorageDirectoryError::Operation;
constexpr char kCollection[] = "XrioSessions";

class Descriptor {
 public:
  explicit Descriptor(int value) : value_(value) {}
  Descriptor(const Descriptor&) = delete;
  Descriptor& operator=(const Descriptor&) = delete;
  ~Descriptor() {
    if (value_ >= 0) {
      close(value_);
    }
  }
  int get() const { return value_; }

 private:
  int value_;
};

bool ValidPath(std::string_view path) {
  // Reserve the collection, separators and opaque identity within PATH_MAX.
  constexpr size_t kMaximumProfileLength = PATH_MAX - sizeof(kCollection) - 34;
  if (path.size() < 2 || path.size() > kMaximumProfileLength ||
      path.front() != '/' || path.back() == '/' ||
      path.find('\0') != std::string_view::npos) {
    return false;
  }
  path.remove_prefix(1);
  while (!path.empty()) {
    const size_t separator = path.find('/');
    const std::string_view component = path.substr(0, separator);
    if (component.empty() || component == "." || component == "..") {
      return false;
    }
    if (separator == std::string_view::npos) {
      return true;
    }
    path.remove_prefix(separator + 1);
  }
  return false;
}

int OpenDirectory(int parent, const char* path, bool beneath) {
  struct open_how settings = {};
  settings.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW;
  settings.resolve = RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS;
  if (beneath) {
    settings.resolve |= RESOLVE_BENEATH | RESOLVE_NO_XDEV;
  }
  return static_cast<int>(
      syscall(__NR_openat2, parent, path, &settings, sizeof(settings)));
}

bool PrivateDirectory(int descriptor, struct stat& information) {
  if (fstat(descriptor, &information) != 0) {
    return false;
  }
  if (!S_ISDIR(information.st_mode) || information.st_uid != geteuid() ||
      (information.st_mode & 07777) != 0700) {
    errno = EINVAL;
    return false;
  }
  return true;
}

bool SameEntry(int parent, const char* name, const struct stat& expected) {
  struct stat current = {};
  if (fstatat(parent, name, &current, AT_SYMLINK_NOFOLLOW) != 0) {
    return false;
  }
  if (!S_ISDIR(current.st_mode) || current.st_dev != expected.st_dev ||
      current.st_ino != expected.st_ino || current.st_uid != expected.st_uid ||
      current.st_mode != expected.st_mode) {
    errno = EAGAIN;
    return false;
  }
  return true;
}

SessionStorageDirectoryError Failure(Operation operation) {
  return {operation, errno};
}

}  // namespace

SessionStorageDirectoryResult CreateSessionStorageDirectory(
    std::string_view profile_directory) {
  if (!ValidPath(profile_directory)) {
    return SessionStorageDirectoryError{Operation::kValidatePath, EINVAL};
  }
  const std::string profile_path(profile_directory);
  Descriptor profile(OpenDirectory(AT_FDCWD, profile_path.c_str(), false));
  if (profile.get() < 0) {
    return Failure(Operation::kOpenProfile);
  }
  struct stat profile_information = {};
  if (!PrivateDirectory(profile.get(), profile_information)) {
    return Failure(Operation::kAdmitProfile);
  }
  if (mkdirat(profile.get(), kCollection, 0700) != 0 && errno != EEXIST) {
    return Failure(Operation::kCreateCollection);
  }
  Descriptor collection(OpenDirectory(profile.get(), kCollection, true));
  if (collection.get() < 0) {
    return Failure(Operation::kOpenCollection);
  }
  struct stat collection_information = {};
  if (!PrivateDirectory(collection.get(), collection_information)) {
    return Failure(Operation::kAdmitCollection);
  }
  std::array<unsigned char, 16> random = {};
  const ssize_t generated =
      getrandom(random.data(), random.size(), GRND_NONBLOCK);
  if (generated != static_cast<ssize_t>(random.size())) {
    return SessionStorageDirectoryError{Operation::kGenerateIdentity,
                                        generated < 0 ? errno : EIO};
  }
  constexpr std::string_view kHex = "0123456789abcdef";
  std::string identity;
  identity.reserve(32);
  for (const unsigned char byte : random) {
    identity.push_back(kHex[byte >> 4]);
    identity.push_back(kHex[byte & 15]);
  }
  // Each allocation is exclusive. Existing Session data is never adopted.
  if (mkdirat(collection.get(), identity.c_str(), 0700) != 0) {
    return Failure(Operation::kCreateSession);
  }
  Descriptor session(OpenDirectory(collection.get(), identity.c_str(), true));
  if (session.get() < 0) {
    return Failure(Operation::kOpenSession);
  }
  struct stat session_information = {};
  if (!PrivateDirectory(session.get(), session_information)) {
    return Failure(Operation::kAdmitSession);
  }
  if (fsync(session.get()) != 0 || fsync(collection.get()) != 0 ||
      fsync(profile.get()) != 0) {
    return Failure(Operation::kSynchronize);
  }
  Descriptor current_profile(
      OpenDirectory(AT_FDCWD, profile_path.c_str(), false));
  struct stat current_information = {};
  if (current_profile.get() < 0) {
    return Failure(Operation::kCheckIdentity);
  }
  if (!PrivateDirectory(current_profile.get(), current_information)) {
    return Failure(Operation::kCheckIdentity);
  }
  if (current_information.st_dev != profile_information.st_dev ||
      current_information.st_ino != profile_information.st_ino) {
    return SessionStorageDirectoryError{Operation::kCheckIdentity, EAGAIN};
  }
  if (!SameEntry(profile.get(), kCollection, collection_information) ||
      !SameEntry(collection.get(), identity.c_str(), session_information)) {
    return Failure(Operation::kCheckIdentity);
  }
  return profile_path + "/" + kCollection + "/" + identity;
}

}  // namespace xrio
