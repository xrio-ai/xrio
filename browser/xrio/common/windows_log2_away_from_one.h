// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_WINDOWS_LOG2_AWAY_FROM_ONE_H_
#define XRIO_COMMON_WINDOWS_LOG2_AWAY_FROM_ONE_H_

#include <cstdint>

namespace xrio::windows_log2 {

// ln(2Y) in two parts, lead + rest, where Y is a double's mantissa taken as a
// number in [1/2, 1). lead is a multiple of 2^-24, so that WindowsLog2 can
// multiply it by the leading part of log2(e) and add the exponent exactly.
struct LnParts {
  double lead;
  double rest;
};

// The natural logarithm WindowsLog2 takes away from one, as Chrome on Windows
// x64 computes it there: ln(1 + k/64) from a table, for the k whose
// 1 + k/64 is nearest 2Y, and an atanh series for the ratio of 2Y to that
// point. Written for Xrio from Windows' own results; no open library computes
// it this way. `mantissa` holds the 52 mantissa bits of a normal double, or of
// a subnormal once normalized.
LnParts LnAwayFromOne(uint64_t mantissa);

}  // namespace xrio::windows_log2

#endif  // XRIO_COMMON_WINDOWS_LOG2_AWAY_FROM_ONE_H_
