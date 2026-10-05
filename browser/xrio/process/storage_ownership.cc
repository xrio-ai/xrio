// SPDX-License-Identifier: AGPL-3.0-only

#include "xrio/process/storage_ownership.h"

#include <fcntl.h>
#include <linux/fcntl.h>
#include <signal.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#include <cerrno>
#include <string>
#include <string_view>

#include "sandbox/linux/system_headers/linux_syscalls.h"

namespace xrio {
namespace {

class Descriptor {
 public:
  explicit Descriptor(int descriptor) : descriptor_(descriptor) {}
  Descriptor(const Descriptor&) = delete;
  Descriptor& operator=(const Descriptor&) = delete;
  ~Descriptor() {
    const int error = errno;
    if (descriptor_ >= 0) {
      close(descriptor_);
    }
    errno = error;
  }
  int get() const { return descriptor_; }
  bool Close() {
    const int descriptor = descriptor_;
    descriptor_ = -1;
    return close(descriptor) == 0;
  }

 private:
  int descriptor_;
};

bool Reject(int error) {
  errno = error;
  return false;
}

bool Identity(std::string_view identity) {
  return identity.size() == 32 &&
         identity.find_first_not_of("0123456789abcdef") ==
             std::string_view::npos;
}

bool RootPath(std::string_view path) {
  if (path.size() < 2 || path.size() > 4096 || path.front() != '/' ||
      path.back() == '/') {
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
      break;
    }
    path.remove_prefix(separator + 1);
  }
  return true;
}

int OpenPath(int parent,
             const char* path,
             int flags,
             bool beneath,
             mode_t mode = 0) {
  struct open_how settings = {};
  settings.flags = flags | O_CLOEXEC | O_NOFOLLOW;
  settings.mode = mode;
  settings.resolve = RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS;
  if (beneath) {
    settings.resolve |= RESOLVE_BENEATH | RESOLVE_NO_XDEV;
  }
  return static_cast<int>(
      syscall(__NR_openat2, parent, path, &settings, sizeof(settings)));
}

int OpenDirectory(int parent, const char* path, bool beneath) {
  return OpenPath(parent, path, O_RDONLY | O_DIRECTORY, beneath);
}

int OpenRecord(int parent, const char* name, int flags) {
  return OpenPath(parent, name, flags | O_NONBLOCK, true,
                  (flags & O_CREAT) != 0 ? 0600 : 0);
}

bool PrivateDirectory(int descriptor, struct stat& metadata) {
  if (fstat(descriptor, &metadata) != 0) {
    return false;
  }
  return (S_ISDIR(metadata.st_mode) && metadata.st_uid == geteuid() &&
          (metadata.st_mode & 07777) == 0700) ||
         Reject(EINVAL);
}

std::string RootRecord(std::string_view identity, const struct stat& metadata) {
  return "XRIO_STORAGE_ROOT 1 " + std::string(identity) + " " +
         std::to_string(metadata.st_dev) + " " +
         std::to_string(metadata.st_ino) + "\n";
}

bool PrivateRecord(int directory,
                   const char* name,
                   int descriptor,
                   size_t length) {
  struct stat file;
  struct stat entry;
  if (fstat(descriptor, &file) != 0 ||
      fstatat(directory, name, &entry, AT_SYMLINK_NOFOLLOW) != 0) {
    return false;
  }
  return (S_ISREG(file.st_mode) && file.st_uid == geteuid() &&
          (file.st_mode & 07777) == 0600 && file.st_nlink == 1 &&
          file.st_size == static_cast<off_t>(length) &&
          S_ISREG(entry.st_mode) && entry.st_dev == file.st_dev &&
          entry.st_ino == file.st_ino) ||
         Reject(EINVAL);
}

bool WriteRecord(int directory, const char* name, std::string_view contents) {
  Descriptor file(OpenRecord(directory, name, O_WRONLY | O_CREAT | O_EXCL));
  if (file.get() < 0 || fchmod(file.get(), 0600) != 0) {
    return false;
  }
  off_t offset = 0;
  std::string_view remaining = contents;
  while (!remaining.empty()) {
    const ssize_t count =
        pwrite(file.get(), remaining.data(), remaining.size(), offset);
    if (count < 0 && errno == EINTR) {
      continue;
    }
    if (count <= 0) {
      return count == 0 ? Reject(EIO) : false;
    }
    remaining.remove_prefix(static_cast<size_t>(count));
    offset += count;
  }
  return PrivateRecord(directory, name, file.get(), contents.size()) &&
         fsync(file.get()) == 0 && file.Close();
}

bool ReadContents(int directory,
                  const char* name,
                  int descriptor,
                  size_t length,
                  std::string& contents) {
  if (!PrivateRecord(directory, name, descriptor, length)) {
    return false;
  }
  contents.assign(length, '\0');
  size_t offset = 0;
  while (offset < contents.size()) {
    const std::span<char> remaining = std::span(contents).subspan(offset);
    const ssize_t count =
        pread(descriptor, remaining.data(), remaining.size(), offset);
    if (count < 0 && errno == EINTR) {
      continue;
    }
    if (count <= 0) {
      return count == 0 ? Reject(EIO) : false;
    }
    offset += static_cast<size_t>(count);
  }
  return PrivateRecord(directory, name, descriptor, length);
}

bool ReadRecord(int directory,
                const char* name,
                int descriptor,
                std::string_view expected) {
  std::string contents;
  return ReadContents(directory, name, descriptor, expected.size(), contents) &&
         (contents == expected || Reject(EINVAL));
}

bool Completion(int run,
                int lease,
                std::string_view run_id,
                int& browser_status) {
  // An independently opened description must acquire the lease before reading
  // completion. A dead owner or a free lock alone says nothing about writers.
  if (flock(lease, LOCK_EX | LOCK_NB) != 0 ||
      !ReadRecord(run, "owner", lease,
                  "XRIO_BROWSER_OWNER 1 " + std::string(run_id) + "\n")) {
    return false;
  }
  struct stat pending;
  if (fstatat(run, "writers-stopped.pending", &pending, AT_SYMLINK_NOFOLLOW) ==
      0) {
    return Reject(EINVAL);
  }
  if (errno != ENOENT) {
    return false;
  }
  Descriptor receipt(OpenRecord(run, "writers-stopped", O_RDONLY));
  struct stat metadata;
  if (receipt.get() < 0 || fstat(receipt.get(), &metadata) != 0) {
    return false;
  }
  const std::string prefix =
      "XRIO_WRITERS_STOPPED 1 " + std::string(run_id) + " ";
  if (metadata.st_size < static_cast<off_t>(prefix.size() + 2) ||
      metadata.st_size > static_cast<off_t>(prefix.size() + 6)) {
    return Reject(EINVAL);
  }
  std::string contents;
  if (!ReadContents(run, "writers-stopped", receipt.get(),
                    static_cast<size_t>(metadata.st_size), contents)) {
    return false;
  }
  if (!contents.starts_with(prefix) || contents.back() != '\n') {
    return Reject(EINVAL);
  }
  std::string_view status = std::string_view(contents).substr(prefix.size());
  status.remove_suffix(1);
  int value = 0;
  for (const char digit : status) {
    if (digit < '0' || digit > '9') {
      return Reject(EINVAL);
    }
    value = value * 10 + digit - '0';
  }
  if (value > 65535 || std::to_string(value) != status ||
      !((value & 0xff) == 0 || ((value & 0xff00) == 0 && WIFSIGNALED(value) &&
                                WTERMSIG(value) <= 64))) {
    return Reject(EINVAL);
  }
  browser_status = value;
  return true;
}

bool CreateDirectory(int parent, const char* name) {
  // This command runs in a dedicated single-threaded process. Preserve the
  // inherited umask while guaranteeing the explicitly private directory mode.
  const mode_t previous = umask(0077);
  const int result = mkdirat(parent, name, 0700);
  const int error = errno;
  umask(previous);
  errno = error;
  return result == 0;
}

bool Run(int root,
         std::string_view root_id,
         std::string_view run_id,
         std::string_view action,
         int& browser_status) {
  const bool create = action == "create-run";
  const std::string name(run_id);
  if (create && !CreateDirectory(root, name.c_str())) {
    return false;
  }
  Descriptor run(OpenDirectory(root, name.c_str(), true));
  struct stat metadata;
  if (run.get() < 0 || !PrivateDirectory(run.get(), metadata)) {
    return false;
  }
  const std::string expected = "XRIO_STORAGE_RUN 1 " + std::string(root_id) +
                               " " + name + " " +
                               std::to_string(metadata.st_dev) + " " +
                               std::to_string(metadata.st_ino) + "\n";
  if (create) {
    if (!WriteRecord(run.get(), "identity", expected) ||
        !WriteRecord(run.get(), "owner", "") ||
        !CreateDirectory(run.get(), "profile")) {
      return false;
    }
    Descriptor profile(OpenDirectory(run.get(), "profile", true));
    return profile.get() >= 0 && fsync(profile.get()) == 0 &&
           fsync(run.get()) == 0 && fsync(root) == 0;
  }
  Descriptor identity(OpenRecord(run.get(), "identity", O_RDONLY));
  Descriptor lease(OpenRecord(
      run.get(), "owner", action == "check-completed-run" ? O_RDWR : O_RDONLY));
  Descriptor profile(OpenDirectory(run.get(), "profile", true));
  struct stat lease_metadata;
  struct stat profile_metadata;
  if (identity.get() < 0 || lease.get() < 0 || profile.get() < 0 ||
      !ReadRecord(run.get(), "identity", identity.get(), expected) ||
      !PrivateDirectory(profile.get(), profile_metadata) ||
      fstat(lease.get(), &lease_metadata) != 0) {
    return false;
  }
  if (action == "check-completed-run") {
    return Completion(run.get(), lease.get(), run_id, browser_status);
  }
  const std::string owner = "XRIO_BROWSER_OWNER 1 " + name + "\n";
  // This is ownership admission only. A valid active lease is allowed; its
  // contents and directory alone never prove writer completion or deletion.
  return ReadRecord(run.get(), "owner", lease.get(),
                    lease_metadata.st_size == 0 ? std::string_view() : owner);
}

bool Root(std::string_view action,
          std::string_view identity,
          std::string_view path,
          std::string_view run_id,
          int& browser_status) {
  const size_t separator = path.rfind('/');
  const std::string parent_path(path.substr(0, separator == 0 ? 1 : separator));
  const std::string name(path.substr(separator + 1));
  Descriptor parent(OpenDirectory(AT_FDCWD, parent_path.c_str(), false));
  struct stat parent_metadata;
  if (parent.get() < 0 || !PrivateDirectory(parent.get(), parent_metadata)) {
    return false;
  }
  // Serialize initial publication too: a root's own record does not exist
  // early enough to guard its construction. No auxiliary lock file is needed.
  if (flock(parent.get(), LOCK_EX | LOCK_NB) != 0 ||
      !PrivateDirectory(parent.get(), parent_metadata)) {
    return false;
  }
  bool created = false;
  if (action == "initialize") {
    created = CreateDirectory(parent.get(), name.c_str());
    if (!created && errno != EEXIST) {
      return false;
    }
  }
  Descriptor root(OpenDirectory(parent.get(), name.c_str(), true));
  struct stat metadata;
  if (root.get() < 0 || !PrivateDirectory(root.get(), metadata)) {
    return false;
  }
  const std::string expected = RootRecord(identity, metadata);
  if (created) {
    return WriteRecord(root.get(), "root", expected) &&
           fsync(root.get()) == 0 && fsync(parent.get()) == 0;
  }
  // Independently opened descriptions serialize cooperating root operations.
  // Unmarked or copied directories are never adopted, even when empty.
  Descriptor record(OpenRecord(root.get(), "root", O_RDWR));
  if (record.get() < 0 || flock(record.get(), LOCK_EX | LOCK_NB) != 0 ||
      !PrivateDirectory(root.get(), metadata) ||
      !ReadRecord(root.get(), "root", record.get(), expected)) {
    return false;
  }
  return run_id.empty() ||
         Run(root.get(), identity, run_id, action, browser_status);
}

}  // namespace

