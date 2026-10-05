// SPDX-License-Identifier: AGPL-3.0-only

#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#include <cerrno>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <map>
#include <span>
#include <string>
#include <string_view>

#include "base/compiler_specific.h"
#include "xrio/process/completion_receipt.h"
#include "xrio/process/storage_ownership.h"

namespace xrio {
namespace {

constexpr int kCommandDescriptor = 3;
constexpr int kEventDescriptor = 4;
constexpr int kControlDescriptor = 5;
constexpr int kReportDescriptor = 6;
constexpr size_t kMaximumTrackedChildren = 4096;
constexpr auto kTerminationGrace = std::chrono::seconds(2);
using Clock = std::chrono::steady_clock;

// No reader, including an Engine that has exited, may hold cleanup hostage.
class Reporter {
 public:
  void Write(const std::string& message) {
    if (!available_) {
      return;
    }
    std::string_view remaining(message);
    while (!remaining.empty()) {
      const ssize_t count =
          write(kReportDescriptor, remaining.data(), remaining.size());
      if (count < 0 && errno == EINTR) {
        continue;
      }
      if (count <= 0) {
        available_ = false;
        close(kReportDescriptor);
        return;
      }
      remaining.remove_prefix(static_cast<size_t>(count));
    }
  }

  void Error(const char* operation, int error) {
    Write("{\"event\":\"error\",\"operation\":\"" + std::string(operation) +
          "\",\"errno\":" + std::to_string(error) + "}\n");
  }

 private:
  bool available_ = true;
};

struct Child {
  int descriptor;
  bool termination_sent = false;
  bool kill_sent = false;
};

class Owner {
 public:
  void Fault(const char* operation, int error) {
    if (!faulted_) {
      reporter_.Error(operation, error);
    }
    faulted_ = true;
    Retire();
  }

  void Retire() {
    if (!retiring_) {
      retiring_ = true;
      retired_at_ = Clock::now();
      reporter_.Write("{\"event\":\"retiring\"}\n");
    }
  }

  void Discover() {
    // This is discovery, never completion. The one waiter keeps a direct
    // child's identity unreaped until its pidfd is captured or it is waited.
    std::ifstream input("/proc/self/task/" + std::to_string(getpid()) +
                        "/children");
    if (!input.is_open()) {
      Fault("discoverChildren", errno);
      return;
    }
    pid_t process;
    while (input >> process) {
      if (process <= 0) {
        Fault("parseChildren", EPROTO);
        return;
      }
      if (children_.contains(process)) {
        continue;
      }
      if (children_.size() == kMaximumTrackedChildren) {
        // Retire and process further adopted children as reaping frees slots.
        // A bound cannot turn an omitted child into a completion result.
        Fault("childCapacity", E2BIG);
        continue;
      }
      const int descriptor =
          static_cast<int>(syscall(SYS_pidfd_open, process, 0));
      if (descriptor < 0) {
        Fault("openChildIdentity", errno);
        continue;
      }
      children_.emplace(process, Child{descriptor});
    }
    if (!input.eof()) {
      Fault("parseChildren", EPROTO);
    }
  }

  bool Signal(Child& child, int signal) {
    const long result =
        syscall(SYS_pidfd_send_signal, child.descriptor, signal, nullptr, 0);
    if (result != 0 && errno != ESRCH) {
      Fault("signalChild", errno);
      return false;
    }
    return true;
  }

