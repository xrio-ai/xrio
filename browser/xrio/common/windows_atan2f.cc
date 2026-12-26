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

// atan2f as Windows x64 computes it: a port of AMD's atan2f (amd/win-libm,
// atan2f.c, with scaleDouble_1 and scaleDownDouble from libm_inlines.h), step
// for step. The C runtime's error routine, which the source calls for a NaN,
// gives back the value it is handed. Each statement is one operation of the
// original, which multiplies and adds without fusing, so that no compiler
// fuses or reorders an operation the original rounds on its own. The source
// computes in double from the float arguments and rounds to float at the end;
// raising the floating-point status flags, which changes no result, is left
// out.
#include "xrio/common/windows_math.h"

#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

float Float(uint32_t bits) {
  return std::bit_cast<float>(bits);
}

uint32_t Bits(float value) {
  return std::bit_cast<uint32_t>(value);
}

// atan(j / 256) for j from 16 to 256.
constexpr std::array<uint64_t, 241> kAtanJBy256 = {
    0x3faff55bb72cfde9, 0x3fb0f99ea71d52a6, 0x3fb1f86dbf082d58,
    0x3fb2f719318a4a9a, 0x3fb3f59f0e7c559d, 0x3fb4f3fd677292fb,
    0x3fb5f2324fd2d7b2, 0x3fb6f03bdcea4b0c, 0x3fb7ee182602f10e,
    0x3fb8ebc54478fb28, 0x3fb9e94153cfdcf1, 0x3fbae68a71c722b8,
    0x3fbbe39ebe6f07c3, 0x3fbce07c5c3cca32, 0x3fbddd21701eba6e,
    0x3fbed98c2190043a, 0x3fbfd5ba9aac2f6d, 0x3fc068d584212b3d,
    0x3fc0e6adccf40881, 0x3fc1646541060850, 0x3fc1e1fafb043726,
    0x3fc25f6e171a535c, 0x3fc2dcbdb2fba1ff, 0x3fc359e8edeb99a3,
    0x3fc3d6eee8c6626c, 0x3fc453cec6092a9e, 0x3fc4d087a9da4f17,
    0x3fc54d18ba11570a, 0x3fc5c9811e3ec269, 0x3fc645bfffb3aa73,
    0x3fc6c1d4898933d8, 0x3fc73dbde8a7d201, 0x3fc7b97b4bce5b02,
    0x3fc8350be398ebc7, 0x3fc8b06ee2879c28, 0x3fc92ba37d050271,
    0x3fc9a6a8e96c8626, 0x3fca217e601081a5, 0x3fca9c231b403279,
    0x3fcb1696574d780b, 0x3fcb90d7529260a2, 0x3fcc0ae54d768466,
    0x3fcc84bf8a742e6d, 0x3fccfe654e1d5395, 0x3fcd77d5df205736,
    0x3fcdf110864c9d9d, 0x3fce6a148e96ec4d, 0x3fcee2e1451d980c,
    0x3fcf5b75f92c80dd, 0x3fcfd3d1fc40dbe4, 0x3fd025fa510665b5,
    0x3fd061eea03d6290, 0x3fd09dc597d86362, 0x3fd0d97ee509acb3,
    0x3fd1151a362431c9, 0x3fd150973a9ce546, 0x3fd18bf5a30bf178,
    0x3fd1c735212dd883, 0x3fd2025567e47c95, 0x3fd23d562b381041,
    0x3fd278372057ef45, 0x3fd2b2f7fd9b5fe2, 0x3fd2ed987a823cfe,
    0x3fd328184fb58951, 0x3fd362773707ebcb, 0x3fd39cb4eb76157b,
    0x3fd3d6d129271134, 0x3fd410cbad6c7d32, 0x3fd44aa436c2af09,
    0x3fd4845a84d0c21b, 0x3fd4bdee586890e6, 0x3fd4f75f73869978,
    0x3fd530ad9951cd49, 0x3fd569d88e1b4cd7, 0x3fd5a2e0175e0f4e,
    0x3fd5dbc3fbbe768d, 0x3fd614840309cfe1, 0x3fd64d1ff635c1c5,
    0x3fd685979f5fa6fd, 0x3fd6bdeac9cbd76c, 0x3fd6f61941e4def0,
    0x3fd72e22d53aa2a9, 0x3fd7660752817501, 0x3fd79dc6899118d1,
    0x3fd7d5604b63b3f7, 0x3fd80cd46a14b1d0, 0x3fd84422b8df95d7,
    0x3fd87b4b0c1ebedb, 0x3fd8b24d394a1b25, 0x3fd8e92916f5cde8,
    0x3fd91fde7cd0c662, 0x3fd9566d43a34907, 0x3fd98cd5454d6b18,
    0x3fd9c3165cc58107, 0x3fd9f93066168001, 0x3fda2f233e5e530b,
    0x3fda64eec3cc23fc, 0x3fda9a92d59e98cf, 0x3fdad00f5422058b,
    0x3fdb056420ae9343, 0x3fdb3a911da65c6c, 0x3fdb6f962e737efb,
    0x3fdba473378624a5, 0x3fdbd9281e528191, 0x3fdc0db4c94ec9ef,
    0x3fdc42191ff11eb6, 0x3fdc76550aad71f8, 0x3fdcaa6872f3631b,
    0x3fdcde53432c1350, 0x3fdd121566b7f2ad, 0x3fdd45aec9ec862b,
    0x3fdd791f5a1226f4, 0x3fddac670561bb4f, 0x3fdddf85bb026974,
    0x3fde127b6b0744af, 0x3fde4548066cf51a, 0x3fde77eb7f175a34,
    0x3fdeaa65c7cf28c4, 0x3fdedcb6d43f8434, 0x3fdf0ede98f393cf,
    0x3fdf40dd0b541417, 0x3fdf72b221a4e495, 0x3fdfa45dd3029258,
    0x3fdfd5e0175fdf83, 0x3fe0039c73c1a40b, 0x3fe01c341e82422d,
    0x3fe034b709250488, 0x3fe04d25314342e5, 0x3fe0657e94db30cf,
    0x3fe07dc3324e9b38, 0x3fe095f30861a58f, 0x3fe0ae0e1639866c,
    0x3fe0c6145b5b43da, 0x3fe0de05d7aa6f7c, 0x3fe0f5e28b67e295,
    0x3fe10daa77307a0d, 0x3fe1255d9bfbd2a8, 0x3fe13cfbfb1b056e,
    0x3fe1548596376469, 0x3fe16bfa6f5137e1, 0x3fe1835a88be7c13,
    0x3fe19aa5e5299f99, 0x3fe1b1dc87904284, 0x3fe1c8fe7341f64f,
    0x3fe1e00babdefeb3, 0x3fe1f7043557138a, 0x3fe20de813e823b1,
    0x3fe224b74c1d192a, 0x3fe23b71e2cc9e6a, 0x3fe25217dd17e501,
    0x3fe268a940696da6, 0x3fe27f261273d1b3, 0x3fe2958e59308e30,
    0x3fe2abe21aded073, 0x3fe2c2215e024465, 0x3fe2d84c2961e48b,
    0x3fe2ee628406cbca, 0x3fe30464753b090a, 0x3fe31a52048874be,
    0x3fe3302b39b78856, 0x3fe345f01cce37bb, 0x3fe35ba0b60eccce,
    0x3fe3713d0df6c503, 0x3fe386c52d3db11e, 0x3fe39c391cd41719,
    0x3fe3b198e5e2564a, 0x3fe3c6e491c78dc4, 0x3fe3dc1c2a188504,
    0x3fe3f13fb89e96f4, 0x3fe4064f47569f48, 0x3fe41b4ae06fea41,
    0x3fe430328e4b26d5, 0x3fe445065b795b55, 0x3fe459c652badc7f,
    0x3fe46e727efe4715, 0x3fe4830aeb5f7bfd, 0x3fe4978fa3269ee1,
    0x3fe4ac00b1c71762, 0x3fe4c05e22de94e4, 0x3fe4d4a8023414e8,
    0x3fe4e8de5bb6ec04, 0x3fe4fd013b7dd17e, 0x3fe51110adc5ed81,
    0x3fe5250cbef1e9fa, 0x3fe538f57b89061e, 0x3fe54ccaf0362c8f,
    0x3fe5608d29c70c34, 0x3fe5743c352b33b9, 0x3fe587d81f732fba,
    0x3fe59b60f5cfab9d, 0x3fe5aed6c5909517, 0x3fe5c2399c244260,
    0x3fe5d58987169b18, 0x3fe5e8c6941043cf, 0x3fe5fbf0d0d5cc49,
    0x3fe60f084b46e05e, 0x3fe6220d115d7b8d, 0x3fe634ff312d1f3b,
    0x3fe647deb8e20b8f, 0x3fe65aabb6c07b02, 0x3fe66d663923e086,
    0x3fe6800e4e7e2857, 0x3fe692a40556fb6a, 0x3fe6a5276c4b0575,
    0x3fe6b798920b3d98, 0x3fe6c9f7855c3198, 0x3fe6dc44551553ae,
    0x3fe6ee7f10204aef, 0x3fe700a7c5784633, 0x3fe712be84295198,
    0x3fe724c35b4fae7b, 0x3fe736b65a172dff, 0x3fe748978fba8e0f,
    0x3fe75a670b82d8d8, 0x3fe76c24dcc6c6c0, 0x3fe77dd112ea22c7,
    0x3fe78f6bbd5d315e, 0x3fe7a0f4eb9c19a2, 0x3fe7b26cad2e50fd,
    0x3fe7c3d311a6092b, 0x3fe7d528289fa093, 0x3fe7e66c01c114fd,
    0x3fe7f79eacb97898, 0x3fe808c03940694a, 0x3fe819d0b7158a4c,
    0x3fe82ad036000005, 0x3fe83bbec5cdee22, 0x3fe84c9c7653f7ea,
    0x3fe85d69576cc2c5, 0x3fe86e2578f87ae5, 0x3fe87ed0eadc5a2a,
    0x3fe88f6bbd023118, 0x3fe89ff5ff57f1f7, 0x3fe8b06fc1cf3dfe,
    0x3fe8c0d9145cf49d, 0x3fe8d13206f8c4ca, 0x3fe8e17aa99cc05d,
    0x3fe8f1b30c44f167, 0x3fe901db3eeef187, 0x3fe911f35199833b,
    0x3fe921fb54442d18,
};

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kExponentBits = 0x7ff0000000000000;
constexpr uint64_t kInfinityBits = 0x7ff0000000000000;
constexpr int kExponentShift = 52;
constexpr int kExponentBias = 1023;
constexpr int kMantissaLength = 53;
// The quiet bit of a float NaN.
constexpr uint32_t kFloatQuietBit = 0x00400000;

