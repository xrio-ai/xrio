// SPDX-License-Identifier: AGPL-3.0-only

#include "xrio/process/completion_receipt.h"

#include <fcntl.h>
#include <linux/fs.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <cerrno>

namespace xrio {
namespace {

constexpr char kLeaseName[] = "owner";
constexpr char kPendingName[] = "writers-stopped.pending";
constexpr char kCompleteName[] = "writers-stopped";

bool Reject(int error) {
  errno = error;
  return false;
}

bool Absent(const char* name) {
  struct stat entry;
  if (fstatat(CompletionReceipt::kDirectoryDescriptor, name, &entry,
              AT_SYMLINK_NOFOLLOW) == 0) {
    return Reject(EEXIST);
  }
  return errno == ENOENT;
}

bool WriteExact(int descriptor, std::string_view contents) {
  off_t offset = 0;
  while (!contents.empty()) {
    const ssize_t count =
        pwrite(descriptor, contents.data(), contents.size(), offset);
    if (count < 0 && errno == EINTR) {
      continue;
    }
    if (count <= 0) {
      return count == 0 ? Reject(EIO) : false;
    }
    contents.remove_prefix(static_cast<size_t>(count));
    offset += count;
  }
  return true;
}

}  // namespace

bool CompletionReceipt::Validate(bool fresh) {
  struct stat directory;
  struct stat lease;
  struct stat entry;
  if (fstat(kDirectoryDescriptor, &directory) != 0 ||
      fstat(kLeaseDescriptor, &lease) != 0 ||
      fstatat(kDirectoryDescriptor, kLeaseName, &entry, AT_SYMLINK_NOFOLLOW) !=
          0) {
    return false;
  }
  if (!S_ISDIR(directory.st_mode) || directory.st_uid != geteuid() ||
      (directory.st_mode & 07777) != 0700 || !S_ISREG(lease.st_mode) ||
      lease.st_uid != geteuid() || (lease.st_mode & 07777) != 0600 ||
      lease.st_nlink != 1 || !S_ISREG(entry.st_mode) ||
      entry.st_dev != lease.st_dev || entry.st_ino != lease.st_ino ||
      lease.st_size != static_cast<off_t>(fresh ? 0 : lease_.size())) {
    return Reject(EINVAL);
  }
  const int flags = fcntl(kLeaseDescriptor, F_GETFL);
  if (flags < 0) {
    return false;
  }
  if ((flags & O_ACCMODE) != O_RDWR || (flags & O_APPEND) != 0) {
    return Reject(EINVAL);
  }
  if (!fresh) {
    std::string contents(lease_.size(), '\0');
    const ssize_t count =
        pread(kLeaseDescriptor, contents.data(), contents.size(), 0);
    if (count < 0) {
      return false;
    }
    if (count != static_cast<ssize_t>(contents.size()) || contents != lease_) {
      return Reject(EINVAL);
    }
  }
  return true;
}

bool CompletionReceipt::Begin(std::string_view run_id) {
  if (run_id.size() != 32 ||
      run_id.find_first_not_of("0123456789abcdef") != std::string_view::npos) {
    return Reject(EINVAL);
  }
  run_id_ = run_id;
  lease_ = "XRIO_BROWSER_OWNER 1 " + run_id_ + "\n";
  if (!Validate(true)) {
    return false;
  }
  struct stat supplied;
  if (fstat(kLeaseDescriptor, &supplied) != 0) {
    return false;
  }
  // flock belongs to the open description. Caller-inherited copies could
  // otherwise share the same lock and admit two owners concurrently.
  const int independent =
      openat(kDirectoryDescriptor, kLeaseName, O_RDWR | O_NOFOLLOW | O_CLOEXEC);
  if (independent < 0) {
    return false;
  }
  struct stat reopened;
  if (fstat(independent, &reopened) != 0) {
    const int error = errno;
    close(independent);
    return Reject(error);
  }
  if (reopened.st_dev != supplied.st_dev ||
      reopened.st_ino != supplied.st_ino) {
    close(independent);
    return Reject(EINVAL);
  }
  if (dup3(independent, kLeaseDescriptor, O_CLOEXEC) < 0) {
    const int error = errno;
    close(independent);
    return Reject(error);
  }
  if (close(independent) != 0) {
    return false;
  }
  // Check freshness under the lock. A pre-lock size check could race a prior
  // owner finishing and accidentally reuse its identity for a new browser.
  if (flock(kLeaseDescriptor, LOCK_EX | LOCK_NB) != 0 || !Validate(true) ||
      !Absent(kPendingName) || !Absent(kCompleteName)) {
    return false;
  }
  return WriteExact(kLeaseDescriptor, lease_) && fsync(kLeaseDescriptor) == 0 &&
         fsync(kDirectoryDescriptor) == 0;
}

bool CompletionReceipt::Commit(int browser_status) {
  if (!Validate(false)) {
    return false;
  }
  const int descriptor =
      openat(kDirectoryDescriptor, kPendingName,
             O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (descriptor < 0) {
    return false;
  }
  const std::string contents = "XRIO_WRITERS_STOPPED 1 " + run_id_ + " " +
                               std::to_string(browser_status) + "\n";
  const bool written = fchmod(descriptor, 0600) == 0 &&
                       WriteExact(descriptor, contents) &&
                       fsync(descriptor) == 0;
  const int error = errno;
  if (close(descriptor) != 0) {
    return false;
  }
  if (!written) {
    return Reject(error);
  }
  // Never replace an existing entry, including a symlink. Publishing and
  // syncing the directory follow the actual barrier, not a retirement timer.
  return syscall(SYS_renameat2, kDirectoryDescriptor, kPendingName,
                 kDirectoryDescriptor, kCompleteName, RENAME_NOREPLACE) == 0 &&
         fsync(kDirectoryDescriptor) == 0;
}

}  // namespace xrio
