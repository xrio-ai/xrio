// SPDX-License-Identifier: MIT
// Copyright (c) 2002-2019 Advanced Micro Devices, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this Software and associated documentaon files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.
//
// exp as Chrome on Windows x64 computes it on a processor with FMA3: a port of
// AMD's Windows implementation (amd/win-libm, exp.asm, the body it takes when
// FMA3 is available, with exp_special.c for the values it hands on), step for
// step, with the one departure Windows' own results show, at the bottom of
// the subnormal range. Each statement is one instruction of the original, so
// that no compiler fuses or reorders an operation the original rounds on its
// own, and std::fma stands exactly where the original fuses.
#include <array>
#include <bit>
#include <cmath>
#include <cstdint>

#include "xrio/common/windows_math.h"

// Each operation rounds on its own, as in the original: nothing is fused
// but where std::fma says so. Chromium builds with -ffp-contract=off, and
// this keeps it so under any setting that honors the pragma.
#pragma clang fp contract(off)

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

// 2^(j / 64) for j from 0 to 63.
constexpr std::array<uint64_t, 64> kTwoToJBy64 = {
    0x3ff0000000000000, 0x3ff02c9a3e778061, 0x3ff059b0d3158574,
    0x3ff0874518759bc8, 0x3ff0b5586cf9890f, 0x3ff0e3ec32d3d1a2,
    0x3ff11301d0125b51, 0x3ff1429aaea92de0, 0x3ff172b83c7d517b,
    0x3ff1a35beb6fcb75, 0x3ff1d4873168b9aa, 0x3ff2063b88628cd6,
    0x3ff2387a6e756238, 0x3ff26b4565e27cdd, 0x3ff29e9df51fdee1,
    0x3ff2d285a6e4030b, 0x3ff306fe0a31b715, 0x3ff33c08b26416ff,
    0x3ff371a7373aa9cb, 0x3ff3a7db34e59ff7, 0x3ff3dea64c123422,
    0x3ff4160a21f72e2a, 0x3ff44e086061892d, 0x3ff486a2b5c13cd0,
    0x3ff4bfdad5362a27, 0x3ff4f9b2769d2ca7, 0x3ff5342b569d4f82,
    0x3ff56f4736b527da, 0x3ff5ab07dd485429, 0x3ff5e76f15ad2148,
    0x3ff6247eb03a5585, 0x3ff6623882552225, 0x3ff6a09e667f3bcd,
    0x3ff6dfb23c651a2f, 0x3ff71f75e8ec5f74, 0x3ff75feb564267c9,
    0x3ff7a11473eb0187, 0x3ff7e2f336cf4e62, 0x3ff82589994cce13,
    0x3ff868d99b4492ed, 0x3ff8ace5422aa0db, 0x3ff8f1ae99157736,
    0x3ff93737b0cdc5e5, 0x3ff97d829fde4e50, 0x3ff9c49182a3f090,
    0x3ffa0c667b5de565, 0x3ffa5503b23e255d, 0x3ffa9e6b5579fdbf,
    0x3ffae89f995ad3ad, 0x3ffb33a2b84f15fb, 0x3ffb7f76f2fb5e47,
    0x3ffbcc1e904bc1d2, 0x3ffc199bdd85529c, 0x3ffc67f12e57d14b,
    0x3ffcb720dcef9069, 0x3ffd072d4a07897c, 0x3ffd5818dcfba487,
    0x3ffda9e603db3285, 0x3ffdfc97337b9b5f, 0x3ffe502ee78b3ff6,
    0x3ffea4afa2a490da, 0x3ffefa1bee615a27, 0x3fff50765b6e4540,
    0x3fffa7c1819e90d8,
};

