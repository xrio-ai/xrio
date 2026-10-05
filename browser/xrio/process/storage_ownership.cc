// SPDX-License-Identifier: AGPL-3.0-only

#include "xrio/process/storage_ownership.h"

#include "xrio/process/completion_receipt.h"

#include <dirent.h>
#include <fcntl.h>
#include <linux/fcntl.h>
#include <linux/fs.h>
#include <signal.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#include <cerrno>
#include <cstdint>
#include <limits>
#include <memory>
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
  int Release() {
    const int descriptor = descriptor_;
    descriptor_ = -1;
    return descriptor;
  }
  bool Close() { return close(Release()) == 0; }
  bool Duplicate(int source) {
    const int copy = fcntl(source, F_DUPFD_CLOEXEC, 20);
    if (copy < 0) {
      return false;
    }
    if (descriptor_ >= 0) {
      close(descriptor_);
    }
    descriptor_ = copy;
    return true;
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

bool TerminalStatus(std::string_view status, int& browser_status) {
  if (status.empty() || status.size() > 5) {
    return Reject(EINVAL);
  }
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
  return TerminalStatus(status, browser_status);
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

struct DirectoryCloser {
  void operator()(DIR* entries) const {
    const int error = errno;
    closedir(entries);
    errno = error;
  }
};

bool SameEntry(int parent, const char* name, const struct stat& expected) {
  struct stat entry;
  if (fstatat(parent, name, &entry, AT_SYMLINK_NOFOLLOW) != 0) {
    return false;
  }
  return (entry.st_dev == expected.st_dev && entry.st_ino == expected.st_ino &&
          (entry.st_mode & S_IFMT) == (expected.st_mode & S_IFMT) &&
          entry.st_uid == expected.st_uid) ||
         Reject(EINVAL);
}

bool RemoveContents(int directory, size_t depth, size_t& remaining) {
  if (depth >= 128) {
    return Reject(E2BIG);
  }
  Descriptor cursor(OpenDirectory(directory, ".", true));
  if (cursor.get() < 0) {
    return false;
  }
  std::unique_ptr<DIR, DirectoryCloser> entries(fdopendir(cursor.get()));
  if (entries.get() == nullptr) {
    return false;
  }
  cursor.Release();
  for (;;) {
    errno = 0;
    const struct dirent* entry = readdir(entries.get());
    if (entry == nullptr) {
      return errno == 0 && closedir(entries.release()) == 0 &&
             fsync(directory) == 0;
    }
    const std::string name(entry->d_name);
    if (name == "." || name == "..") {
      continue;
    }
    if (remaining == 0) {
      return Reject(E2BIG);
    }
    --remaining;
    // O_PATH with NOFOLLOW inspects a final symlink itself. Browser data links
    // are unlinked without following targets; private authority records were
    // separately admitted as regular files before retirement was published.
    Descriptor item(OpenPath(directory, name.c_str(), O_PATH, true));
    struct stat metadata;
    if (item.get() < 0 || fstat(item.get(), &metadata) != 0) {
      return false;
    }
    if (metadata.st_uid != geteuid() || S_ISCHR(metadata.st_mode) ||
        S_ISBLK(metadata.st_mode)) {
      return Reject(EINVAL);
    }
    int flags = 0;
    if (S_ISDIR(metadata.st_mode)) {
      Descriptor child(OpenDirectory(directory, name.c_str(), true));
      struct stat opened;
      if (child.get() < 0 || fstat(child.get(), &opened) != 0) {
        return false;
      }
      if (opened.st_dev != metadata.st_dev ||
          opened.st_ino != metadata.st_ino) {
        return Reject(EINVAL);
      }
      if (!RemoveContents(child.get(), depth + 1, remaining)) {
        return false;
      }
      flags = AT_REMOVEDIR;
    }
    if (!SameEntry(directory, name.c_str(), metadata) ||
        unlinkat(directory, name.c_str(), flags) != 0) {
      return false;
    }
  }
}

bool RemoveRun(int root,
               int run,
               std::string_view run_id,
               const struct stat& metadata) {
  const std::string name(run_id);
  size_t remaining = 65536;
  return SameEntry(root, name.c_str(), metadata) &&
         RemoveContents(run, 0, remaining) &&
         SameEntry(root, name.c_str(), metadata) &&
         unlinkat(root, name.c_str(), AT_REMOVEDIR) == 0 && fsync(root) == 0;
}

bool AbsentEntry(int directory, const char* name) {
  struct stat metadata;
  if (fstatat(directory, name, &metadata, AT_SYMLINK_NOFOLLOW) == 0) {
    return Reject(EEXIST);
  }
  return errno == ENOENT;
}

std::string RunRecord(std::string_view root_id,
                      std::string_view run_id,
                      const struct stat& metadata) {
  return "XRIO_STORAGE_RUN 1 " + std::string(root_id) + " " +
         std::string(run_id) + " " + std::to_string(metadata.st_dev) + " " +
         std::to_string(metadata.st_ino) + "\n";
}

bool RepairPending(int root, const char* name, std::string_view expected) {
  Descriptor file(OpenRecord(root, name, O_RDONLY));
  if (file.get() < 0) {
    return errno == ENOENT;
  }
  struct stat metadata;
  if (fstat(file.get(), &metadata) != 0) {
    return false;
  }
  if (metadata.st_size < 0 ||
      metadata.st_size > static_cast<off_t>(expected.size())) {
    return Reject(EINVAL);
  }
  std::string contents;
  if (!ReadContents(root, name, file.get(),
                    static_cast<size_t>(metadata.st_size), contents)) {
    return false;
  }
  if (!expected.starts_with(contents)) {
    return Reject(EINVAL);
  }
  // Repair requires full physical Run admission and the independently locked
  // matching lease: completed-writer proof or positive unstarted authority.
  // A private partial prefix grants no authority by itself.
  return SameEntry(root, name, metadata) && unlinkat(root, name, 0) == 0 &&
         fsync(root) == 0;
}

bool Retire(int root,
            int run,
            std::string_view root_id,
            std::string_view run_id,
            const struct stat& metadata,
            int browser_status,
            bool unstarted = false) {
  const std::string name =
      std::string(unstarted ? "discarded-" : "retired-") + std::string(run_id);
  const std::string pending = name + ".pending";
  struct stat existing;
  if (fstatat(root, name.c_str(), &existing, AT_SYMLINK_NOFOLLOW) == 0) {
    return Reject(EEXIST);
  }
  if (errno != ENOENT) {
    return false;
  }
  const std::string contents =
      std::string(unstarted ? "XRIO_STORAGE_DISCARDED 1 "
                            : "XRIO_STORAGE_RETIRED 1 ") +
      std::string(root_id) + " " + std::string(run_id) + " " +
      std::to_string(metadata.st_dev) + " " + std::to_string(metadata.st_ino) +
      (unstarted ? "" : " " + std::to_string(browser_status)) + "\n";
  // Preserve admitted removal authority outside the directory that will lose
  // its identity and lease. Completed writers and unstarted allocations use
  // distinct proof families; no user data is unlinked before durable publication.
  if (!RepairPending(root, pending.c_str(), contents) ||
      !WriteRecord(root, pending.c_str(), contents) ||
      syscall(__NR_renameat2, root, pending.c_str(), root, name.c_str(),
              RENAME_NOREPLACE) != 0 ||
      fsync(root) != 0) {
    return false;
  }
  return RemoveRun(root, run, run_id, metadata);
}

struct RetirementRecord {
  uint64_t device = 0;
  uint64_t inode = 0;
  int browser_status = 0;
};

bool DirectoryNumber(std::string_view text, uint64_t& number) {
  if (text.empty() || text.size() > 20 ||
      (text.size() > 1 && text.front() == '0')) {
    return Reject(EINVAL);
  }
  uint64_t value = 0;
  for (const char digit : text) {
    if (digit < '0' || digit > '9' ||
        value > (std::numeric_limits<uint64_t>::max() - (digit - '0')) / 10) {
      return Reject(EINVAL);
    }
    value = value * 10 + digit - '0';
  }
  number = value;
  return true;
}

bool ReadRetirement(int root,
                    const char* name,
                    int descriptor,
                    std::string_view root_id,
                    std::string_view run_id,
                    RetirementRecord& record,
                    bool unstarted = false) {
  struct stat metadata;
  if (fstat(descriptor, &metadata) != 0) {
    return false;
  }
  const std::string prefix =
      std::string(unstarted ? "XRIO_STORAGE_DISCARDED 1 "
                            : "XRIO_STORAGE_RETIRED 1 ") +
      std::string(root_id) + " " + std::string(run_id) + " ";
  if (metadata.st_size <
          static_cast<off_t>(prefix.size() + (unstarted ? 4 : 6)) ||
      metadata.st_size >
          static_cast<off_t>(prefix.size() + (unstarted ? 42 : 48))) {
    return Reject(EINVAL);
  }
  std::string contents;
  if (!ReadContents(root, name, descriptor,
                    static_cast<size_t>(metadata.st_size), contents)) {
    return false;
  }
  if (!contents.starts_with(prefix) || contents.back() != '\n') {
    return Reject(EINVAL);
  }
  std::string_view fields = std::string_view(contents).substr(prefix.size());
  fields.remove_suffix(1);
  const size_t first = fields.find(' ');
  if (unstarted) {
    return first != std::string_view::npos &&
           DirectoryNumber(fields.substr(0, first), record.device) &&
           DirectoryNumber(fields.substr(first + 1), record.inode);
  }
  const size_t second = first == std::string_view::npos
                            ? std::string_view::npos
                            : fields.find(' ', first + 1);
  if (second == std::string_view::npos) {
    return Reject(EINVAL);
  }
  return DirectoryNumber(fields.substr(0, first), record.device) &&
         DirectoryNumber(fields.substr(first + 1, second - first - 1),
                         record.inode) &&
         TerminalStatus(fields.substr(second + 1), record.browser_status);
}

bool OptionalRecord(int directory,
                    const char* name,
                    std::string_view expected) {
  Descriptor file(OpenRecord(directory, name, O_RDONLY));
  return file.get() < 0 ? errno == ENOENT
                        : ReadRecord(directory, name, file.get(), expected);
}

bool RecoverRemoved(int root,
                    std::string_view root_id,
                    std::string_view run_id,
                    int& browser_status,
                    bool& recovered,
                    bool unstarted = false) {
  const std::string name =
      std::string(unstarted ? "discarded-" : "retired-") + std::string(run_id);
  Descriptor file(OpenRecord(root, name.c_str(), O_RDONLY));
  if (file.get() < 0) {
    return errno == ENOENT;
  }
  RetirementRecord record;
  if (!ReadRetirement(root, name.c_str(), file.get(), root_id, run_id, record,
                      unstarted)) {
    return false;
  }
  const std::string run_name(run_id);
  const std::string pending = name + ".pending";
  if (!AbsentEntry(root, pending.c_str())) {
    return false;
  }
  Descriptor run(OpenDirectory(root, run_name.c_str(), true));
  if (run.get() < 0) {
    if (errno != ENOENT || !AbsentEntry(root, run_name.c_str()) ||
        fsync(root) != 0) {
      return false;
    }
  } else {
    struct stat metadata;
    if (!PrivateDirectory(run.get(), metadata)) {
      return false;
    }
    if (static_cast<uint64_t>(metadata.st_dev) != record.device ||
        static_cast<uint64_t>(metadata.st_ino) != record.inode) {
      return Reject(EINVAL);
    }
    // The published root record survives metadata unlinked by an earlier
    // helper. Records that still exist must remain valid, and any remaining
    // lease is independently locked through the resumed removal.
    Descriptor lease(OpenRecord(run.get(), "owner", O_RDWR));
    if (lease.get() < 0) {
      if (errno != ENOENT) {
        return false;
      }
    } else if (flock(lease.get(), LOCK_EX | LOCK_NB) != 0 ||
               !ReadRecord(run.get(), "owner", lease.get(),
                           unstarted
                               ? std::string()
                               : "XRIO_BROWSER_OWNER 1 " + run_name + "\n")) {
      return false;
    }
    Descriptor profile(OpenDirectory(run.get(), "profile", true));
    struct stat profile_metadata;
    if (profile.get() < 0) {
      if (errno != ENOENT) {
        return false;
      }
    } else if (!PrivateDirectory(profile.get(), profile_metadata)) {
      return false;
    }
    if (!OptionalRecord(run.get(), "identity",
                        RunRecord(root_id, run_id, metadata)) ||
        !(unstarted ? AbsentEntry(run.get(), "writers-stopped")
                    : OptionalRecord(
                          run.get(), "writers-stopped",
                          "XRIO_WRITERS_STOPPED 1 " + run_name + " " +
                              std::to_string(record.browser_status) + "\n")) ||
        !AbsentEntry(run.get(), "writers-stopped.pending") ||
        fsync(root) != 0 || !RemoveRun(root, run.get(), run_id, metadata)) {
      return false;
    }
  }
  browser_status = record.browser_status;
  recovered = true;
  return true;
}

struct ReceiptDescriptors {
  Descriptor lease{-1};
  Descriptor directory{-1};
};

bool ProofAbsent(int root, std::string_view run_id, bool unstarted) {
  const std::string name =
      std::string(unstarted ? "discarded-" : "retired-") + std::string(run_id);
  return AbsentEntry(root, name.c_str()) &&
         AbsentEntry(root, (name + ".pending").c_str());
}

bool Acknowledge(int root,
                 std::string_view root_id,
                 std::string_view run_id,
                 bool unstarted = false) {
  const std::string run(run_id);
  const std::string name =
      std::string(unstarted ? "discarded-" : "retired-") + run;
  const std::string pending = name + ".pending";
  if (!AbsentEntry(root, run.c_str()) || !AbsentEntry(root, pending.c_str()) ||
      !ProofAbsent(root, run_id, !unstarted)) {
    return false;
  }
  Descriptor file(OpenRecord(root, name.c_str(), O_RDONLY));
  if (file.get() < 0) {
    // A lost unlink report may have consumed the proof. Repeat directory sync
    // before confirming metadata absence; this is not a writer-barrier result.
    return errno == ENOENT && fsync(root) == 0;
  }
  RetirementRecord record;
  struct stat metadata;
  return ReadRetirement(root, name.c_str(), file.get(), root_id, run_id, record,
                        unstarted) &&
         fstat(file.get(), &metadata) == 0 &&
         SameEntry(root, name.c_str(), metadata) &&
         unlinkat(root, name.c_str(), 0) == 0 && fsync(root) == 0;
}

bool Run(int root,
         std::string_view root_id,
         std::string_view run_id,
         std::string_view action,
         int& browser_status,
         ReceiptDescriptors* receipt_descriptors) {
  const bool create = action == "create-run";
  const std::string name(run_id);
  if (create) {
    if (!ProofAbsent(root, run_id, false) || !ProofAbsent(root, run_id, true) ||
        !CreateDirectory(root, name.c_str())) {
      return false;
    }
  }
  Descriptor run(OpenDirectory(root, name.c_str(), true));
  struct stat metadata;
  if (run.get() < 0 || !PrivateDirectory(run.get(), metadata)) {
    return false;
  }
  const std::string expected = RunRecord(root_id, run_id, metadata);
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
  Descriptor lease(
      OpenRecord(run.get(), "owner",
                 (action == "check-completed-run" || action == "remove-run" ||
                  action == "begin-run" || action == "discard-run")
                     ? O_RDWR
                     : O_RDONLY));
  Descriptor profile(OpenDirectory(run.get(), "profile", true));
  struct stat lease_metadata;
  struct stat profile_metadata;
  if (identity.get() < 0 || lease.get() < 0 || profile.get() < 0 ||
      !ReadRecord(run.get(), "identity", identity.get(), expected) ||
      !PrivateDirectory(profile.get(), profile_metadata) ||
      fstat(lease.get(), &lease_metadata) != 0) {
    return false;
  }
  if (action == "check-completed-run" || action == "remove-run") {
    return Completion(run.get(), lease.get(), run_id, browser_status) &&
           (action != "remove-run" ||
            Retire(root, run.get(), root_id, run_id, metadata, browser_status));
  }
  if (action == "discard-run") {
    // The empty lease is positive unstarted authority only while independently
    // locked under the same Root locks that serialize complete launch
    // admission.
    return flock(lease.get(), LOCK_EX | LOCK_NB) == 0 &&
           ReadRecord(run.get(), "owner", lease.get(), "") &&
           AbsentEntry(run.get(), "writers-stopped") &&
           AbsentEntry(run.get(), "writers-stopped.pending") &&
           Retire(root, run.get(), root_id, run_id, metadata, 0, true);
  }
  if (action == "begin-run") {
    if (receipt_descriptors == nullptr) {
      return Reject(EINVAL);
    }
    if (!ProofAbsent(root, run_id, false) || !ProofAbsent(root, run_id, true) ||
        !ReadRecord(run.get(), "owner", lease.get(), "") ||
        !AbsentEntry(run.get(), "writers-stopped") ||
        !AbsentEntry(run.get(), "writers-stopped.pending")) {
      return false;
    }
    // Fixed receipt slots cannot replace any live admission capability. Root
    // retains its locks until these capabilities have completed lease Begin.
    return receipt_descriptors->lease.Duplicate(lease.get()) &&
           receipt_descriptors->directory.Duplicate(run.get());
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
          int& browser_status,
          CompletionReceipt* receipt = nullptr) {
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
  if (action == "remove-run" || action == "discard-run") {
    const bool unstarted = action == "discard-run";
    bool recovered = false;
    if (!ProofAbsent(root.get(), run_id, !unstarted) ||
        !RecoverRemoved(root.get(), identity, run_id, browser_status, recovered,
                        unstarted)) {
      return false;
    }
    if (recovered) {
      return true;
    }
  }
  if (action == "acknowledge-run" || action == "acknowledge-discard") {
    return Acknowledge(root.get(), identity, run_id,
                       action == "acknowledge-discard");
  }
  if (run_id.empty()) {
    return true;
  }
  ReceiptDescriptors descriptors;
  if (action == "begin-run" &&
      (receipt == nullptr || !parent.Duplicate(parent.get()) ||
       !root.Duplicate(root.get()) || !record.Duplicate(record.get()))) {
    return receipt == nullptr ? Reject(EINVAL) : false;
  }
  if (!Run(root.get(), identity, run_id, action, browser_status,
           receipt == nullptr ? nullptr : &descriptors)) {
    return false;
  }
  if (action != "begin-run") {
    return true;
  }
  // Duplicating the Root admission descriptions above fixed receipt slots keeps
  // their flock authority alive while lease Begin writes and syncs its
  // identity. Run's temporary descriptors have closed before the fixed slots
  // are assigned.
  return dup3(descriptors.lease.get(), CompletionReceipt::kLeaseDescriptor,
              O_CLOEXEC) >= 0 &&
         dup3(descriptors.directory.get(),
              CompletionReceipt::kDirectoryDescriptor, O_CLOEXEC) >= 0 &&
         receipt->Begin(run_id);
}

}  // namespace

bool StorageOwnership::BeginReceipt(std::string_view root_id,
                                    std::string_view path,
                                    std::string_view run_id,
                                    CompletionReceipt& receipt) {
  if (!Identity(root_id) || !RootPath(path) || !Identity(run_id)) {
    return Reject(EINVAL);
  }
  int browser_status = 0;
  return Root("begin-run", root_id, path, run_id, browser_status, &receipt);
}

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
    const bool run_command =
        arguments.size() == 4 &&
        (action == "create-run" || action == "check-run" ||
         action == "check-completed-run" || action == "remove-run" ||
         action == "acknowledge-run" || action == "discard-run" ||
         action == "acknowledge-discard") &&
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
                : action == "remove-run"          ? "removed"
                : action == "acknowledge-run"     ? "acknowledged"
                : action == "discard-run"         ? "discarded"
                : action == "acknowledge-discard" ? "discard-acknowledged"
                                                  : "owned";
    }
  } else {
    errno = EINVAL;
  }
  const int error = success ? 0 : errno;
  const std::string completion =
      (outcome == "completed" || outcome == "removed")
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
