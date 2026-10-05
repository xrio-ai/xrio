// SPDX-License-Identifier: AGPL-3.0-only
// External process fixture: a detached writer outside the root process group.

#include <fcntl.h>
#include <sched.h>
#include <signal.h>
#include <sys/mman.h>
#include <unistd.h>

#include <cstdlib>
#include <span>
#include <string_view>

#include "base/compiler_specific.h"

namespace xrio {
namespace {
struct Writer {
  const char* path;
  int acknowledgement;
};

int Write(void* argument) {
  const auto* writer = static_cast<Writer*>(argument);
  if (setsid() < 0 || signal(SIGTERM, SIG_IGN) == SIG_ERR) {
    return 2;
  }
  bool acknowledged = false;
  for (;;) {
    const int file = open(writer->path, O_WRONLY | O_CREAT | O_APPEND, 0600);
    if (file < 0 || write(file, "w", 1) != 1 || fsync(file) != 0) {
      return 3;
    }
    close(file);
    if (!acknowledged) {
      if (write(writer->acknowledgement, "R", 1) != 1) {
        return 4;
      }
      close(writer->acknowledgement);
      acknowledged = true;
    }
    usleep(20000);
  }
}
int Start(int argc, char** argv) {
  // The browser must never inherit the owner's durable identity capability.
  if (fcntl(7, F_GETFD) >= 0 || fcntl(8, F_GETFD) >= 0) {
    return 1;
  }
  if (argc != 2 && argc != 3) {
    return 1;
  }
  // SAFETY: The process entry ABI supplies argc valid argument pointers.
  const auto arguments =
      UNSAFE_BUFFERS(std::span(argv, static_cast<size_t>(argc)));
  if (arguments[1][0] != '/' ||
      (argc == 3 && std::string_view(arguments[2]) != "hold")) {
    return 1;
  }
  int acknowledgement[2];
  if (pipe(acknowledgement) != 0) {
    return 1;
  }
  constexpr size_t kStackBytes = 65536;
  void* stack = mmap(nullptr, kStackBytes, PROT_READ | PROT_WRITE,
                     MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (stack == MAP_FAILED) {
    return 1;
  }
  Writer writer{arguments[1], acknowledgement[1]};
  // SAFETY: mmap supplied kStackBytes writable bytes. Linux's downward-growing
  // stack ABI takes the address immediately past that region, not a byte read.
  void* stack_top = UNSAFE_BUFFERS(static_cast<char*>(stack) + kStackBytes);
  const pid_t child = clone(Write, stack_top, CLONE_PARENT | SIGCHLD, &writer);
  if (child < 0) {
    return 1;
  }
  close(acknowledgement[1]);
  char ready = 0;
  if (read(acknowledgement[0], &ready, 1) != 1 || ready != 'R') {
    return 1;
  }
  // The outer controller must observe the flush before causing a fault.
  // Descriptor 4 is this external fixture's private acknowledgement pipe.
  if (write(4, "R", 1) != 1) {
    return 1;
  }
  // CLONE_PARENT makes the detached writer the owner's direct child.
  // The root has observed an actual flush before exiting, not a timer guess.
  if (argc == 3) {
    for (;;) {
      pause();
    }
  }
  return 0;
}

}  // namespace
}  // namespace xrio

int main(int argc, char** argv) {
  return xrio::Start(argc, argv);
}
