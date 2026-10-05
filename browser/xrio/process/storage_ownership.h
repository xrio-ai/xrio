// SPDX-License-Identifier: AGPL-3.0-only

#ifndef XRIO_PROCESS_STORAGE_OWNERSHIP_H_
#define XRIO_PROCESS_STORAGE_OWNERSHIP_H_

#include <span>

namespace xrio {

// This command interface constructs private ownership, checks completion and
// removes admitted runs under inactive leases. Read-only observations never
// transfer removal authority; removal independently holds its own locks.
class StorageOwnership {
 public:
  // Execute a bounded native storage command and report a retained errno on
  // failure. The caller must supply fresh random identities, not page input.
  static int Command(std::span<char*> arguments);
};

}  // namespace xrio

#endif  // XRIO_PROCESS_STORAGE_OWNERSHIP_H_
