// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_WINDOWS_SIN_REDUCTION_H_
#define XRIO_COMMON_WINDOWS_SIN_REDUCTION_H_

#include <cstdint>

namespace xrio {

// A non-negative x reduced by pi/2: x = n * pi/2 + head + tail for a whole
// number n of quarter turns, with head + tail in [-pi/4, pi/4] and tail below
// head's last bit. `region` holds n modulo 4, all a trigonometric function
// reads.
struct PiBy2Remainder {
  double head;
  double tail;
  uint64_t region;
};

// The two reductions by pi/2 that Windows x64's sin, cos and tan run on a
// processor with FMA3, ported step for step in windows_sin_reduction.cc. Each
// caller picks one by the magnitude of its argument, at the cut its own
// original makes.

// Boldo, Daumas and Li's reduction with a fused multiply-add, for moderate x.
// x must be finite, non-negative and below 2e7, the cut every caller's
// original makes before it takes the other reduction: the number of quarter
// turns then fits, far within, the 32-bit conversion the original makes.
PiBy2Remainder RemainderPiBy2Fma3Bdl(double x);

// The reduction for any larger x, through the bits of 2/pi. x must be finite
// and at least 1: its exponent picks the window of those bits it multiplies,
// and a smaller exponent would pick one outside them.
PiBy2Remainder RemainderPiBy2Fma3(double x);

// What the reduction through the bits of 2/pi is made of, which sinf and tanf
// run inline as well (windows_sinf_reduction.cc).

// 64 bits of 2/pi, read little-endian from byte `offset` of the original's
// table, as its eight-byte loads take them. `offset` is at most 150.
uint64_t TwoByPiBits(uint64_t offset);

// The 64-bit integer instructions the reduction runs, with their own rules
// where C++ has none.
namespace x64 {

// The 128-bit product of `mul`.
struct WideProduct {
  uint64_t low;
  uint64_t high;
};
WideProduct Multiply(uint64_t a, uint64_t b);

// `shl` and `shr`, which take a count modulo 64.
uint64_t ShiftLeft(uint64_t value, uint64_t count);
uint64_t ShiftRight(uint64_t value, uint64_t count);

// `bsr`: the index of the highest set bit, and for zero `unchanged`, since the
// instruction then leaves its destination as it was.
uint64_t BitScanReverse(uint64_t value, uint64_t unchanged);

}  // namespace x64

}  // namespace xrio

#endif  // XRIO_COMMON_WINDOWS_SIN_REDUCTION_H_
