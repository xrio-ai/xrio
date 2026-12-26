// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/common/windows_log2_away_from_one.h"

#include <array>
#include <bit>
#include <cmath>
#include <cstdint>

// Each operation rounds on its own: nothing is fused but where std::fma says
// so. Chromium builds with -ffp-contract=off, and this keeps it so under any
// setting that honors the pragma.
#pragma clang fp contract(off)

namespace xrio::windows_log2 {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

// ln(1 + k / 64) for k from 0 to 64, one entry for each end of the 64
// intervals, generated for this file from the mathematics: a leading part cut
// to a multiple of 2^-24, so that its product with the leading part of
// log2(e) and the sum of that product with the exponent are exact, and the
// rest.
constexpr std::array<uint64_t, 65> kLnLead = {
    0x0000000000000000, 0x3f8fc0a800000000, 0x3f9f829800000000,
    0x3fa7745800000000, 0x3faf0a3000000000, 0x3fb341d700000000,
    0x3fb6f0d200000000, 0x3fba926d00000000, 0x3fbe270700000000,
    0x3fc0d77e00000000, 0x3fc2955280000000, 0x3fc44d2b00000000,
    0x3fc5ff3000000000, 0x3fc7ab8900000000, 0x3fc9525a80000000,
    0x3fcaf3c900000000, 0x3fcc8ff780000000, 0x3fce270700000000,
    0x3fcfb91800000000, 0x3fd0a324c0000000, 0x3fd1675c80000000,
    0x3fd22941c0000000, 0x3fd2e8e280000000, 0x3fd3a64c40000000,
    0x3fd4618bc0000000, 0x3fd51aad80000000, 0x3fd5d1bd80000000,
    0x3fd686c800000000, 0x3fd739d7c0000000, 0x3fd7eaf800000000,
    0x3fd89a3380000000, 0x3fd9479400000000, 0x3fd9f323c0000000,
    0x3fda9cec80000000, 0x3fdb44f740000000, 0x3fdbeb4d80000000,
    0x3fdc8ff7c0000000, 0x3fdd32fe40000000, 0x3fddd46a00000000,
    0x3fde744240000000, 0x3fdf128f40000000, 0x3fdfaf5880000000,
    0x3fe02552a0000000, 0x3fe0723e40000000, 0x3fe0be72e0000000,
    0x3fe109f380000000, 0x3fe154c3c0000000, 0x3fe19ee6a0000000,
    0x3fe1e85f40000000, 0x3fe23130c0000000, 0x3fe2795e00000000,
    0x3fe2c0e9e0000000, 0x3fe307d720000000, 0x3fe34e2880000000,
    0x3fe393e0c0000000, 0x3fe3d90260000000, 0x3fe41d8fe0000000,
    0x3fe4618bc0000000, 0x3fe4a4f840000000, 0x3fe4e7d800000000,
    0x3fe52a2d20000000, 0x3fe56bf9c0000000, 0x3fe5ad4040000000,
    0x3fe5ee02a0000000, 0x3fe62e42e0000000,
};
constexpr std::array<uint64_t, 65> kLnTail = {
    0x0000000000000000, 0x3e361f807c79f3db, 0x3e6873c1980267c8,
    0x3e5ec65b9f88c69e, 0x3e58022c54cc2f99, 0x3e62c37a3a125330,
    0x3e615cad69737c93, 0x3e4d256ab1b285e9, 0x3e5b8abcb97a7aa2,
    0x3e6f34239659a5dc, 0x3e6e07fd48d30177, 0x3e6b32df4799f4f6,
    0x3e6c29e4f4f21cf9, 0x3e1086c848df1b59, 0x3e4cf456b4764130,
    0x3e63a02ffcb63398, 0x3e61e6a6886b0976, 0x3e6b8abcb97a7aa2,
    0x3e6b578f8aa35552, 0x3e6139c871afb9fc, 0x3e65d5d30701ce64,
    0x3e6de7bcb2d12143, 0x3e6d708e984e1665, 0x3e556945e9c72f36,
    0x3e20e2f613e85bda, 0x3e3cb7e0b42724f6, 0x3e6fac04e52846c7,
    0x3e5e9b14aec442be, 0x3e6b5de8034e7126, 0x3e6dc157e1b259d3,
    0x3e3b05096ad69c62, 0x3e5c2116faba4cdd, 0x3e665fcc25f95b47,
    0x3e5a9a08498d4850, 0x3e6de647b1465f77, 0x3e5da71b7bf7861d,
    0x3e3e6a6886b09760, 0x3e6f0075eab0ef64, 0x3e33071282fb989b,
    0x3e60eb43c3f1bed2, 0x3e5faf06ecb35c84, 0x3e4ef1e63db35f68,
    0x3e469743fb1a71a5, 0x3e6c1cdf404e5796, 0x3e4094aa0ada625f,
    0x3e6e2d4c96fde3ed, 0x3e62f4d5e9a98f34, 0x3e6467c96ecc5cbe,
    0x3e6e7040d03dec5a, 0x3e67bebf4282de37, 0x3e6289b11aeb783f,
    0x3e5a891d1772f538, 0x3e634f10be1fb591, 0x3e6d9ce1d316eb93,
    0x3e63562a19a9c442, 0x3e54e2adf548084c, 0x3e508ce55cc8c97a,
    0x3e30e2f613e85bda, 0x3e6db03ebb0227bf, 0x3e61b75bb09cb098,
    0x3e496f16abb9df23, 0x3e65b3f399411c62, 0x3e586b3e59f65355,
    0x3e52482ceae1ac13, 0x3e6efa39ef35793c,
};

constexpr uint64_t kHalf = 0x3fe0000000000000;

}  // namespace

// Windows' table holds ln(1 + k/64) at the 65 ends of 64 equal intervals of
// 2Y, where AMD's log2 has 256, and takes the point nearest 2Y: the rate at
// which its results differ from that code's grows with the distance from that
// point, and with nothing finer. Its series is the atanh series in
// u = 2 (Y - F) / (Y + F) with the quotient rounded, which alone of the forms
// tried gives its results. Y is the mantissa, in [1/2, 1), and F that point
// halved, the mantissa rounded to 6 bits, in [1/2, 1].
LnParts LnAwayFromOne(uint64_t mantissa) {
  const uint64_t rounded =
      (mantissa & 0x000fc00000000000) + ((mantissa & 0x0000200000000000) << 1);
  const uint64_t index = rounded >> 46;
  const double y = Double(mantissa | kHalf);
  const double f = Double(rounded | kHalf);
  const double difference = y - f;
  const double sum = y + f;
  const double half_u = difference / sum;
  const double u = half_u + half_u;
  const double v = u * u;
  // ln(Y / F) = u + u^3/12 + u^5/80 + u^7/448 + u^9/2304, with the doubles
  // nearest those coefficients.
  const double low_terms = std::fma(v, 1.0 / 80.0, 1.0 / 12.0);
  const double high_terms = std::fma(v, 1.0 / 2304.0, 1.0 / 448.0);
  const double u3 = v * u;
  double u7 = u3 * u3;
  u7 = u7 * u;
  const double series = std::fma(high_terms, u7, low_terms * u3);
  const double ln_ratio = u + series;
  return {Double(kLnLead[index]), Double(kLnTail[index]) + ln_ratio};
}

}  // namespace xrio::windows_log2