  int Run(pid_t browser, int browser_descriptor, CompletionReceipt* receipt) {
    children_.emplace(browser, Child{browser_descriptor});
    reporter_.Write("{\"event\":\"ready\",\"browserPid\":" +
                    std::to_string(browser) + "}\n");
    bool browser_reaped = false;
    int browser_status = 0;
    for (;;) {
      Discover();
      for (;;) {
        int status = 0;
        const pid_t process = waitpid(-1, &status, WNOHANG | __WALL);
        if (process > 0) {
          if (!WIFEXITED(status) && !WIFSIGNALED(status)) {
            Fault("nonterminalChild", EPROTO);
            continue;
          }
          const auto child = children_.find(process);
          if (child != children_.end()) {
            close(child->second.descriptor);
            children_.erase(child);
          }
          if (process == browser) {
            browser_reaped = true;
            browser_status = status;
            Retire();
          }
          continue;
        }
        if (process == 0) {
          break;
        }
        if (errno == EINTR) {
          continue;
        }
        if (errno != ECHILD || !browser_reaped || !children_.empty()) {
          Fault("waitChildren", errno);
          break;
        }
        // Launches have retired and the browser is terminal. ECHILD with
        // __WALL, not a group probe or elapsed grace, is the writer barrier.
        if (!faulted_ && receipt != nullptr &&
            !receipt->Commit(browser_status)) {
          Fault("commitCompletionReceipt", errno);
        }
        reporter_.Write("{\"event\":\"writersStopped\",\"browserStatus\":" +
                        std::to_string(browser_status) + ",\"faulted\":" +
                        (faulted_ ? "true" : "false") + "}\n");
        return faulted_ ? 2 : 0;
      }

      // Blocking all signals retains custom-exit-signal children without
      // letting their notifications terminate the sole waiter. Only these
      // owner stop signals request retirement; the browser unblocks on exec.
      sigset_t stop_signals;
      sigemptyset(&stop_signals);
      for (int signal : {SIGTERM, SIGINT, SIGHUP}) {
        sigaddset(&stop_signals, signal);
      }
      const timespec immediate{0, 0};
      const int stop = sigtimedwait(&stop_signals, nullptr, &immediate);
      if (stop >= 0) {
        Retire();
      } else if (errno != EAGAIN && errno != EINTR) {
        Fault("readStopSignal", errno);
      }

      if (!retiring_) {
        pollfd control{kControlDescriptor, POLLIN, 0};
        const int result = poll(&control, 1, 20);
        if (result < 0 && errno != EINTR) {
          Fault("pollControl", errno);
        } else if (control.revents & (POLLERR | POLLNVAL)) {
          Fault("pollControl", EIO);
        } else if (control.revents & (POLLIN | POLLHUP)) {
          char command = 0;
          const ssize_t count = read(kControlDescriptor, &command, 1);
          if (count == 0 || (count == 1 && command == 'S')) {
            Retire();
          } else if (!(count < 0 && (errno == EINTR || errno == EAGAIN))) {
            Fault("readControl", count < 0 ? errno : EPROTO);
          }
        }
      }
      if (retiring_) {
        for (auto& [process, child] : children_) {
          if (!child.termination_sent) {
            child.termination_sent = Signal(child, SIGTERM);
          }
          if (!child.kill_sent &&
              Clock::now() - retired_at_ >= kTerminationGrace) {
            child.kill_sent = Signal(child, SIGKILL);
          }
        }
        // Unkillable children remain owned. No timeout exits this waiter or
        // acknowledges success; the caller must report its retained residue.
        poll(nullptr, 0, 20);
      }
    }
  }