// 2^(j / 64) split into a leading part with its low 28 bits clear and the
// rest. The original adds the rest first and the leading part last, so that
// the small terms are summed before the large one.
constexpr std::array<uint64_t, 64> kTwoToJBy64Head = {
    0x3ff0000000000000, 0x3ff02c9a30000000, 0x3ff059b0d0000000,
    0x3ff0874510000000, 0x3ff0b55860000000, 0x3ff0e3ec30000000,
    0x3ff11301d0000000, 0x3ff1429aa0000000, 0x3ff172b830000000,
    0x3ff1a35be0000000, 0x3ff1d48730000000, 0x3ff2063b80000000,
    0x3ff2387a60000000, 0x3ff26b4560000000, 0x3ff29e9df0000000,
    0x3ff2d285a0000000, 0x3ff306fe00000000, 0x3ff33c08b0000000,
    0x3ff371a730000000, 0x3ff3a7db30000000, 0x3ff3dea640000000,
    0x3ff4160a20000000, 0x3ff44e0860000000, 0x3ff486a2b0000000,
    0x3ff4bfdad0000000, 0x3ff4f9b270000000, 0x3ff5342b50000000,
    0x3ff56f4730000000, 0x3ff5ab07d0000000, 0x3ff5e76f10000000,
    0x3ff6247eb0000000, 0x3ff6623880000000, 0x3ff6a09e60000000,
    0x3ff6dfb230000000, 0x3ff71f75e0000000, 0x3ff75feb50000000,
    0x3ff7a11470000000, 0x3ff7e2f330000000, 0x3ff8258990000000,
    0x3ff868d990000000, 0x3ff8ace540000000, 0x3ff8f1ae90000000,
    0x3ff93737b0000000, 0x3ff97d8290000000, 0x3ff9c49180000000,
    0x3ffa0c6670000000, 0x3ffa5503b0000000, 0x3ffa9e6b50000000,
    0x3ffae89f90000000, 0x3ffb33a2b0000000, 0x3ffb7f76f0000000,
    0x3ffbcc1e90000000, 0x3ffc199bd0000000, 0x3ffc67f120000000,
    0x3ffcb720d0000000, 0x3ffd072d40000000, 0x3ffd5818d0000000,
    0x3ffda9e600000000, 0x3ffdfc9730000000, 0x3ffe502ee0000000,
    0x3ffea4afa0000000, 0x3ffefa1be0000000, 0x3fff507650000000,
    0x3fffa7c180000000,
};
constexpr std::array<uint64_t, 64> kTwoToJBy64Tail = {
    0x0000000000000000, 0x3e6cef00c1dcdef9, 0x3e48ac2ba1d73e2a,
    0x3e60eb37901186be, 0x3e69f3121ec53172, 0x3e469e8d10103a17,
    0x3df25b50a4ebbf1a, 0x3e6d525bbf668203, 0x3e68faa2f5b9bef9,
    0x3e66df96ea796d31, 0x3e368b9aa7805b80, 0x3e60c519ac771dd6,
    0x3e6ceac470cd83f5, 0x3e5789f37495e99c, 0x3e547f7b84b09745,
    0x3e5b900c2d002475, 0x3e64636e2a5bd1ab, 0x3e4320b7fa64e430,
    0x3e5ceaa72a9c5154, 0x3e53967fdba86f24, 0x3e682468446b6824,
    0x3e3f72e29f84325b, 0x3e18624b40c4dbd0, 0x3e5704f3404f068e,
    0x3e54d8a89c750e5e, 0x3e5a74b29ab4cf62, 0x3e5a753e077c2a0f,
    0x3e5ad49f699bb2c0, 0x3e6a90a852b19260, 0x3e56b48521ba6f93,
    0x3e0d2ac258f87d03, 0x3e42a91124893ecf, 0x3e59fcef32422cbe,
    0x3e68ca345de441c5, 0x3e61d8bee7ba46e1, 0x3e59099f22fdba6a,
    0x3e4f580c36bea881, 0x3e5b3d398841740a, 0x3e62999c25159f11,
    0x3e668925d901c83b, 0x3e415506dadd3e2a, 0x3e622aee6c57304e,
    0x3e29b8bc9e8a0387, 0x3e6fbc9c9f173d24, 0x3e451f8480e3e235,
    0x3e66bbcac96535b5, 0x3e41f12ae45a1224, 0x3e55e7f6fd0fac90,
    0x3e62b5a75abd0e69, 0x3e609e2bf5ed7fa1, 0x3e47daf237553d84,
    0x3e12f074891ee83d, 0x3e6b0aa538444196, 0x3e6cafa29694426f,
    0x3e69df20d22a0797, 0x3e640f12f71a1e45, 0x3e69f7490e4bb40b,
    0x3e4ed9942b84600d, 0x3e4bdcdaf5cb4656, 0x3e5e2cffd89cf44c,
    0x3e452486cc2c7b9d, 0x3e6cc2b44eee3fa4, 0x3e66dc8a80ce9f09,
    0x3e39e90d82e90a7e,
};

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kPositiveInfinity = 0x7ff0000000000000;
constexpr uint64_t kNegativeInfinity = 0xfff0000000000000;
constexpr uint64_t kQuietBit = 0x0008000000000000;
// 2^-26 and the smallest normal, compared as magnitudes' bits.
constexpr uint64_t kTwoToMinus26 = 0x3e50000000000000;
constexpr uint64_t kMinNormal = 0x0010000000000000;
// 709.78271289338397, above which the result overflows.
constexpr uint64_t kMaxArgument = 0x40862e42fefa39ef;
// -744.03460681327306, below which the exact result rounds to the smallest
// subnormal or to zero.
constexpr uint64_t kDenormalTinyThreshold = 0xc0874046dfefd9d0;
// -745.13321910194111, the least argument whose exact result still rounds to
// the smallest subnormal.
constexpr uint64_t kMinArgument = 0xc0874910d52d3051;
constexpr uint64_t kSmallestSubnormal = 0x0000000000000001;
constexpr uint64_t k64ByLn2 = 0x40571547652b82fe;
// -ln(2) / 64 split into a leading part with its low 16 bits clear and the
// rest, so that n times the leading part is exact.
constexpr uint64_t kMinusLn2By64Head = 0xbf862e42fefa0000;
constexpr uint64_t kMinusLn2By64Tail = 0xbd1cf79abc9e3b39;
constexpr uint64_t k1By720 = 0x3f56c16c16c16c17;
constexpr uint64_t k1By120 = 0x3f81111111111111;
constexpr uint64_t k1By24 = 0x3fa5555555555555;
constexpr uint64_t k1By6 = 0x3fc5555555555555;
constexpr uint64_t k1By2 = 0x3fe0000000000000;

}  // namespace

