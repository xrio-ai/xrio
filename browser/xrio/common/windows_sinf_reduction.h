// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_WINDOWS_SINF_REDUCTION_H_
#define XRIO_COMMON_WINDOWS_SINF_REDUCTION_H_

#include <cstdint>

namespace xrio {

// What Windows x64's sinf, cosf and tanf share on a processor with FMA3,
// ported step for step in windows_sinf_reduction.cc: the reductions of a
// float's magnitude by pi/2, the sine polynomial and the special-value
// handler. Each function computes in double and rounds to float once.

// A magnitude reduced by pi/2: magnitude = n * pi/2 + r for a whole number n
// of quarter turns, with r in about [-pi/4, pi/4]. `region` holds n modulo 4,
// all a trigonometric function reads.
struct TrigfRemainder {
  double r;
  uint64_t region;
};

// Cody and Waite's reduction with pi/2 in two parts, which sinf, cosf and tanf
// each run below their own cut. `magnitude` must be a float's magnitude
// widened to double, below 3373259520, the highest of those cuts: the largest
// such float, 3373259264, gives 2147483545 quarter turns, within the 32-bit
// conversion the original makes.
TrigfRemainder ReduceTrigfModerate(double magnitude);

// The reduction sinf and tanf run inline above pi/4: Cody and Waite's below
// `large_cut`, the bits of the double at which the caller's original changes
// reduction, and at and above it one through the bits of 2/pi that keeps the
// leading 53 bits of the fraction alone. `magnitude` must be finite and above
// pi/4, and `large_cut` the bits of a double from 1 to 3373259520:
// a smaller exponent would pick bits of 2/pi outside the original's table.
TrigfRemainder ReduceTrigf(double magnitude, uint64_t large_cut);

// sin(r) for r in about [-pi/4, pi/4], by the polynomial sinf and cosf run
// alike.
double SinfPolynomial(double r);

// The result for an infinity or a NaN: an infinity gives the default NaN, its
// sign set, and a NaN comes back quiet, with its sign and payload.
float SinCosfSpecial(float x);

}  // namespace xrio

#endif  // XRIO_COMMON_WINDOWS_SINF_REDUCTION_H_
