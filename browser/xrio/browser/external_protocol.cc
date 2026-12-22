// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/external_protocol.h"

namespace xrio {

// Defined here rather than inline in the header, so that the code Chromium
// keeps for the system's step stays reachable where it is compiled, and its
// helpers need no removal for the build, which treats unreachable code as an
// error.

ExternalAddressStep NextExternalAddressStep(bool allowed) {
  return allowed ? ExternalAddressStep::kLaunch : ExternalAddressStep::kRefuse;
}

bool HandsAddressToSystem() {
  return false;
}

}  // namespace xrio
