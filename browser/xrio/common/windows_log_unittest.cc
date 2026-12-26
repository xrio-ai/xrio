// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests.
#include <bit>
#include <cstdint>
#include <ios>
#include <limits>

#include "testing/gtest/include/gtest/gtest.h"
#include "xrio/common/windows_math.h"

namespace xrio {
namespace {

uint64_t Bits(double value) {
  return std::bit_cast<uint64_t>(value);
}

double Double(uint64_t bits) {
  return std::bit_cast<double>(bits);
}

// Values a style sheet can write whose logarithms Chrome on Windows gives
// correctly rounded, where another common library gives the next double up.
TEST(WindowsMathLogTest, GivesWindowsResultsForShortDecimals) {
  EXPECT_EQ(Bits(WindowsLog(4.249)), 0x3ff7259dc4438ee1u);
  EXPECT_EQ(Bits(WindowsLog(6.443)), 0x3ffdced3146f523eu);
}

// Short decimals whose exact logarithms lie within 0.002 of a unit in the
// last place of a tie, which this function rounds away from the correctly
// rounded result (0x40180ca2e3f8ac4b, 0x3ff8b34629d71811 and
// 0xbfea90493680e0f1).
TEST(WindowsMathLogTest, RoundsAsWindowsNearATie) {
  EXPECT_EQ(Bits(WindowsLog(408.438)), 0x40180ca2e3f8ac4cu);
  EXPECT_EQ(Bits(WindowsLog(4.6822)), 0x3ff8b34629d71812u);
  EXPECT_EQ(Bits(WindowsLog(0.436)), 0xbfea90493680e0f2u);
}

// Inputs whose last bit depends on the multiply-adds being fused: computed
// with a separate multiply and add, each result would be one unit in the
// last place away.
TEST(WindowsMathLogTest, FusesMultiplyAddsAsWindowsDoesWithFma3) {
  // Within 1/16 of 1, the series in u = 2(x - 1) / (x + 1).
  EXPECT_EQ(Bits(WindowsLog(Double(0x3ff104284aa6eb5fu))),
            0x3faf875768a5c009u);
  // Elsewhere, the table and the series in r = f / F.
  EXPECT_EQ(Bits(WindowsLog(Double(0x3ff5b7c4b36cc000u))),
            0x3fd38e0ef5133179u);
  EXPECT_EQ(Bits(WindowsLog(Double(0x3f5024e52b8228a9u))),
            0xc01bb0a5061dc70bu);
}

// 0.9375 and 1.0625 and the doubles outside them belong to the table path;
// the doubles just inside them take the series near 1.
TEST(WindowsMathLogTest, ChoosesThePathAtTheEdgesNearOne) {
  EXPECT_EQ(Bits(WindowsLog(Double(0x3fedffffffffffffu))),
            0xbfb08598b59e3a0fu);
  EXPECT_EQ(Bits(WindowsLog(0.9375)), 0xbfb08598b59e3a07u);
  EXPECT_EQ(Bits(WindowsLog(Double(0x3fee000000000001u))),
            0xbfb08598b59e39feu);
  EXPECT_EQ(Bits(WindowsLog(1.0625)), 0x3faf0a30c01162a6u);
  EXPECT_EQ(Bits(WindowsLog(Double(0x3ff0ffffffffffffu))),
            0x3faf0a30c0116288u);
  EXPECT_EQ(Bits(WindowsLog(Double(0x3ff0000000000001u))),
            0x3cafffffffffffffu);
  EXPECT_EQ(Bits(WindowsLog(Double(0x3fefffffffffffffu))),
            0xbca0000000000000u);
}

TEST(WindowsMathLogTest, GivesExactAndWholeRangeResults) {
  EXPECT_EQ(Bits(WindowsLog(1.0)), Bits(0.0));
  EXPECT_EQ(Bits(WindowsLog(2.0)), 0x3fe62e42fefa39efu);
  EXPECT_EQ(Bits(WindowsLog(0.5)), 0xbfe62e42fefa39efu);
  EXPECT_EQ(Bits(WindowsLog(10.0)), 0x40026bb1bbb55516u);
  EXPECT_EQ(Bits(WindowsLog(Double(0x4005bf0a8b145769u))),
            0x3ff0000000000000u);
  EXPECT_EQ(Bits(WindowsLog(std::numeric_limits<double>::max())),
            0x40862e42fefa39efu);
  EXPECT_EQ(Bits(WindowsLog(std::numeric_limits<double>::min())),
            0xc086232bdd7abcd2u);
}

// Subnormals are normalized first, so they keep full precision.
TEST(WindowsMathLogTest, GivesSubnormalsTheirLogarithms) {
  EXPECT_EQ(Bits(WindowsLog(Double(0x0000000000000001u))),
            0xc0874385446d71c3u);
  EXPECT_EQ(Bits(WindowsLog(Double(0x000fffffffffffffu))),
            0xc086232bdd7abcd2u);
}

TEST(WindowsMathLogTest, HandlesValuesWithoutAFiniteLogarithm) {
  constexpr double kInfinity = std::numeric_limits<double>::infinity();

  EXPECT_EQ(WindowsLog(0.0), -kInfinity);
  EXPECT_EQ(WindowsLog(-0.0), -kInfinity);
  EXPECT_EQ(WindowsLog(kInfinity), kInfinity);
  // Windows gives a negative argument a quiet NaN with its sign bit set.
  EXPECT_EQ(Bits(WindowsLog(-1.0)), 0xfff8000000000000u);
  EXPECT_EQ(Bits(WindowsLog(-kInfinity)), 0xfff8000000000000u);
  EXPECT_EQ(Bits(WindowsLog(Double(0x8000000000000001u))),
            0xfff8000000000000u);
}

// A NaN comes back quiet, keeping its sign and payload.
TEST(WindowsMathLogTest, QuietsANaNAndKeepsItsPayload) {
  EXPECT_EQ(Bits(WindowsLog(Double(0x7ff8000000000000u))),
            0x7ff8000000000000u);
  EXPECT_EQ(Bits(WindowsLog(Double(0x7ff0000000000001u))),
            0x7ff8000000000001u);
  EXPECT_EQ(Bits(WindowsLog(Double(0xfff4000000abcdefu))),
            0xfffc000000abcdefu);
}

struct Row {
  uint64_t input;
  uint64_t expected;
};

// A sample of Windows' own results, as its library gives them on a processor
// with FMA3, NaN payloads included.
constexpr Row kWindowsResults[] = {
    // Inputs on which common libraries disagree.
    {0x40777cdef6636d3au, 0x4017b75dd588be54u},
    {0x3ff142a021906426u, 0x3fb368cb7006bdd5u},
    {0x40715d0f83b00edfu, 0x40168201d15fd7a2u},
    {0x3ff3699fc0763c34u, 0x3fc8bf25480ecd75u},
    {0x3ff1966d2440a167u, 0x3fb83811bba67c40u},
    {0x3fe63a917b14100du, 0xbfd7517a11679040u},
    {0x3fee08e32229e2d5u, 0xbfb039cd763924a0u},
    {0x3fe507b366901dacu, 0xbfdaddb58ad344bfu},
    {0x3ff164ab8ad187f2u, 0x3fb55fcce6c77bb4u},
    {0x3feff91b02cba390u, 0xbf4b96edc9e8507au},
    {0x3ff2483b78e92c81u, 0x3fc1112ea7e6a9e8u},
    {0x3ff973eec296bcf2u, 0x3fddb6197503acccu},
    {0x3ff2c05835fc9d92u, 0x3fc44f8596f55247u},
    {0x3ff1de65a5442319u, 0x3fbc475e90f8539au},
    {0x3ff51cb209c429e8u, 0x3fd1be950ee39610u},
    {0x3fe443a6fd4f6bf1u, 0xbfdd3d7849ee07d3u},
    {0x3fee3184d6e66e94u, 0xbfadc0c888c37e60u},
    {0x3ff2683eba8c0a29u, 0x3fc1f08d44f95dfau},
    {0x3ff1aae34bc0df8cu, 0x3fb9613a0c0b2faau},
    {0x3fec1bfdbc4ad682u, 0xbfc097d8a7655becu},
    {0x3fecff891b4d244du, 0xbfb93777f055a238u},
    {0x3fee5bdc918e51f8u, 0xbfaaf4b94fa7d4aeu},
    {0x3ff4fa9650492679u, 0x3fd156db7fbb4d68u},
    {0x3ffb39dcc806f8f0u, 0x3fe102bdb476d6d4u},
    {0x3fee7fa6daf71423u, 0xbfa89a8293428926u},
    {0x3ff0c7b8ad6d3cbdu, 0x3fa860280cf5b4feu},
    {0x3fe102baa1f87edbu, 0xbfe4387d49b74decu},
    {0x3ffa24562b7cee9fu, 0x3fdf6bc2bf5de4e8u},
    {0x3fec59ddd82d4353u, 0xbfbefe957b14ac64u},
    {0x3ff0df047583c296u, 0x3fab250ca27d2d16u},
    {0x3ff428ecef87d814u, 0x3fcd94d99a89df3cu},
    {0x3ff159d06d271f4fu, 0x3fb4bfd2edfc5372u},
    {0x3ff31956e6f98d23u, 0x3fc6a9743cb9f4ecu},
    {0x3ff0072d5c139342u, 0x3f5caf01d847ee5eu},
    {0x3ff0f4d3f89da9dau, 0x3fadb948a8fcca6au},
    {0x4054cc6aa84e831fu, 0x4011af48972b1de3u},
    {0x3ffa13eb24fa3f3eu, 0x3fdf43845ecf3bcdu},
    {0x3fee2b306b307c9fu, 0xbfae2c29ccd2cdc4u},
    {0x3ffcb7c6f4e40d66u, 0x3fe2b7c19cb87358u},
    {0x3ff0fdd49c6d4d71u, 0x3faec8d592303faau},
    {0x3fe44d35b470ca9eu, 0xbfdd1f5003868ea8u},
    {0x3fee876d3ac27110u, 0xbfa8180d870c13f6u},
    {0x3fee152bf9cd40deu, 0xbfafa25bc3f9baeeu},
    {0x3feeea96a14f0367u, 0xbfa1a37ae6277728u},
    {0x3fef62f4975803b3u, 0xbf93d2387b491066u},
    {0x3ff007ecf9c69c3fu, 0x3f5fac0f90817c08u},
    {0x3ffaa2a3374ab184u, 0x3fe04f0afc6f90e9u},
    {0x3fefe5ed15faf96fu, 0xbf6a1d8f317ae6a2u},
    {0x3ffda8a24cacc2a5u, 0x3fe3bfd66d76ab06u},
    {0x3fec8a9b7984c90eu, 0xbfbd47f178642d58u},
    {0x3ff7fb41912eb40au, 0x3fd9e67c2faca578u},
    {0x3ff22a397a1da9dau, 0x3fc03e691073367au},
    {0x3fee316d3adffb09u, 0xbfadc258e3e71a90u},
    {0x3ff18a6cef9e0d90u, 0x3fb78927e7bc5f84u},
    {0x3fefe0b4f923050eu, 0xbf6f5a5de49541e7u},
    {0x3ff465e5b77f5818u, 0x3fcf15b4cb657d8fu},
    {0x3ffeab54ba9a7722u, 0x3fe4d24e76da05f7u},
    {0x3fe06a269c28bdd1u, 0xbfe55caa170ebeccu},
    {0x3fee793ec37ca78bu, 0xbfa9061b23114aa7u},
    {0x3fecd3d3175141a5u, 0xbfbaba7eedf47d8au},
    {0x3ff13abc3bda388eu, 0x3fb2f3aa05b2ce59u},
    {0x3fefe34d4709e85cu, 0xbf6cbf9f01d205fdu},
    {0x3ff00d8be1f49781u, 0x3f6b0c52482fb16cu},
    {0x3ff14cd3677a3cedu, 0x3fb3ffe895384221u},
    // Tiny values, from 5e-324 to 1e-300.
    {0x000e827ccff7fc27u, 0xc08623f41933852au},
    {0x01a0aea16e612ee8u, 0xc085983539696595u},
    {0x000000000b73b3b5u, 0xc086aaee57e9bcbcu},
    {0x0107631d706c80b6u, 0xc085ccf4f729e026u},
    {0x016cfa6c905fb75fu, 0xc085a9f891dfabe9u},
    {0x016761160dfd9bfcu, 0xc085abb0445d4d0au},
    {0x01a50f863ed7ed11u, 0xc0859657e75aa6f6u},
    {0x0173806561f0e7b3u, 0xc085a7981dbf3421u},
    {0x0000002952638140u, 0xc086744dc3d716c3u},
    {0x0000000000a19893u, 0xc086c21defe01712u},
    {0x0000000091677b4eu, 0xc0869699a51d8bd0u},
    {0x0186c79663f5deb3u, 0xc085a0ce58a4c31fu},
    {0x01654b9d8c8acd5eu, 0xc085ac6f773dfd39u},
    {0x000000000b20ef5eu, 0xc086ab28fe699a3bu},
    {0x0137ec7dd7ede1e6u, 0xc085bc23cedfc9f6u},
    {0x00000007d0263a38u, 0xc08681a0e55bff17u},
    // From 0.5 to 2.
    {0x3fe15acbff9debfcu, 0xbfe39478b5736ee0u},
    {0x3ff050fc988aef27u, 0x3f940c92d45428cau},
    {0x3ff94dfe9c5f889bu, 0x3fdd566d5a7e1132u},
    {0x3ff8d97cde393999u, 0x3fdc2d14280e83cbu},
    {0x3fe6de1e5f45ec01u, 0xbfd5813b0c8b1dd7u},
    {0x3fe310eb6c2d4ba6u, 0xbfe0920484666347u},
    {0x3ffade055aff3d6eu, 0x3fe09613f67111e5u},
    {0x3fe92b1e767d36a8u, 0xbfcebd1507ed9ff1u},
    {0x3ffee5bed62dcbe1u, 0x3fe50f07ac487ec4u},
    {0x3ff34bd6c134085eu, 0x3fc7fa2963fb0145u},
    {0x3feb007f75eb5d84u, 0xbfc5bce42ee975e8u},
    {0x3fedb732887dae7bu, 0xbfb2f5cf08883dc3u},
    {0x3ff910a12a050d37u, 0x3fdcba7bfc459272u},
    {0x3ff9e0241909f420u, 0x3fdec3f31b183ba0u},
    {0x3ff10aba4cd59046u, 0x3fb026718945e96eu},
    {0x3fe0e401d76a20b1u, 0xbfe4727cc218bc83u},
    // Within 1/256 of 1.
    {0x3feffae629d012ebu, 0xbf4468f93b8dd15fu},
    {0x3ff009d7fc2a9263u, 0x3f63a9ec709ba5efu},
    {0x3ff00286a41b942eu, 0x3f443388af6d6e52u},
    {0x3ff006e502ddcd03u, 0x3f5b8e1c0b910057u},
    {0x3fefe66c2a98bd86u, 0xbf699e13b12642fdu},
    {0x3feff89195130a5fu, 0xbf4dbd1fd44abda2u},
    {0x3feff2bc7a5286b1u, 0xbf5a8c8c4b6b69e8u},
    {0x3ff009ab74698f18u, 0x3f6351131c910106u},
    {0x3ff00f6cc0a85e08u, 0x3f6ecaac0c0c780au},
    {0x3ff00a59dca60448u, 0x3f64ad09e17db951u},
    {0x3feff74c44f92c20u, 0xbf5169d44a8e6d15u},
    {0x3ff00c49f43a65a6u, 0x3f688a7d03112f04u},
    {0x3feff68777717693u, 0xbf52f3df3d9a6004u},
    {0x3ff00d595698ce1fu, 0x3f6aa7904001da73u},
    {0x3fefefa27801da99u, 0xbf6061b8b8a2375bu},
    {0x3feffb8bbff52721u, 0xbf41d23db5821596u},
    // From 2 to 1000.
    {0x40769453de960ba5u, 0x40178efa5be4d229u},
    {0x406bd351ccfedf0au, 0x40159f1f66721797u},
    {0x4064bdd1a02c57abu, 0x401472414429c782u},
    {0x406394b0ae5be5dau, 0x40143749b4daf217u},
    {0x40603be90ed64e9cu, 0x401377591d8baa48u},
    {0x40448e4b47f9c7d2u, 0x400dbaf757b74034u},
    {0x401569d65d91ce63u, 0x3ffad7f4ea4f2792u},
    {0x4071c1d93ba1e67au, 0x401698f7533623bbu},
    {0x4085d142e2a61b60u, 0x401a319b8d87e79du},
    {0x4037fe22dd4ca850u, 0x40096c086ad3c7f3u},
    {0x4072ad89bb5188e4u, 0x4016ccba2371aaabu},
    {0x4074cfd7053f5c34u, 0x40173b81d42e8483u},
    {0x4071bcc4dbcd1607u, 0x401697d23d02e388u},
    {0x4078c6d8de8f70cbu, 0x4017ee12fc6df1e8u},
    {0x408213bd04430573u, 0x40197107fb2884f3u},
    {0x408141bd2b500dc9u, 0x40194179f244cd09u},
    // From 1000 to 1.7e308.
    {0x7fed89b99be34f94u, 0x40862d9f09260fd4u},
    {0x7fa06e61d5011930u, 0x408612bfa11f6668u},
    {0x7fe1502459413184u, 0x40862958f5ec459eu},
    {0x7e21729559a51fd3u, 0x40858e24fb5abc32u},
    {0x7fdb6114e8057e71u, 0x408627780acaaae8u},
    {0x7fdb164f6ad5fe25u, 0x4086276213bfb095u},
    {0x7fac0abfe27c4c5cu, 0x4086170654bd0c83u},
    {0x7647e3b54035e333u, 0x4082d5f74b8c21c6u},
    {0x7fc54917c9728899u, 0x40861fe8e09711dbu},
    {0x553724bb7f5a65fdu, 0x406d8140d91c28dau},
    {0x7f9c2cc0fd8739f0u, 0x4086118471932c06u},
    {0x6aa7eb34912c6704u, 0x407d9d2545247866u},
    {0x40999858a1678741u, 0x401d9aea3858f838u},
    {0x5c52579594877496u, 0x4073ad34f7cf5556u},
    {0x473832cc2fbe660eu, 0x40543466c2423a5bu},
    {0x7fed59a5ee0fd322u, 0x40862d91f91faca3u},
    // Random bit patterns, negative values and NaNs among them.
    {0xdcf4bb99f4bea973u, 0xfff8000000000000u},
    {0xfb207ad051f88e0eu, 0xfff8000000000000u},
    {0xa9264355f5864e7au, 0xfff8000000000000u},
    {0x7572e2f8777f4916u, 0x40828bffb1bb3642u},
    {0x0431f26821c818bbu, 0xc084b44560b4f43fu},
    {0x12e089fd5c57f622u, 0xc07f3b9da0b33cbdu},
    {0x57e24f5d05fe5b31u, 0x407099c38004e61du},
    {0x4903e27ebab79bfcu, 0x40592e51305a7270u},
};

TEST(WindowsMathLogTest, GivesWindowsOwnResults) {
  for (const Row& row : kWindowsResults) {
    EXPECT_EQ(Bits(WindowsLog(Double(row.input))), row.expected)
        << std::hex << row.input;
  }
}

}  // namespace
}  // namespace xrio
