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
#include "xrio/common/windows_math.h"

#include <array>
#include <bit>
#include <cmath>
#include <cstdint>

namespace xrio {
namespace {

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

// atan(j / 256) for j from 16 to 256, split into a leading part of 21 bits
// and the rest.
constexpr std::array<uint64_t, 241> kLead = {
    0x3faff55b00000000, 0x3fb0f99e00000000, 0x3fb1f86d00000000,
    0x3fb2f71900000000, 0x3fb3f59f00000000, 0x3fb4f3fd00000000,
    0x3fb5f23200000000, 0x3fb6f03b00000000, 0x3fb7ee1800000000,
    0x3fb8ebc500000000, 0x3fb9e94100000000, 0x3fbae68a00000000,
    0x3fbbe39e00000000, 0x3fbce07c00000000, 0x3fbddd2100000000,
    0x3fbed98c00000000, 0x3fbfd5ba00000000, 0x3fc068d500000000,
    0x3fc0e6ad00000000, 0x3fc1646500000000, 0x3fc1e1fa00000000,
    0x3fc25f6e00000000, 0x3fc2dcbd00000000, 0x3fc359e800000000,
    0x3fc3d6ee00000000, 0x3fc453ce00000000, 0x3fc4d08700000000,
    0x3fc54d1800000000, 0x3fc5c98100000000, 0x3fc645bf00000000,
    0x3fc6c1d400000000, 0x3fc73dbd00000000, 0x3fc7b97b00000000,
    0x3fc8350b00000000, 0x3fc8b06e00000000, 0x3fc92ba300000000,
    0x3fc9a6a800000000, 0x3fca217e00000000, 0x3fca9c2300000000,
    0x3fcb169600000000, 0x3fcb90d700000000, 0x3fcc0ae500000000,
    0x3fcc84bf00000000, 0x3fccfe6500000000, 0x3fcd77d500000000,
    0x3fcdf11000000000, 0x3fce6a1400000000, 0x3fcee2e100000000,
    0x3fcf5b7500000000, 0x3fcfd3d100000000, 0x3fd025fa00000000,
    0x3fd061ee00000000, 0x3fd09dc500000000, 0x3fd0d97e00000000,
    0x3fd1151a00000000, 0x3fd1509700000000, 0x3fd18bf500000000,
    0x3fd1c73500000000, 0x3fd2025500000000, 0x3fd23d5600000000,
    0x3fd2783700000000, 0x3fd2b2f700000000, 0x3fd2ed9800000000,
    0x3fd3281800000000, 0x3fd3627700000000, 0x3fd39cb400000000,
    0x3fd3d6d100000000, 0x3fd410cb00000000, 0x3fd44aa400000000,
    0x3fd4845a00000000, 0x3fd4bdee00000000, 0x3fd4f75f00000000,
    0x3fd530ad00000000, 0x3fd569d800000000, 0x3fd5a2e000000000,
    0x3fd5dbc300000000, 0x3fd6148400000000, 0x3fd64d1f00000000,
    0x3fd6859700000000, 0x3fd6bdea00000000, 0x3fd6f61900000000,
    0x3fd72e2200000000, 0x3fd7660700000000, 0x3fd79dc600000000,
    0x3fd7d56000000000, 0x3fd80cd400000000, 0x3fd8442200000000,
    0x3fd87b4b00000000, 0x3fd8b24d00000000, 0x3fd8e92900000000,
    0x3fd91fde00000000, 0x3fd9566d00000000, 0x3fd98cd500000000,
    0x3fd9c31600000000, 0x3fd9f93000000000, 0x3fda2f2300000000,
    0x3fda64ee00000000, 0x3fda9a9200000000, 0x3fdad00f00000000,
    0x3fdb056400000000, 0x3fdb3a9100000000, 0x3fdb6f9600000000,
    0x3fdba47300000000, 0x3fdbd92800000000, 0x3fdc0db400000000,
    0x3fdc421900000000, 0x3fdc765500000000, 0x3fdcaa6800000000,
    0x3fdcde5300000000, 0x3fdd121500000000, 0x3fdd45ae00000000,
    0x3fdd791f00000000, 0x3fddac6700000000, 0x3fdddf8500000000,
    0x3fde127b00000000, 0x3fde454800000000, 0x3fde77eb00000000,
    0x3fdeaa6500000000, 0x3fdedcb600000000, 0x3fdf0ede00000000,
    0x3fdf40dd00000000, 0x3fdf72b200000000, 0x3fdfa45d00000000,
    0x3fdfd5e000000000, 0x3fe0039c00000000, 0x3fe01c3400000000,
    0x3fe034b700000000, 0x3fe04d2500000000, 0x3fe0657e00000000,
    0x3fe07dc300000000, 0x3fe095f300000000, 0x3fe0ae0e00000000,
    0x3fe0c61400000000, 0x3fe0de0500000000, 0x3fe0f5e200000000,
    0x3fe10daa00000000, 0x3fe1255d00000000, 0x3fe13cfb00000000,
    0x3fe1548500000000, 0x3fe16bfa00000000, 0x3fe1835a00000000,
    0x3fe19aa500000000, 0x3fe1b1dc00000000, 0x3fe1c8fe00000000,
    0x3fe1e00b00000000, 0x3fe1f70400000000, 0x3fe20de800000000,
    0x3fe224b700000000, 0x3fe23b7100000000, 0x3fe2521700000000,
    0x3fe268a900000000, 0x3fe27f2600000000, 0x3fe2958e00000000,
    0x3fe2abe200000000, 0x3fe2c22100000000, 0x3fe2d84c00000000,
    0x3fe2ee6200000000, 0x3fe3046400000000, 0x3fe31a5200000000,
    0x3fe3302b00000000, 0x3fe345f000000000, 0x3fe35ba000000000,
    0x3fe3713d00000000, 0x3fe386c500000000, 0x3fe39c3900000000,
    0x3fe3b19800000000, 0x3fe3c6e400000000, 0x3fe3dc1c00000000,
    0x3fe3f13f00000000, 0x3fe4064f00000000, 0x3fe41b4a00000000,
    0x3fe4303200000000, 0x3fe4450600000000, 0x3fe459c600000000,
    0x3fe46e7200000000, 0x3fe4830a00000000, 0x3fe4978f00000000,
    0x3fe4ac0000000000, 0x3fe4c05e00000000, 0x3fe4d4a800000000,
    0x3fe4e8de00000000, 0x3fe4fd0100000000, 0x3fe5111000000000,
    0x3fe5250c00000000, 0x3fe538f500000000, 0x3fe54cca00000000,
    0x3fe5608d00000000, 0x3fe5743c00000000, 0x3fe587d800000000,
    0x3fe59b6000000000, 0x3fe5aed600000000, 0x3fe5c23900000000,
    0x3fe5d58900000000, 0x3fe5e8c600000000, 0x3fe5fbf000000000,
    0x3fe60f0800000000, 0x3fe6220d00000000, 0x3fe634ff00000000,
    0x3fe647de00000000, 0x3fe65aab00000000, 0x3fe66d6600000000,
    0x3fe6800e00000000, 0x3fe692a400000000, 0x3fe6a52700000000,
    0x3fe6b79800000000, 0x3fe6c9f700000000, 0x3fe6dc4400000000,
    0x3fe6ee7f00000000, 0x3fe700a700000000, 0x3fe712be00000000,
    0x3fe724c300000000, 0x3fe736b600000000, 0x3fe7489700000000,
    0x3fe75a6700000000, 0x3fe76c2400000000, 0x3fe77dd100000000,
    0x3fe78f6b00000000, 0x3fe7a0f400000000, 0x3fe7b26c00000000,
    0x3fe7c3d300000000, 0x3fe7d52800000000, 0x3fe7e66c00000000,
    0x3fe7f79e00000000, 0x3fe808c000000000, 0x3fe819d000000000,
    0x3fe82ad000000000, 0x3fe83bbe00000000, 0x3fe84c9c00000000,
    0x3fe85d6900000000, 0x3fe86e2500000000, 0x3fe87ed000000000,
    0x3fe88f6b00000000, 0x3fe89ff500000000, 0x3fe8b06f00000000,
    0x3fe8c0d900000000, 0x3fe8d13200000000, 0x3fe8e17a00000000,
    0x3fe8f1b300000000, 0x3fe901db00000000, 0x3fe911f300000000,
    0x3fe921fb00000000,
};
constexpr std::array<uint64_t, 241> kTail = {
    0x3e56e59fbd38db2c, 0x3e64e3aa54dedf96, 0x3e67e105ab1bda88,
    0x3e48c5254d013fd0, 0x3e2cf8ab3ad62670, 0x3e59dca4bec80468,
    0x3e53f4b5ec98a8da, 0x3e6b9d49619d81fe, 0x3e43017887460934,
    0x3e511e3eca0b9944, 0x3e54f3f73c5a332e, 0x3e5c71c8ae0e00a6,
    0x3e67cde0f86fbdc7, 0x3e570f328c889c72, 0x3e5c07ae9b994efe,
    0x3e40c8021d7b1698, 0x3e635585edb8cb22, 0x3e70842567b30e96,
    0x3e799e811031472e, 0x3e6041821416bcee, 0x3e7f6086e4dc96f4,
    0x3e471a535c5f1b58, 0x3e765f743fe63ca1, 0x3e7dbd733472d014,
    0x3e7d18cc4d8b0d1d, 0x3e78c12553c8fb29, 0x3e753b49e2e8f991,
    0x3e77422ae148c141, 0x3e4e3ec269df56a8, 0x3e7ff6754e7e0ac9,
    0x3e7131267b1b5aad, 0x3e7d14fa403a94bc, 0x3e62f396c089a3d8,
    0x3e7c731d78fa95bb, 0x3e7c50f385177399, 0x3e6f41409c6f2c20,
    0x3e7d2d90c4c39ec0, 0x3e680420696f2106, 0x3e4b40327943a2e8,
    0x3e65d35e02f3d2a2, 0x3e64a498288117b0, 0x3e635da119afb324,
    0x3e714e85cdb9a908, 0x3e638754e5547b9a, 0x3e7be40ae6ce3246,
    0x3e70c993b3bea7e7, 0x3e71d2dd89ac3359, 0x3e61476603332c46,
    0x3e7f25901bac55b7, 0x3e7f881b7c826e28, 0x3e7441996d698d20,
    0x3e8407ac521ea089, 0x3e82fb0c6c4b1723, 0x3e8ca135966a3e18,
    0x3e6b1218e4d646e4, 0x3e6d4e72a350d288, 0x3e84617e2f04c329,
    0x3e6096ec41e82650, 0x3e79f91f25773e6e, 0x3e659c0820f1d674,
    0x3e602bf7a2df1064, 0x3e8fb36bfc40508f, 0x3e7ea08f3f8dc892,
    0x3e73ed6254656a0e, 0x3e6b83f5e5e69c58, 0x3e8d6ec2af768592,
    0x3e6493889a226f94, 0x3e85ad8fa65279ba, 0x3e6b615784d45434,
    0x3e809a184368f145, 0x3e761a2439b0d91c, 0x3e7ce1a65e39a978,
    0x3e832a39a93b6a66, 0x3e81c3699af804e7, 0x3e575e0f4e44ede8,
    0x3e8f77ced1a7a83b, 0x3e284e7f0cb1b500, 0x3e8ec6b838b02dfe,
    0x3e83ebf4dfbeda87, 0x3e89397aed9cb475, 0x3e707937bc239c54,
    0x3e8aa754553131b6, 0x3e74a05d407c45dc, 0x3e8132231a206dd0,
    0x3e72d8ecfdd69c88, 0x3e7a852c74218606, 0x3e871bf2baeebb50,
    0x3e483d7db7491820, 0x3e6ca50d92b6da14, 0x3e56f5cde8530298,
    0x3e7f343198910740, 0x3e70e8d241ccd80a, 0x3e71535ac619e6c8,
    0x3e77316041c36cd2, 0x3e7985a000637d8e, 0x3e6f2f29858c0a68,
    0x3e8879847f96d909, 0x3e8ab3d319e12e42, 0x3e75088162dfc4c2,
    0x3e605749a1cd9d8c, 0x3e5da65c6c6b8618, 0x3e6739bf7df1ad64,
    0x3e6bc31252aa3340, 0x3e5e528191ad3aa8, 0x3e8929d93df19f18,
    0x3e5ff11eb693a080, 0x3e455ae3f145a3a0, 0x3e7cbcd8c6c0ca82,
    0x3e70cb04d425d304, 0x3e79adfcab5be678, 0x3e893d90c5662508,
    0x3e768489bd35ff40, 0x3e3586ed3da2b7e0, 0x3e87604d2e850eee,
    0x3e7ac1d12bfb53d8, 0x3e39b3d468274740, 0x3e7fc5d68d10e53c,
    0x3e88f9e51884becb, 0x3e8a87f0869c06d1, 0x3e831e7279f685fa,
    0x3e46a8282f9719b0, 0x3e60d2724a8a44e0, 0x3e8a60524b11ad4e,
    0x3e575fdf832750f0, 0x3e8cf06902e4cd36, 0x3e6e82422d4f6d10,
    0x3e524a091063e6c0, 0x3e78a1a172dc6f38, 0x3e929b6619f8a92d,
    0x3e79274d9c1b70c8, 0x3e50c34b1fbb7930, 0x3e6639866c20eb50,
    0x3e86d6d0f6832e9e, 0x3e9af54def99f25e, 0x3e916cfc52a00262,
    0x3e8dcc1e83569c32, 0x3e937f7a551ed425, 0x3e9f6360adc98887,
    0x3e92c6ec8d35a2c1, 0x3e8bd44df84cb036, 0x3e9117cf826e310e,
    0x3e9ca533f332cfc9, 0x3e90f208509dbc2e, 0x3e8cd07d93c945de,
    0x3e957bdfd67e6d72, 0x3e7aab89c516c658, 0x3e63e823b1a1b8a0,
    0x3e8307464a9d6d3c, 0x3e9c5993cd438843, 0x3e9ba2fca02ab554,
    0x3e801a5b6983a268, 0x3e6273d1b350efc8, 0x3e864c238c37b0c6,
    0x3e6aded07370a300, 0x3e878091197eb47e, 0x3e74b0f245e0dabc,
    0x3e9080d9794e2eaf, 0x3e8d4ec242b60c76, 0x3e4221d2f940caa0,
    0x3e7cdbc42b2bba5c, 0x3e6cce37bb440840, 0x3e96c1d999cf1dd0,
    0x3e5bed8a07eb0870, 0x3e769ed88f490e3c, 0x3e6cd41719b73ef0,
    0x3e9cbc4ac95b41b7, 0x3e9238f1b890f5d7, 0x3e750c4282259cc4,
    0x3e9713d2de87b3e2, 0x3e81d5a7d2255276, 0x3e9c0dfd48227ac1,
    0x3e91c964dab76753, 0x3e86de56d5704496, 0x3e84aeb71fd19968,
    0x3e8fbf91c57b1918, 0x3e9d6bef7fbe5d9a, 0x3e9464d3dc249066,
    0x3e9638e2ec4d9073, 0x3e716f4a7247ea7c, 0x3e31a0a740f1d440,
    0x3e86edbb0114a33c, 0x3e7dbee8bf1d513c, 0x3e95b8bdb0248f73,
    0x3e97de3d3f5eac64, 0x3e8ee24187ae448a, 0x3e9e06c591ec5192,
    0x3e74e3861a332738, 0x3e7a9599dcc2bfe4, 0x3e6f732fbad43468,
    0x3e9eb9f573b727d9, 0x3e98b212a2eb9897, 0x3e9384884c167215,
    0x3e90e2d363020051, 0x3e92820879fbd022, 0x3e9a1ab9893e4b30,
    0x3e82d1b817a24478, 0x3e615d7b8ded4878, 0x3e78968f9db3a5e4,
    0x3e971c4171fe135f, 0x3e96d80f605d0d8c, 0x3e7c91f043691590,
    0x3e839f8a15fce2b2, 0x3e455beda9d94b80, 0x3e8b12c15d60949a,
    0x3e924167b312bfe3, 0x3e90ab8633070277, 0x3e854554ebbc80ee,
    0x3e60204aef5a4bb8, 0x3e98af08c679cf2c, 0x3e90852a330ae6c8,
    0x3e86d3eb9ec32916, 0x3e8685cb7fcbbafe, 0x3e91f751c1e0bd95,
    0x3e5705b1b0f72560, 0x3e9b98d8d808ca92, 0x3e62ea22c75cc980,
    0x3e97aba62bca0350, 0x3e9d73833442278c, 0x3e95a5ca1fb18bf9,
    0x3e61a6092b6ecf28, 0x3e744fd049aac104, 0x3e2c114fd8df5180,
    0x3e95972f130feae5, 0x3e7ca034a55fe198, 0x3e96e2b149990227,
    0x3e7b00000294592c, 0x3e98b9bdc442620e, 0x3e8d94fdfabf3e4e,
    0x3e85db30b145ad9a, 0x3e8e3e1eb95022b0, 0x3e9d5b8b45442bd6,
    0x3e97a046231ecd2e, 0x3e9feafe3ef55232, 0x3e9839e7bfd78267,
    0x3e645cf49d6fa900, 0x3e4be3132b27f380, 0x3e9533980bb84f9f,
    0x3e5889e2ce3ba390, 0x3e7f7778c3ad0cc8, 0x3e846660cec4eba2,
    0x3e85110b4611a626,
};

constexpr uint64_t kSignBit = 0x8000000000000000;
constexpr uint64_t kExponentBits = 0x7ff0000000000000;
constexpr uint64_t kInfinityBits = 0x7ff0000000000000;
constexpr uint64_t kQuietBit = 0x0008000000000000;
constexpr int kExponentShift = 52;
constexpr int kExponentBias = 1023;
constexpr int kMantissaLength = 53;

constexpr uint64_t kPi = 0x400921fb54442d18;
constexpr uint64_t kPiBy2 = 0x3ff921fb54442d18;
constexpr uint64_t kPiBy4 = 0x3fe921fb54442d18;
constexpr uint64_t kThreePiBy4 = 0x4002d97c7f3321d2;
constexpr uint64_t kPiHead = 0x400921fb50000000;
constexpr uint64_t kPiTail = 0x3e6110b4611a6263;
constexpr uint64_t kPiBy2Head = 0x3ff921fb54442d18;
constexpr uint64_t kPiBy2Tail = 0x3c91a62633145c07;

// Every multiply-add of the computation is this one step. Windows' results
// on a processor with FMA3 are those of every one fused, rounded once; with
// each rounded twice they differ in the last bit for about one pair in 16,000
// drawn from [-1000, 1000].
double MultiplyAdd(double a, double b, double c) {
  return std::fma(a, b, c);
}

int Exponent(uint64_t bits) {
  return static_cast<int>((bits & kExponentBits) >> kExponentShift);
}

double PowerOfTwo(int n) {
  return Double(static_cast<uint64_t>(static_cast<int64_t>(n) + kExponentBias)
                << kExponentShift);
}

// x * 2^n in two steps, so that each factor stays a normal number.
double ScaleInTwoSteps(double x, int n) {
  const int n1 = n / 2;
  const int n2 = n - n1;
  return (x * PowerOfTwo(n1)) * PowerOfTwo(n2);
}

// The bits of a normal or subnormal number times 2^1024.
uint64_t ScaleUpBy1024(uint64_t bits) {
  if ((bits & kExponentBits) == 0) {
    // 4 with the subnormal's mantissa, less 4, is the subnormal times 2^1024.
    double scaled = Double(bits | 0x4010000000000000);
    if (bits & kSignBit) {
      scaled += 4.0;
    } else {
      scaled -= 4.0;
    }
    return Bits(scaled);
  }
  return bits + 0x4000000000000000;
}

// The bits of a number divided by 2^k, a subnormal result rounded half away
// from zero, not to even.
uint64_t ScaleDown(uint64_t bits, int k) {
  const uint64_t sign = bits & kSignBit;
  const uint64_t magnitude = bits & ~kSignBit;
  const int n = Exponent(magnitude) - k;
  uint64_t scaled;
  if (n > 0) {
    scaled = (magnitude & ~kExponentBits) |
             (static_cast<uint64_t>(n) << kExponentShift);
  } else {
    scaled = (magnitude & ~kExponentBits) | 0x0010000000000000;
    const int shift = 1 - n;
    if (shift > kMantissaLength + 1) {
      scaled = 0;
    } else {
      scaled >>= shift - 1;
      scaled = (scaled >> 1) + (scaled & 1);
    }
  }
  return scaled | sign;
}

}  // namespace

double WindowsAtan2(double y, double x) {
  uint64_t ux = Bits(x);
  uint64_t uy = Bits(y);
  const uint64_t aux = ux & ~kSignBit;
  const uint64_t auy = uy & ~kSignBit;
  int xexp = Exponent(ux);
  int yexp = Exponent(uy);
  const bool xneg = (ux & kSignBit) != 0;
  const bool yneg = (uy & kSignBit) != 0;
  const bool xzero = aux == 0;
  const bool yzero = auy == 0;
  const bool xnan = aux > kInfinityBits;
  const bool ynan = auy > kInfinityBits;
  const bool xinf = aux == kInfinityBits;
  const bool yinf = auy == kInfinityBits;
  int diffexp = yexp - xexp;

  // A NaN comes back quiet, with its sign and payload, x's before y's.
  if (xnan) {
    return Double(ux | kQuietBit);
  }
  if (ynan) {
    return Double(uy | kQuietBit);
  }
  if (yzero) {
    if (xneg) {
      return yneg ? -Double(kPi) : Double(kPi);
    }
    return y;
  }
  // A zero x with a positive y goes on: the exponent difference below gives
  // pi/2 as well.
  if (xzero && yneg) {
    return -Double(kPiBy2);
  }

  // Below 1/4, both are scaled up, so that no later step is subnormal.
  if (xexp < 1021 && yexp < 1021) {
    ux = ScaleUpBy1024(ux);
    uy = ScaleUpBy1024(uy);
    x = Double(ux);
    y = Double(uy);
    xexp = Exponent(ux);
    yexp = Exponent(uy);
    diffexp = yexp - xexp;
  }

  if (diffexp > 56) {
    // atan(x / y) is too small to change pi/2.
    return yneg ? -Double(kPiBy2) : Double(kPiBy2);
  }
  if (diffexp < -28 && !xneg) {
    // atan(y / x) is y / x to the last bit.
    if (diffexp < -1074) {
      return yneg ? -0.0 : 0.0;
    }
    if (diffexp < -1022) {
      // y is scaled up so that the division gives a normal number, which is
      // then scaled back down.
      y = y * PowerOfTwo(100);
      y /= x;
      return Double(ScaleDown(Bits(y), 100));
    }
    return y / x;
  }
  if (diffexp < -56 && xneg) {
    // atan(y / x) is too small to change pi.
    return yneg ? -Double(kPi) : Double(kPi);
  }
  if (yinf && xinf) {
    if (xneg) {
      return yneg ? -Double(kThreePiBy4) : Double(kThreePiBy4);
    }
    return yneg ? -Double(kPiBy4) : Double(kPiBy4);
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

  double q1;
  double q2;
  if (vbyu > Double(0x3fb0000000000000)) {
    // From the table's nearest atan(c), c = index / 256, and a series in
    // r = (v - c u) / (u + c v), with u split so that c u is exact.
    const int index = static_cast<int>(MultiplyAdd(256.0, vbyu, 0.5));
    q1 = Double(kLead[index - 16]);
    q2 = Double(kTail[index - 16]);
    const double c = static_cast<double>(index) / 256.0;
    const int m = Exponent(Bits(u)) - kExponentBias;
    u = ScaleInTwoSteps(u, -m);
    v = ScaleInTwoSteps(v, -m);
    const double u1 = Double(Bits(u) & 0xfffffffff8000000);
    const double u2 = u - u1;
    double numerator = MultiplyAdd(-c, u1, v);
    numerator = MultiplyAdd(-c, u2, numerator);
    const double denominator = MultiplyAdd(c, v, u);
    const double r = numerator / denominator;
    const double s = r * r;
    const double series =
        MultiplyAdd(-s, Double(0x3fc99992b9802d7d), Double(0x3fd5555555550877));
    const double q2_plus_r = q2 + r;
    q2 = MultiplyAdd(-r, s * series, q2_plus_r);
  } else if (vbyu < Double(0x3e45798ee2308c3a)) {
    // Below 1e-8, atan(v / u) is v / u.
    q1 = 0.0;
    q2 = vbyu;
  } else {
    // A series in v / u, its error term taken with u and v / u split in
    // halves, so that it does not cancel.
    const double u1 = Double(Bits(u) & 0xffffffff00000000);
    const double vu1 = Double(Bits(vbyu) & 0xffffffff00000000);
    const double u2 = u - u1;
    const double vu2 = vbyu - vu1;
    q1 = 0.0;
    const double s = vbyu * vbyu;
    double error = MultiplyAdd(-u1, vu1, v);
    error = MultiplyAdd(-u2, vu1, error);
    error = MultiplyAdd(-u, vu2, error);
    error = error / u;
    double series =
        MultiplyAdd(-s, Double(0x3fb70c3192d751c2), Double(0x3fbc718839b8c4eb));
    series = MultiplyAdd(-s, series, Double(0x3fc2492482bd6be1));
    series = MultiplyAdd(-s, series, Double(0x3fc99999999643a3));
    series = MultiplyAdd(-s, series, Double(0x3fd5555555555538));
    const double vbyu_s = vbyu * s;
    const double correction = MultiplyAdd(-vbyu_s, series, error);
    q2 = vbyu + correction;
  }

  if (swap_vu) {
    q1 = Double(kPiBy2Head) - q1;
    q2 = Double(kPiBy2Tail) - q2;
  }
  if (xneg) {
    q1 = Double(kPiHead) - q1;
    q2 = Double(kPiTail) - q2;
  }
  q1 = q1 + q2;
  if (yneg) {
    q1 = -q1;
  }
  return q1;
}

}  // namespace xrio