constexpr uint64_t kPi = 0x400921fb54442d18;
constexpr uint64_t kPiBy2 = 0x3ff921fb54442d18;
constexpr uint64_t kPiBy4 = 0x3fe921fb54442d18;
constexpr uint64_t kThreePiBy4 = 0x4002d97c7f3321d2;
constexpr uint64_t k256 = 0x4070000000000000;
constexpr uint64_t kOneHalf = 0x3fe0000000000000;
constexpr uint64_t kOneSixteenth = 0x3fb0000000000000;
constexpr uint64_t kOneTenThousandth = 0x3f1a36e2eb1c432d;
// The series' coefficients: one beside the table, three below it.
constexpr uint64_t kTableSeries = 0x3fd5555555550877;
constexpr uint64_t kSeries1 = 0x3fd5555555555538;
constexpr uint64_t kSeries2 = 0x3fc99999999643a3;
constexpr uint64_t kSeries3 = 0x3fc2492482bd6be1;

int Exponent(uint64_t bits) {
  return static_cast<int>((bits & kExponentBits) >> kExponentShift);
}

// x * 2^n, n a normal exponent (scaleDouble_1).
double ScaleDouble(double x, int n) {
  const double t = Double(static_cast<uint64_t>(n + kExponentBias)
                          << kExponentShift);
  return x * t;
}