int StorageOwnership::Command(std::span<char*> arguments) {
  bool success = false;
  int browser_status = 0;
  std::string outcome = "retained";
  sigset_t blocked;
  sigemptyset(&blocked);
  sigaddset(&blocked, SIGXFSZ);
  sigaddset(&blocked, SIGPIPE);
  // Convert synchronous write/report failures into observable outcomes instead
  // of losing the command to their default terminating signal actions.
  if (sigprocmask(SIG_BLOCK, &blocked, nullptr) != 0) {
    success = false;
  } else if (arguments.size() >= 3 && Identity(arguments[1]) &&
             RootPath(arguments[2])) {
    const std::string_view action(arguments[0]);
    const bool root_command =
        arguments.size() == 3 &&
        (action == "initialize" || action == "check-root");
    const bool run_command = arguments.size() == 4 &&
                             (action == "create-run" || action == "check-run" ||
                              action == "check-completed-run") &&
                             Identity(arguments[3]);
    success = (root_command || run_command)
                  ? Root(action, arguments[1], arguments[2],
                         run_command ? arguments[3] : std::string_view(),
                         browser_status)
                  : Reject(EINVAL);
    if (success) {
      outcome = action == "initialize"            ? "initialized"
                : action == "create-run"          ? "created"
                : action == "check-completed-run" ? "completed"
                                                  : "owned";
    }
  } else {
    errno = EINVAL;
  }
  const int error = success ? 0 : errno;
  const std::string completion =
      outcome == "completed"
          ? ",\"browserStatus\":" + std::to_string(browser_status)
          : "";
  const std::string report = "{\"event\":\"storageOwnership\",\"outcome\":\"" +
                             outcome + "\",\"errno\":" + std::to_string(error) +
                             completion + "}\n";
  std::string_view remaining(report);
  while (!remaining.empty()) {
    const ssize_t count =
        write(STDOUT_FILENO, remaining.data(), remaining.size());
    if (count < 0 && errno == EINTR) {
      continue;
    }
    if (count <= 0) {
      return 2;
    }
    remaining.remove_prefix(static_cast<size_t>(count));
  }
  return success ? 0 : 2;
}

}  // namespace xrio