double WindowsExp(double x) {
  const uint64_t bits = std::bit_cast<uint64_t>(x);
  const uint64_t magnitude = bits & ~kSignBit;
  if (magnitude >= kPositiveInfinity) {
    if (bits == kPositiveInfinity) {
      return x;
    }
    if (bits == kNegativeInfinity) {
      return 0.0;
    }
    // A NaN comes back quiet, with its sign and payload.
    return Double(bits | kQuietBit);
  }
  if (!(x <= Double(kMaxArgument) && x >= Double(kDenormalTinyThreshold))) {
    if (x > Double(kMaxArgument)) {
      return Double(kPositiveInfinity);
    }
    // Windows departs from the original here. The original's FMA3 body
    // gives zero for every argument below the threshold. Windows gives the
    // smallest subnormal down to and including -745.13321910194111, as the
    // original's other body does but for that last argument, where it gives
    // zero: all 41,125 rows of Windows' results between the two (for example
    // -744.54803222395606) are the smallest subnormal, and the largest
    // argument there with a zero result is -745.13323386170077.
    if (x >= Double(kMinArgument)) {
      return Double(kSmallestSubnormal);
    }
    return 0.0;
  }

  if (magnitude <= kTwoToMinus26) {
    if (magnitude <= kMinNormal) {
      // The original adds the smallest normal to 1 only to raise inexact.
      return 1.0;
    }
    return x + 1.0;
  }

  // x * 64 / ln(2) = n + f, truncated toward zero, so that |f| < 1.
  const double scaled = x * Double(k64ByLn2);
  const int32_t n = static_cast<int32_t>(scaled);
  const double n_double = static_cast<double>(n);
  // The original computes both halves of r in one packed fused operation,
  // the tail's with an addend of zero, and adds them across.
  const double r_head = std::fma(n_double, Double(kMinusLn2By64Head), x);
  const double r_tail = std::fma(n_double, Double(kMinusLn2By64Tail), 0.0);
  const double r = r_head + r_tail;
  const int32_t j = n & 0x3f;
  const int32_t m = n >> 6;

  // q = r + r^2 * (1/2 + r * (1/6 + r * (1/24 + r * (1/120 + r / 720)))).
  double series = Double(k1By720);
  series = std::fma(series, r, Double(k1By120));
  series = std::fma(series, r, Double(k1By24));
  series = std::fma(series, r, Double(k1By6));
  series = std::fma(series, r, Double(k1By2));
  const double r_squared = r * r;
  const double q = std::fma(r_squared, series, r);

  // 2^(j / 64) * (1 + q), the tail added before the head.
  const double scaled_q = q * Double(kTwoToJBy64[j]);
  const double low = scaled_q + Double(kTwoToJBy64Tail[j]);
  const double result = low + Double(kTwoToJBy64Head[j]);

  if (m > -1022 || (m == -1022 && result >= 1.0)) {
    // 2^m goes straight into the exponent field, as an integer add of m's
    // low 32 bits shifted into place.
    const uint64_t exponent = static_cast<uint64_t>(static_cast<uint32_t>(m))
                              << 52;
    return Double(std::bit_cast<uint64_t>(result) + exponent);
  }
  // A subnormal result is rounded once, by a product with 2^m, itself a
  // subnormal or the smallest normal.
  const double two_to_m = Double(uint64_t{1} << (m + 1074));
  return result * two_to_m;
}

}  // namespace xrio