 private:
  Reporter reporter_;
  std::map<pid_t, Child> children_;
  bool retiring_ = false;
  bool faulted_ = false;
  Clock::time_point retired_at_;
};

int Start(std::span<char*> arguments) {
  if (arguments.size() >= 2 &&
      std::string_view(arguments[1]) == "--storage-root") {
    return StorageOwnership::Command(arguments.subspan(2));
  }
  Reporter reporter;
  CompletionReceipt completion_receipt;
  CompletionReceipt* receipt = nullptr;
  std::string_view receipt_run_id;
  std::string_view owned_root_id;
  std::string_view owned_root_path;
  const bool owned_run =
      arguments.size() >= 6 && std::string_view(arguments[1]) == "--owned-run";
  if (owned_run) {
    receipt = &completion_receipt;
    owned_root_id = arguments[2];
    owned_root_path = arguments[3];
    receipt_run_id = arguments[4];
    arguments = arguments.subspan(4);
  } else if (arguments.size() >= 4 &&
             std::string_view(arguments[1]) == "--completion-receipt") {
    receipt = &completion_receipt;
    receipt_run_id = arguments[2];
    arguments = arguments.subspan(2);
  }
  if (arguments.size() < 2 || arguments[1][0] != '/') {
    reporter.Error("absoluteExecutable", EINVAL);
    return 2;
  }
  for (int descriptor : {kCommandDescriptor, kEventDescriptor,
                         kControlDescriptor, kReportDescriptor}) {
    if (fcntl(descriptor, F_GETFD) < 0) {
      reporter.Error("privateDescriptor", errno);
      return 2;
    }
  }
  const int flags = fcntl(kReportDescriptor, F_GETFL);
  if (flags < 0 || fcntl(kReportDescriptor, F_SETFL, flags | O_NONBLOCK) < 0) {
    reporter.Error("nonblockingReport", errno);
    return 2;
  }
  sigset_t blocked;
  sigfillset(&blocked);
  if (signal(SIGCHLD, SIG_DFL) == SIG_ERR ||
      sigprocmask(SIG_SETMASK, &blocked, nullptr) != 0 ||
      prctl(PR_SET_CHILD_SUBREAPER, 1) != 0) {
    reporter.Error("subreaper", errno);
    return 2;
  }
  int setting = 0;
  if (prctl(PR_GET_CHILD_SUBREAPER, &setting) != 0 || setting != 1) {
    reporter.Error("verifySubreaper", setting == 1 ? errno : ENOTSUP);
    return 2;
  }
  const int probe = static_cast<int>(syscall(SYS_pidfd_open, getpid(), 0));
  if (probe < 0 || syscall(SYS_pidfd_send_signal, probe, 0, nullptr, 0) != 0) {
    reporter.Error("processIdentityCapability", errno);
    if (probe >= 0) {
      close(probe);
    }
    return 2;
  }
  close(probe);
  std::ifstream children("/proc/self/task/" + std::to_string(getpid()) +
                         "/children");
  if (!children.is_open()) {
    reporter.Error("childDiscoveryCapability", errno);
    return 2;
  }
  children.close();
  if (receipt != nullptr) {
    const bool begun = owned_run ? StorageOwnership::BeginReceipt(
                                       owned_root_id, owned_root_path,
                                       receipt_run_id, *receipt)
                                 : receipt->Begin(receipt_run_id);
    if (!begun) {
      reporter.Error(owned_run ? "beginOwnedRun" : "beginCompletionReceipt",
                     errno);
      return 2;
    }
  }
  const pid_t browser = fork();
  if (browser < 0) {
    reporter.Error("forkBrowser", errno);
    return 2;
  }
  if (browser == 0) {
    close(kControlDescriptor);
    close(kReportDescriptor);
    close(CompletionReceipt::kLeaseDescriptor);
    close(CompletionReceipt::kDirectoryDescriptor);
    sigset_t unblocked;
    sigemptyset(&unblocked);
    if (sigprocmask(SIG_SETMASK, &unblocked, nullptr) != 0 ||
        signal(SIGCHLD, SIG_DFL) == SIG_ERR ||
        signal(SIGPIPE, SIG_DFL) == SIG_ERR || setpgid(0, 0) != 0) {
      _exit(126);
    }
    execv(arguments[1], arguments.subspan(1).data());
    _exit(127);
  }
  close(kCommandDescriptor);
  close(kEventDescriptor);
  const int descriptor = static_cast<int>(syscall(SYS_pidfd_open, browser, 0));
  Owner owner;
  if (descriptor < 0) {
    // The unreaped direct child cannot reuse its PID. Stop it, but retain
    // ownership and report failure instead of abandoning its descendants.
    const int error = errno;
    kill(browser, SIGKILL);
    owner.Fault("openBrowserIdentity", error);
  }
  return owner.Run(browser, descriptor, receipt);
}

}  // namespace
}  // namespace xrio

int main(int argc, char** argv) {
  if (argc < 0) {
    return 2;
  }
  // SAFETY: The process entry ABI supplies argc valid argument pointers and
  // an additional trailing null pointer, retained for execv's argument list.
  return xrio::Start(
      UNSAFE_BUFFERS(std::span(argv, static_cast<size_t>(argc))));
}