// The double of bits ux divided by 2^k, rounded in its bits where the result
// is subnormal (scaleDownDouble).
uint64_t ScaleDownDouble(uint64_t ux, int k) {
  const uint64_t xsign = ux & kSignBit;
  const uint64_t ax = ux & ~kSignBit;
  const int n = Exponent(ax) - k;
  uint64_t uy;
  if (n > 0) {
    const uint64_t uk = static_cast<uint64_t>(n) << kExponentShift;
    uy = (ax & ~kExponentBits) | uk;
  } else {
    uy = (ax & ~kExponentBits) | 0x0010000000000000;
    const int shift = 1 - n;
    if (shift > kMantissaLength + 1) {
      uy = 0;
    } else {
      uy >>= shift - 1;
      uy = (uy >> 1) + (uy & 1);
    }
  }
  return uy | xsign;
}

}  // namespace

float WindowsAtan2f(float fy, float fx) {
  double x = fx;
  double y = fy;

  uint64_t ux = Bits(x);
  uint64_t uy = Bits(y);
  const uint64_t aux = ux & ~kSignBit;
  const uint64_t auy = uy & ~kSignBit;
  const int xexp = Exponent(ux);
  const int yexp = Exponent(uy);
  const bool xneg = (ux & kSignBit) != 0;
  const bool yneg = (uy & kSignBit) != 0;
  const bool xzero = aux == 0;
  const bool yzero = auy == 0;
  const bool xnan = aux > kInfinityBits;
  const bool ynan = auy > kInfinityBits;
  const bool xinf = aux == kInfinityBits;
  const bool yinf = auy == kInfinityBits;

  const int diffexp = yexp - xexp;

  // A NaN comes back quiet, with its sign and payload, x's before y's: the
  // value the source hands the C runtime's error routine.
  if (xnan) {
    return Float(Bits(fx) | kFloatQuietBit);
  }
  if (ynan) {
    return Float(Bits(fy) | kFloatQuietBit);
  }
  if (yzero) {
    if (xneg) {
      if (yneg) {
        return static_cast<float>(-Double(kPi));
      }
      return static_cast<float>(Double(kPi));
    }
    return static_cast<float>(y);
  }
  if (xzero) {
    if (yneg) {
      return static_cast<float>(-Double(kPiBy2));
    }
    // The source computes pi/2 here without returning it, so a positive y
    // goes on: its exponent exceeds the zero's by more than 26, which gives
    // pi/2 below.
  }

  if (diffexp > 26) {
    // atan(x / y) is too small to change pi/2.
    if (yneg) {
      return static_cast<float>(-Double(kPiBy2));
    }
    return static_cast<float>(Double(kPiBy2));
  }
  if (diffexp < -13 && !xneg) {
    // Windows' library returns the quotient y / x itself here, rounded to
    // float, as an approximation of the angle.
    if (diffexp < -150) {
      if (yneg) {
        return -0.0f;
      }
      return 0.0f;
    }
    if (diffexp < -126) {
      // y is scaled up for the division and its quotient scaled back down.
      y = ScaleDouble(y, 100);
      y /= x;
      uy = Bits(y);
      uy = ScaleDownDouble(uy, 100);
      y = Double(uy);
      return static_cast<float>(y);
    }
    return static_cast<float>(y / x);
  }
  if (diffexp < -26 && xneg) {
    // atan(y / x) is too small to change pi.
    if (yneg) {
      return static_cast<float>(-Double(kPi));
    }
    return static_cast<float>(Double(kPi));
  }
  if (yinf && xinf) {
    if (xneg) {
      if (yneg) {
        return static_cast<float>(-Double(kThreePiBy4));
      }
      return static_cast<float>(Double(kThreePiBy4));
    }
    if (yneg) {
      return static_cast<float>(-Double(kPiBy4));
    }
    return static_cast<float>(Double(kPiBy4));
  }

  // atan(v / u) with 0 < v <= u, put in its quadrant at the end.
  double u = x;
  double v = y;
  if (xneg) {
    u = -x;
  }
  if (yneg) {
    v = -y;
  }
  const bool swap_vu = u < v;
  if (swap_vu) {
    const double uu = u;
    u = v;
    v = uu;
  }
  const double vbyu = v / u;

  double q;
  if (vbyu > Double(kOneSixteenth)) {
    // From the table's atan(c), c = index / 256, and a series in
    // r = (v - c u) / (u + c v).
    const double scaled = Double(k256) * vbyu;
    const unsigned int index =
        static_cast<unsigned int>(static_cast<int>(scaled + Double(kOneHalf)));
    const double j = static_cast<double>(index);
    const double v256 = Double(k256) * v;
    const double ju = j * u;
    const double numerator = v256 - ju;
    const double u256 = Double(k256) * u;
    const double jv = j * v;
    const double denominator = u256 + jv;
    const double r = numerator / denominator;
    const double s = r * r;
    const double rs = r * s;
    const double cubic = rs * Double(kTableSeries);
    const double q_plus_r =
        Double(kAtanJBy256[static_cast<size_t>(index - 16)]) + r;
    q = q_plus_r - cubic;
  } else if (vbyu < Double(kOneTenThousandth)) {
    // Below 1e-4, atan(v / u) is v / u.
    q = vbyu;
  } else {
    const double s = vbyu * vbyu;
    double series = s * Double(kSeries3);
    series = Double(kSeries2) - series;
    series = s * series;
    series = Double(kSeries1) - series;
    const double vbyu_s = vbyu * s;
    series = vbyu_s * series;
    q = vbyu - series;
  }

  if (swap_vu) {
    q = Double(kPiBy2) - q;
  }
  if (xneg) {
    q = Double(kPi) - q;
  }
  if (yneg) {
    q = -q;
  }
  return static_cast<float>(q);
}

}  // namespace xrio
