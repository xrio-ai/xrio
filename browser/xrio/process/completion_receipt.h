// SPDX-License-Identifier: AGPL-3.0-only

#ifndef XRIO_PROCESS_COMPLETION_RECEIPT_H_
#define XRIO_PROCESS_COMPLETION_RECEIPT_H_

#include <string>
#include <string_view>

namespace xrio {

// A caller supplies a fresh private lease and its directory, not a path to
// sweep. Only the native ancestry barrier may publish the matching receipt.
class CompletionReceipt {
 public:
  static constexpr int kLeaseDescriptor = 7;
  static constexpr int kDirectoryDescriptor = 8;

  // Validate and sync a fresh private identity before any browser is born.
  bool Begin(std::string_view run_id);
  // Publish only after fault-free all-child completion. Failure retains data.
  bool Commit(int browser_status);

 private:
  bool Validate(bool fresh);
  std::string run_id_;
  std::string lease_;
};

}  // namespace xrio

#endif  // XRIO_PROCESS_COMPLETION_RECEIPT_H_
