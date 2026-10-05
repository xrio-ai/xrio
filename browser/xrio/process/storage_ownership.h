// SPDX-License-Identifier: AGPL-3.0-only

#ifndef XRIO_PROCESS_STORAGE_OWNERSHIP_H_
#define XRIO_PROCESS_STORAGE_OWNERSHIP_H_

#include <span>
#include <string_view>

namespace xrio {

class CompletionReceipt;

// This command interface constructs private ownership, checks completion and
// removes admitted runs under inactive leases and acknowledges absent-run
// retirement metadata. Read-only observations never
// transfer removal authority; removal independently holds its own locks.
class StorageOwnership {
 public:
  // Admit a fresh physical run, open its authority capabilities and begin its
  // independent receipt lease before browser birth. No browser is spawned here.
  static bool BeginReceipt(std::string_view root_id,
                           std::string_view path,
                           std::string_view run_id,
                           CompletionReceipt& receipt);

  // Execute a bounded native storage command and report a retained errno on
  // failure. The caller must supply fresh random identities, not page input.
  static int Command(std::span<char*> arguments);
};

}  // namespace xrio

#endif  // XRIO_PROCESS_STORAGE_OWNERSHIP_H_
