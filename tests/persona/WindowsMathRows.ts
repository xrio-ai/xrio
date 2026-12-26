// SPDX-License-Identifier: AGPL-3.0-only
import { type MathRow, notRecorded, rowsOf } from "./WindowsMath.ts"

/**
 * The Windows math parity test's rows, by read. Each entry is a row's
 * functions, its arguments, the value Chrome on Windows reads (x86 with
 * FMA3, Windows' C runtime) and the value Chrome on Linux reads (glibc). The
 * numeric inputs are, for each read, the inputs nearest a tie, whose exact
 * result lies nearest halfway between two neighbouring results, among many
 * drawn at random over the function's range, where two libraries that round
 * differently part, and then special values: exact cases, the ends of a
 * function's range and the edges of the browser's own paths. A tie input is
 * kept only where a result one or two steps away would read differently.
 * A rotated square's rectangle is read at angles where its corner lies near
 * a float rounding boundary and the library's result near a tie, and a
 * filter's detune and a compressor's threshold where the one exp2f or powf
 * call they set lies nearest a tie. The paths', the rectangles' and the
 * renders' Linux values were read in Chromium 159 on Linux; the others are
 * glibc's, the same in glibc 2.35, 2.39 and 2.43.
 */
export const windowsMathRows: ReadonlyArray<MathRow> = [
  ...rowsOf("cssLog", [
    [["log"], ["28e2882994122521"], notRecorded, "c06ff3fb217d2f27"],
    [["log"], ["6b3c269270e434a4"], notRecorded, "407e0390b7b6739d"],
    [["log"], ["05f47dac745cb5c2"], notRecorded, "c08417f20e019121"],
    [["log"], ["47f18ff7a2c686e8"], notRecorded, "405634397e1aabf7"],
    [["log"], ["1b9274efdd48bdbd"], notRecorded, "c079344d11bf12cb"],
    [["log"], ["14485ed78e85d427"], notRecorded, "c07e416cef694d3c"],
    [["log"], ["5ed4e16da329d703"], notRecorded, "40756ae51f380182"],
    [["log"], ["236e83ace1c49c6e"], notRecorded, "c073c1f662f16b3a"],
    [["log"], ["5fd46969ff42f4ba"], notRecorded, "40761bfa34836544"],
    [["log"], ["6060a9db86038626"], notRecorded, "40767c8b578d06d3"],
    [["log"], ["4024d8da198643a2"], notRecorded, "4002c0a5fece4a55"],
    [["log"], ["3fd3368ad591c728"], notRecorded, "bff340b033777146"],
    [["log"], ["3f5c28386d19a4b2"], notRecorded, "c019770d04699f8e"],
    [["log"], ["401e4b4a85861b10"], notRecorded, "4000328050f74794"],
    [["log"], ["3fd4b0a60c6f92b1"], notRecorded, "bff211547c6ccd09"],
    [["log"], ["3fd960abf160d5c9"], notRecorded, "bfed99b998744ef1"],
    [["log"], ["40658bf929914ccc"], notRecorded, "401499426f7ea0de"],
    [["log"], ["403860fd95415b88"], notRecorded, "40098cbb5dbf5d29"],
    [["log"], ["40107bbc1100975f"], notRecorded, "3ff6a82a0a0302cd"],
    [["log"], ["3f639d7142e18cfd"], notRecorded, "c0182372f9bc41c8"],
    [["log"], ["3ff0000000001340"], notRecorded, "3d733ffffffff46c"],
    [["log"], ["3fefffffffffd980"], notRecorded, "bd73400000000b95"],
    [["log"], ["3ff00000000014c0"], notRecorded, "3d74bffffffff28c"],
    [["log"], ["3ff0000000001640"], notRecorded, "3d763ffffffff088"],
    [["log"], ["3fefffffffffcf80"], notRecorded, "bd78400000001261"],
    [["log"], ["3ff0000000001940"], notRecorded, "3d793fffffffec14"],
    [["log"], ["3fefffffffffca80"], notRecorded, "bd7ac0000000165d"],
    [["log"], ["3ff0000000001bc0"], notRecorded, "3d7bbfffffffe7f0"],
    [["log"], ["3fefffffffffc680"], notRecorded, "bd7cc000000019d5"],
    [["log"], ["3ff0000000001d40"], notRecorded, "3d7d3fffffffe544"],
    [["log"], ["4000000000000000"], notRecorded, "3fe62e42fefa39ef"],
    [["log"], ["4024000000000000"], notRecorded, "40026bb1bbb55516"],
    [["log"], ["3fe0000000000000"], notRecorded, "bfe62e42fefa39ef"],
    [["log"], ["4005bf0a8b145769"], notRecorded, "3ff0000000000000"],
    [["log"], ["400921fb54442d18"], notRecorded, "3ff250d048e7a1bd"],
    [["log"], ["0010000000000000"], notRecorded, "c086232bdd7abcd2"],
    [["log"], ["7fefffffffffffff"], notRecorded, "40862e42fefa39ef"],
    [["log"], ["3ff0000000000001"], notRecorded, "3cafffffffffffff"],
    [["log"], ["3fefffffffffffff"], notRecorded, "bca0000000000000"]
  ]),
  ...rowsOf("cssLog2", [
    [["log2"], ["7984e3943524c035"], notRecorded, "408ccb13cdf29fc7"],
    [["log2"], ["7223cc621c8ed4d6"], notRecorded, "40891a755ee5050b"],
    [["log2"], ["1a07f1d1b0679eaa"], notRecorded, "c082f358d302401d"],
    [["log2"], ["4bad10520cbbbeb2"], notRecorded, "40677b8e88762a72"],
    [["log2"], ["59dd46a4003fe09b"], notRecorded, "4079edf2408ba741"],
    [["log2"], ["3adb9d9941335c8e"], notRecorded, "c0544d9b083017ea"],
    [["log2"], ["36fb9d252d9ced0b"], notRecorded, "c061e6ce46267d4f"],
    [["log2"], ["160f3e82c6f373f7"], notRecorded, "c084f0469fb2f6b2"],
    [["log2"], ["495b2789550d1b72"], notRecorded, "4062d86b7298cc0b"],
    [["log2"], ["6eb164328b1d8f07"], notRecorded, "408760f660d1c5ba"],
    [["log2"], ["3fa36dae57ce3132"], notRecorded, "c012e12deb26ba1e"],
    [["log2"], ["40312a46e0a608f8"], notRecorded, "401067d809a0e5af"],
    [["log2"], ["406e0e9308318e90"], notRecorded, "401fa374f26fa8f1"],
    [["log2"], ["400f81efa8385991"], notRecorded, "3fffa45b721c9159"],
    [["log2"], ["3fa01c9d939d627a"], notRecorded, "c013f5b70b134652"],
    [["log2"], ["4017b57008b81729"], notRecorded, "400489ed4b447c19"],
    [["log2"], ["4028ce1914a6ff4b"], notRecorded, "400d0f7d42ced98d"],
    [["log2"], ["3fcc55830d099eb2"], notRecorded, "c001677f71106691"],
    [["log2"], ["3ff0008c6d0da163"], notRecorded, "3f2952818c178e7f"],
    [["log2"], ["3fefffffffffd3bc"], notRecorded, "bd7fee4f62d2e6a9"],
    [["log2"], ["3feffffffe1c0857"], notRecorded, "be35d1bd3d0ceac5"],
    [["log2"], ["3ff00000002d0484"], notRecorded, "3e103c97236553fd"],
    [["log2"], ["3feffffffffd20fa"], notRecorded, "bdc091a89ec9d151"],
    [["log2"], ["3fefffffffde2493"], notRecorded, "bdf86c39e1795d04"],
    [["log2"], ["3ff0021bf3805a3a"], notRecorded, "3f4856466e6908cd"],
    [["log2"], ["3ff27001acefc362"], notRecorded, "3fca2f73eb3c875d"],
    [["log2"], ["3ff00001686863ed"], notRecorded, "3ec03faa4fee9193"],
    [["log2"], ["3fefffffff133117"], notRecorded, "be255a45f36482c5"],
    [["log2"], ["4008000000000000"], notRecorded, "3ff95c01a39fbd68"],
    [["log2"], ["4024000000000000"], notRecorded, "400a934f0979a371"],
    [["log2"], ["3fb999999999999a"], notRecorded, "c00a934f0979a371"],
    [["log2"], ["4005bf0a8b145769"], notRecorded, "3ff71547652b82fe"],
    [["log2"], ["0010000000000000"], notRecorded, "c08ff00000000000"],
    [["log2"], ["7fefffffffffffff"], notRecorded, "4090000000000000"],
    [["log2"], ["3ff0000000000001"], notRecorded, "3cb71547652b82fd"]
  ]),
  ...rowsOf("cssExp", [
    [["exp"], ["c07cb134ad0a271d"], notRecorded, "1689e3861d493075"],
    [["exp"], ["407a8014e7173204"], notRecorded, "662a2c87e9998577"],
    [["exp"], ["408548d1d07b0998"], notRecorded, "7d58a4b091c6d5f6"],
    [["exp"], ["4052b5bd9af13c48"], notRecorded, "46af5c32cf434afc"],
    [["exp"], ["c07d0bffd2315074"], notRecorded, "1606befbbb052ba8"],
    [["exp"], ["c0729d0f97e23584"], notRecorded, "25144756aa9e9e9a"],
    [["exp"], ["c072000ce1744b9b"], notRecorded, "25f69dc63604dc07"],
    [["exp"], ["c08428ad45bc873f"], notRecorded, "05c43f3d69135541"],
    [["exp"], ["406aa9289cb07190"], notRecorded, "532a1e1f24e62a91"],
    [["exp"], ["40654b2d9a684edc"], notRecorded, "4f4b22b6400a3c8a"],
    [["exp"], ["c075f1c5bec8cc65"], notRecorded, "2045ebb3500a3928"],
    [["exp"], ["407be07316dbfe04"], notRecorded, "68265ae0abf0a82a"],
    [["exp"], ["4081398bdf09c07a"], notRecorded, "71a26d97f8d82d00"],
    [["exp"], ["c07cfb0fb6ce8f91"], notRecorded, "16206407079758b9"],
    [["exp"], ["407efba520c1cbec"], notRecorded, "6ca22d5e2c910a01"],
    [["exp"], ["3fca115157deec58"], notRecorded, "3ff39d2d54d4232e"],
    [["exp"], ["bfef0758f96e331c"], notRecorded, "3fd84516ff8485b9"],
    [["exp"], ["3fe3cf3343ec6c04"], notRecorded, "3ffdb6e2cfdd5b72"],
    [["exp"], ["bfaaa958e8117fa0"], notRecorded, "3fee605511f87ad7"],
    [["exp"], ["3fd81eaf3e48cdb0"], notRecorded, "3ff752d11531a4ab"],
    [["exp"], ["3fe8929fdff87ec8"], notRecorded, "40013dea6aaac9a4"],
    [["exp"], ["bfd341adbd6440c4"], notRecorded, "3fe7af6c155f336c"],
    [["exp"], ["3fb91ffd57c4ec00"], notRecorded, "3ff1a6634a5b5bbe"],
    [["exp"], ["bfc5ee6dbf88c5d0"], notRecorded, "3feaf60e457dbde7"],
    [["exp"], ["3fb9c7c8f5930410"], notRecorded, "3ff1b1f8aa5ccbb0"],
    [["exp"], ["bfdefa325ea93354"], notRecorded, "3fe3b8bb9527885a"],
    [["exp"], ["bfd89af2e4e22f4c"], notRecorded, "3fe5c9470676de58"],
    [["exp"], ["bfe3d07552be8356"], notRecorded, "3fe13a62024e721b"],
    [["exp"], ["3f5e872106377400"], notRecorded, "3ff007a39a85364c"],
    [["exp"], ["3fe8839f7c5132ba"], notRecorded, "400135d713d1e2bd"],
    [["exp"], ["3ff0000000000000"], notRecorded, "4005bf0a8b145769"],
    [["exp"], ["bff0000000000000"], notRecorded, "3fd78b56362cef38"],
    [["exp"], ["3fe0000000000000"], notRecorded, "3ffa61298e1e069c"],
    [["exp"], ["3e10000000000000"], notRecorded, "3ff0000000400000"],
    [["exp"], ["be10000000000000"], notRecorded, "3fefffffff800000"],
    [["exp"], ["4085900000000000"], notRecorded, "7e26009282aba144"],
    [["exp"], ["3fe62e42fefa39ef"], notRecorded, "4000000000000000"]
  ]),
  ...rowsOf("cssPow", [
    [["pow"], ["3ff6b6769feee8b8", "3fd384e3cb74da00"], notRecorded, "3ff1cde2d63ca210"],
    [["pow"], ["407027d1ace205b9", "c02cad0ab78a597e"], notRecorded, "38c11a229f060662"],
    [["pow"], ["402ae9680043576d", "c01f358f6ab7a4ec"], notRecorded, "3e1ab96866216c19"],
    [["pow"], ["407694fa4dbe8a3e", "4022f7340a99b892"], notRecorded, "44f7dbcfbcabeb5f"],
    [["pow"], ["405cc98ff6f7bed0", "c02b9dfbb12e5888"], notRecorded, "3a05d2a6956048e7"],
    [["pow"], ["3fbbe06a5055ba79", "4023c81ed13cde28"], notRecorded, "3df485315a3cd74a"],
    [["pow"], ["401fcccc6baae32b", "c031aa401585f726"], notRecorded, "3ca1ef3bfebb30e6"],
    [["pow"], ["3ff384b5912630f7", "c01eec168900da16"], notRecorded, "3fcb88d25226bd9e"],
    [["pow"], ["40352d6108d2b825", "40338343f6f7fd8a"], notRecorded, "454ec1cb7f0535c8"],
    [["pow"], ["407b5ac86ad2b918", "402de97d298b49e4"], notRecorded, "4822a289a01f5898"],
    [["pow"], ["3fa09a676658216e", "40291999e6fd8810"], notRecorded, "3c0e45e49401061e"],
    [["pow"], ["3f5e3c7afbb14665", "c0163e323467183e"], notRecorded, "4316a689090ead37"],
    [["pow"], ["407195cf33582141", "c002798a40d618a8"], notRecorded, "3ec2836bd3d8c9fc"],
    [["pow"], ["3f57e76a29db1636", "40290f6d9eebf87c"], notRecorded, "388f0912baf3e5c7"],
    [["pow"], ["40867faa0a27374b", "3ffe2a701ad89380"], notRecorded, "410dc31fa5678679"],
    [["pow"], ["3ff00000005ff47e", "c1515a5f847fa250"], notRecorded, "3fefcc21568cd6b8"],
    [["pow"], ["3ff0000129d591ca", "c18200790383c413"], notRecorded, "3c27be97fcc8487c"],
    [["pow"], ["3fefff0fd7ef29e0", "415177b5bee5e7e2"], notRecorded, "10a5dca2ab242f00"],
    [["pow"], ["3ff00415ca4fdd75", "408595f472f99f25"], notRecorded, "3fffda8e7a694f56"],
    [["pow"], ["3ff002ea29349656", "c12545b787e121e9"], notRecorded, "133921c19d0d032d"],
    [["pow"], ["3ff0000276ecaa55", "c060d7ff0f717ae6"], notRecorded, "3feffd67e91f341a"],
    [["pow"], ["3ff00000346ebbca", "c09dd63a5507a775"], notRecorded, "3feffcf1ef775742"],
    [["pow"], ["3feffbb047e96d37", "40c5d2e241492c73"], notRecorded, "3f66d7fcbb5fa4fd"],
    [["pow"], ["3ff0000002972cbe", "c151663ea4e280f2"], notRecorded, "3fee9f3b6f5b8e24"],
    [["pow"], ["3fefffff5b123be0", "c16ae75590804180"], notRecorded, "40530bf6c84d3b2d"],
    [["pow"], ["3fefffedec9422b1", "40b554a9fdf33734"], notRecorded, "3fee875c3e88480b"],
    [["pow"], ["3feffcc838b8ed0c", "40f0ef785b1037ed"], notRecorded, "3d79a95b6749cfc5"],
    [["pow"], ["3feffffffdc401fa", "416d7d44b841760a"], notRecorded, "3fee017c6a332fea"],
    [["pow"], ["3ff0034988f16eaf", "40da5cb5063b44b9"], notRecorded, "41e2ef836ed8dffd"],
    [["pow"], ["3feffdcc0171b248", "40d08cdb99da8473"], notRecorded, "3f857638744153d4"],
    [["pow"], ["4000000000000000", "3fe0000000000000"], notRecorded, "3ff6a09e667f3bcd"],
    [["pow"], ["4024000000000000", "bff0000000000000"], notRecorded, "3fb999999999999a"],
    [["pow"], ["4005bf0a8b145769", "400921fb54442d18"], notRecorded, "403724046eb09338"],
    [["pow"], ["400921fb54442d18", "4005bf0a8b145769"], notRecorded, "4036758b5c381110"],
    [["pow"], ["3ff0000000001000", "41cdcd6500000000"], notRecorded, "3ff003ba1bae53ec"],
    [["pow"], ["c000000000000000", "4008000000000000"], notRecorded, "c020000000000000"],
    [["pow"], ["c008000000000000", "c014000000000000"], notRecorded, "bf70db20a88f4696"],
    [["pow"], ["4024000000000000", "4072c40000000000"], notRecorded, "7e453e304ce2b2f5"]
  ]),
  ...rowsOf("cssHypot", [
    [["hypot"], ["40bc38c0529e49c1", "3ff59d1e66454527"], notRecorded, "40bc38c05ae512f5"],
    [["hypot"], ["c0c2be7fbe6c3ff9", "4008b47ef780f200"], notRecorded, "40c2be7fceb4243e"],
    [["hypot"], ["3f7dee0304e084d3", "bfc6201d276b3895"], notRecorded, "3fc6252c276d364b"],
    [["hypot"], ["4096c55322358def", "4004f484475bbcb6"], notRecorded, "4096c5558b4e16d6"],
    [["hypot"], ["4070a00d594e4419", "bffc45ecf31cb555"], notRecorded, "4070a02563b77fa5"],
    [["hypot"], ["3fe7fdf795fb05bf", "40b25381949b4718"], notRecorded, "40b25381988862b8"],
    [["hypot"], ["3f5920f9a0d30469", "40835a6fb83f74f8"], notRecorded, "40835a6fb83fb63a"],
    [["hypot"], ["3fd067719508f3dc", "3ffb1aa46abd5e0f"], notRecorded, "3ffb699e3e09fd5e"],
    [["hypot"], ["bfef9801b58f81bc", "40717d39f8ba704e"], notRecorded, "40717d411b128656"],
    [["hypot"], ["bf8b0ad52e324e63", "40152ee949c84195"], notRecorded, "40152eed9a7b8fc4"],
    [["hypot"], ["402fc70807ac0ab2", "bf7324d8812c18c4"], notRecorded, "402fc7081ebcf209"],
    [["hypot"], ["3fe7743544bc9a86", "bfca88eb8df85ef3"], notRecorded, "3fe85fc068437633"],
    [["hypot"], ["4027d888e78dd3bd", "40acb569a59695d1"], notRecorded, "40acb5738cd77402"],
    [["hypot"], ["c0c23ab58b0b2070", "3fb69711e93766fe"], notRecorded, "40c23ab58b0ea03f"],
    [["hypot"], ["40c15b7a4f4e0254", "4054d0f825bfb264"], notRecorded, "40c15bac3cdd9967"],
    [["hypot"], ["2e9544774bf6466d", "2f3b50dce1c52f98"], notRecorded, "2f3b50dd663c9186"],
    [["hypot"], ["ae72145d609e799b", "2e79436437a25863"], notRecorded, "2e7f10eb234eec61"],
    [["hypot"], ["de80f213055ef848", "de183db0d3b6b76b"], notRecorded, "5e80f2585f837dfc"],
    [["hypot"], ["23fd26447ebbc752", "236c293ce3f2bc2f"], notRecorded, "23fd2647e554ca99"],
    [["hypot"], ["b4c51ce037b0ec4c", "b3d7625856b2e512"], notRecorded, "34c51ce037e4b90a"],
    [["hypot"], ["bb32493b0ae6de8b", "3ae139e1b33c3512"], notRecorded, "3b324b42367ad964"],
    [["hypot"], ["b4b835b7e1c8e7d1", "35803e0f90c88417"], notRecorded, "35803e0f954b4099"],
    [["hypot"], ["338575f1d6129cc5", "b39bc1954a1423de"], notRecorded, "339dc214eb8fc06c"],
    [["hypot"], ["2d67225f72c1dfc0", "2d0c84010fdb59d9"], notRecorded, "2d6723789cd36398"],
    [["hypot"], ["ababa554eb7dbd02", "2aaeb68f7922939b"], notRecorded, "2baba554eb8ecc76"],
    [["hypot"], ["56e2027293925025", "57a2e2a61b1554c6"], notRecorded, "57a2e2a623aba71e"],
    [["hypot"], ["a9518c2f1bd1cb1c", "a943a82fc2a73a6d"], notRecorded, "29541cd449cd4e53"],
    [["hypot"], ["a5642eb4d7cf6400", "2403be200903940d"], notRecorded, "25642eb4d7cf649a"],
    [["hypot"], ["380bf1464492f8ec", "382a881714fb36e5"], notRecorded, "382b6f9296ed3dcd"],
    [["hypot"], ["abcd7961fc8e3878", "ad28c6c755f68e33"], notRecorded, "2d28c6c755f68f4c"],
    [["hypot"], ["3ff0000000000000", "3ff0000000000000"], notRecorded, "3ff6a09e667f3bcd"],
    [["hypot"], ["4008000000000000", "4010000000000000"], notRecorded, "4014000000000000"],
    [["hypot"], ["7e37e43c8800759c", "7e37e43c8800759c"], notRecorded, "7e40e4d50f99b211"],
    [["hypot"], ["3ff0000000000000", "3ddb7cdfd9d7bdbb"], notRecorded, "3ff0000000000000"],
    [["hypot"], ["c014000000000000", "4028000000000000"], notRecorded, "402a000000000000"]
  ]),
  ...rowsOf("cssTan", [
    [["tan"], ["404dc2fef04cb1c0"], notRecorded, "3ffb3020cbd2a82a"],
    [["tan"], ["405ca4a04b094150"], notRecorded, "c0017ef16d3a5a66"],
    [["tan"], ["c0786ccc5cc39112"], notRecorded, "bfe3136432107e6d"],
    [["tan"], ["407fd3ea50d46ae4"], notRecorded, "bfe30ac0b3b3bc86"],
    [["tan"], ["c083b681bfc64093"], notRecorded, "40519c1a44878c51"],
    [["tan"], ["4062ad9fb9f52840"], notRecorded, "bfe2e7c4876b76d2"],
    [["tan"], ["c0823fa5ccdf2540"], notRecorded, "bfeedac30d524d14"],
    [["tan"], ["c0844c05fbfe3d01"], notRecorded, "4006966fb5fad5fe"],
    [["tan"], ["4073eba8233a3278"], notRecorded, "bfec159e643a3f3a"],
    [["tan"], ["4082bed0034f6b72"], notRecorded, "3ffb8c399a740a29"],
    [["tan"], ["c16a59e6fc0a5337"], notRecorded, "c003ada07e77f3d0"],
    [["tan"], ["40964971e8719115"], notRecorded, "bfcf0ee20d23efd6"],
    [["tan"], ["413a5ab079836dc9"], notRecorded, "3ff4d520458e06aa"],
    [["tan"], ["40e165899b5ac4b6"], notRecorded, "bfca81cc80308f98"],
    [["tan"], ["4181228519099dda"], notRecorded, "400767d9b129391d"],
    [["tan"], ["c0b82fe79c298041"], notRecorded, "c0087b9d5ecb81b2"],
    [["tan"], ["c13ced30d5353fcf"], notRecorded, "3fe35ad5e3982ad5"],
    [["tan"], ["4132601df7e5142a"], notRecorded, "3ff5ff1d367f0e7f"],
    [["tan"], ["c12a7e44f127a967"], notRecorded, "3fc57c87d03c63c3"],
    [["tan"], ["c184b440fef60a38"], notRecorded, "c016636621df3eec"],
    [["tan"], ["3ebdcb8add7c0039"], notRecorded, "3e60a405f9c477ba"],
    [["tan"], ["3fc0d083b317529c"], notRecorded, "3f62c8327cd15217"],
    [["tan"], ["3ecc7f7882b30127"], notRecorded, "3e6fd51e7948d571"],
    [["tan"], ["bfb29c2089f5cd26"], notRecorded, "bf54c9957b167571"],
    [["tan"], ["bec1a9c34ab0253e"], notRecorded, "be63badb8b24924c"],
    [["tan"], ["bf052e18729fb6b6"], notRecorded, "bea7a889ef1251d4"],
    [["tan"], ["3f8eb158ecddaf95"], notRecorded, "3f31245ee7bb159b"],
    [["tan"], ["bf425a84fc9d868b"], notRecorded, "bee4804bf0241876"],
    [["tan"], ["bf782f5f28dc9394"], notRecorded, "bf1b03d41feb7451"],
    [["tan"], ["3f149a9a7074aafc"], notRecorded, "3eb703c9d566ca1a"],
    [["tan"], ["3ff0000000000000"], notRecorded, "3f91dfbd9410a422"],
    [["tan"], ["403e000000000000"], notRecorded, "3fe279a74590331c"],
    [["tan"], ["404e000000000000"], notRecorded, "3ffbb67ae8584ca8"],
    [["tan"], ["40567ffffbce4218"], notRecorded, "418b521d1e83fe6f"],
    [["tan"], ["beb0c6f7a0b5ed8d"], notRecorded, "be52bd8646c1beee"],
    [["tan"], ["3ddb7cdfd9d7bdbb"], notRecorded, "3d7eb443a0930a1f"],
    [["tan"], ["41957529fc000000"], notRecorded, "bf91dfbd93a8cc4d"]
  ]),
  ...rowsOf("cssAsin", [
    [["asin"], ["3fefa29a736ec4fa"], notRecorded, "405455c144762ce7"],
    [["asin"], ["bfd76595ea5c99bc"], notRecorded, "c0357167e4880b46"],
    [["asin"], ["bfd42cc554c7462c"], notRecorded, "c0325ff68dd3f774"],
    [["asin"], ["3fe093dec1dff042"], notRecorded, "403f339a900987bf"],
    [["asin"], ["bfe5cd9017f7f5e6"], notRecorded, "c045796ea26c71d8"],
    [["asin"], ["3fe7c39e299ad1c0"], notRecorded, "4047fa59a8f8ea6b"],
    [["asin"], ["3fee60e7f0cfd6bc"], notRecorded, "4051ebad896612fc"],
    [["asin"], ["3fe4500fab497868"], notRecorded, "4043b39aaa35c127"],
    [["asin"], ["bfa857dcd50c0740"], notRecorded, "c005cd285bcff089"],
    [["asin"], ["3fddc041335a34dc"], notRecorded, "403bb37c5ab5e9c8"],
    [["asin"], ["3fc7fb977c5305b8"], notRecorded, "4025992077e4d35a"],
    [["asin"], ["bfe2baa81318e152"], notRecorded, "c041e95cb963e647"],
    [["asin"], ["3fe8c4747ddf8a98"], notRecorded, "40495b3bf657dd85"],
    [["asin"], ["3f7a237e3a5b2700"], notRecorded, "3fd76693a832631c"],
    [["asin"], ["3feb789c400f8b58"], notRecorded, "404d92a18bf88157"],
    [["asin"], ["3feffffe967dde5e"], notRecorded, "40567bbe9d2bfeaa"],
    [["asin"], ["bfefffffff84ba02"], notRecorded, "c0567fd83da6cc02"],
    [["asin"], ["3feffffffecca32f"], notRecorded, "40567fc138114622"],
    [["asin"], ["3feffffffffd03b7"], notRecorded, "40567ff9d0048313"],
    [["asin"], ["bfefffffd067819f"], notRecorded, "c0567e74b7f524e0"],
    [["asin"], ["bfeffffff918107d"], notRecorded, "c0567f696e4f1d0d"],
    [["asin"], ["3feffffffc9f7b5c"], notRecorded, "40567f96b599a027"],
    [["asin"], ["3feffeb6753dd1f1"], notRecorded, "40563efe11c6c195"],
    [["asin"], ["3feffffffd608f88"], notRecorded, "40567fa3357e7438"],
    [["asin"], ["3fefff867c52de41"], notRecorded, "405658867bc777bb"],
    [["asin"], ["3fefffd91c0b2a3d"], notRecorded, "405669ab0b71ae96"],
    [["asin"], ["3fef2b2177a8be52"], notRecorded, "40533a3b3fbd1a95"],
    [["asin"], ["3feffffe98348afc"], notRecorded, "40567bc132eaf5df"],
    [["asin"], ["3feffffffdaf8b43"], notRecorded, "40567fa8d658e7ac"],
    [["asin"], ["bfeffffb50db4df3"], notRecorded, "c056783fec9756fa"],
    [["asin"], ["3fe0000000000000"], notRecorded, "403e000000000001"],
    [["asin"], ["bfe0000000000000"], notRecorded, "c03e000000000001"],
    [["asin"], ["3ff0000000000000"], notRecorded, "4056800000000000"],
    [["asin"], ["bff0000000000000"], notRecorded, "c056800000000000"],
    [["asin"], ["3ddb7cdfd9d7bdbb"], notRecorded, "3e389bbcd20626ed"],
    [["asin"], ["3fe6a09e667f3bcd"], notRecorded, "4046800000000001"]
  ]),
  ...rowsOf("cssAcos", [
    [["acos"], ["bfc21e2d66303de8"], notRecorded, "405888c9bc5c5c13"],
    [["acos"], ["bfec0b840223f802"], notRecorded, "4062e6c6e955a27f"],
    [["acos"], ["bfdd13596c3d0a14"], notRecorded, "405d414c6aed537b"],
    [["acos"], ["3fce4faf7bbb6280"], notRecorded, "405313517ac40701"],
    [["acos"], ["3fe6d3e701431710"], notRecorded, "40463ec7cfb9a1a8"],
    [["acos"], ["3fc6f21d3c1801b0"], notRecorded, "4053eb146fdafcf6"],
    [["acos"], ["bfeb0e0c79513be6"], notRecorded, "40627718da5820f2"],
    [["acos"], ["3fe818aad1e915f8"], notRecorded, "404492f54683494f"],
    [["acos"], ["bfe0eac3427820d2"], notRecorded, "405e7a8c0617f62b"],
    [["acos"], ["bfcc0113e4ff83c0"], notRecorded, "4059a8cdb8dece71"],
    [["acos"], ["3fe4ae690893f7f0"], notRecorded, "4048de66c99ab354"],
    [["acos"], ["bfdd46a05fbeec5c"], notRecorded, "405d4e3155810196"],
    [["acos"], ["bfd863c3e098e2ec"], notRecorded, "405c19acb18dfc1f"],
    [["acos"], ["bfd0e143087200f8"], notRecorded, "405a52ba5e434111"],
    [["acos"], ["bfdd3cf63f7de0e0"], notRecorded, "405d4bc2bb88e537"],
    [["acos"], ["bfeffffffffba4e8"], notRecorded, "40667ffc435c4710"],
    [["acos"], ["3feffffffffc411c"], notRecorded, "3f3bb8e0046c7445"],
    [["acos"], ["bfefffacc9f1a37a"], notRecorded, "40666faac33472bf"],
    [["acos"], ["3fefff430798e419"], notRecorded, "3fe89d0be681eabc"],
    [["acos"], ["bfefff1b3fc933bc"], notRecorded, "406664eb5f2b5ba2"],
    [["acos"], ["3fefffeffa053835"], notRecorded, "3fccab3739b965f7"],
    [["acos"], ["bfeaa9acc6e4a35a"], notRecorded, "40624dc3bce3f60a"],
    [["acos"], ["bfeffffffff841ec"], notRecorded, "40667ffb0494a1be"],
    [["acos"], ["3feffffbd38c0644"], notRecorded, "3fbd435b0923077e"],
    [["acos"], ["3fefffffffbffc14"], notRecorded, "3f5ca6bccbedccfe"],
    [["acos"], ["3feffffd2b5e1925"], notRecorded, "3fb819616789b105"],
    [["acos"], ["3fef6e12dd27ead6"], notRecorded, "4025a950a5efe511"],
    [["acos"], ["3feffffff8ff8b5a"], notRecorded, "3f82f3824c0e7f0d"],
    [["acos"], ["bfed188b8afe5dfd"], notRecorded, "40636cd83551bf15"],
    [["acos"], ["bfeffffffe5e31b8"], notRecorded, "40667fdb66db84d9"],
    [["acos"], ["3fe0000000000000"], notRecorded, "404e000000000001"],
    [["acos"], ["bff0000000000000"], notRecorded, "4066800000000000"],
    [["acos"], ["0000000000000000"], notRecorded, "4056800000000000"],
    [["acos"], ["3feffffde7210be9"], notRecorded, "3fb4be483b0fcd43"],
    [["acos"], ["bfe0000000000000"], notRecorded, "405e000000000001"],
    [["acos"], ["3fe6a09e667f3bcd"], notRecorded, "4046800000000000"]
  ]),
  ...rowsOf("cssAtan", [
    [["atan"], ["c06b631bf59bec99"], notRecorded, "c0566f43794b9a23"],
    [["atan"], ["bf592bc45e42af07"], notRecorded, "bfb688c177379e3c"],
    [["atan"], ["bf61221840ee91f7"], notRecorded, "bfbead42ce634dcd"],
    [["atan"], ["c10c2110b552cc8b"], notRecorded, "c0567ffbed1dd08d"],
    [["atan"], ["4105c412198a7194"], notRecorded, "40567ffabc3ac1bd"],
    [["atan"], ["c000fc2ca2530945"], notRecorded, "c05031e2a3354f73"],
    [["atan"], ["c0bdd99fd912b626"], notRecorded, "c0567f8527b9435d"],
    [["atan"], ["3f817d7784f0ac1b"], notRecorded, "3fdf50adbee3b37e"],
    [["atan"], ["40f58f7df2260afd"], notRecorded, "40567ff55ec802c1"],
    [["atan"], ["3f8298a069fa253c"], notRecorded, "3fe0a5d1448ddd78"],
    [["atan"], ["c02577893a85b401"], notRecorded, "c0552b5925a88ba9"],
    [["atan"], ["40dae4a13fc80c9f"], notRecorded, "40567fdde976751a"],
    [["atan"], ["3fe37f256d7c6bfc"], notRecorded, "403f5a4c8b4d73ae"],
    [["atan"], ["c1210aaaf353a77a"], notRecorded, "c0567ffe51a6c024"],
    [["atan"], ["3f79d177db275e1b"], notRecorded, "3fd71d06778f0491"],
    [["atan"], ["40dfead141c08858"], notRecorded, "40567fe347209ea7"],
    [["atan"], ["3f50e7f69dbd75c1"], notRecorded, "3fae452f9068fbc5"],
    [["atan"], ["4005cd39c8698517"], notRecorded, "40517660ef3c166d"],
    [["atan"], ["407e2de258dcedcb"], notRecorded, "40567867ebf7fe1e"],
    [["atan"], ["40369582ede5f616"], notRecorded, "4055ddbcdac8dc48"],
    [["atan"], ["3f5d52b10f70a605"], notRecorded, "3fba405528eabae8"],
    [["atan"], ["405605409c321e37"], notRecorded, "4056565ef6ef4c21"],
    [["atan"], ["412c58e1d39dd88e"], notRecorded, "40567ffefd48d311"],
    [["atan"], ["400d3285d9a66861"], notRecorded, "4052ab56b4c93dcb"],
    [["atan"], ["4102c3688e596e82"], notRecorded, "40567ff9e48dadb8"],
    [["atan"], ["bfbcbae8e33ef000"], notRecorded, "c0199d05662fa407"],
    [["atan"], ["4110dfcb1cbaeaf8"], notRecorded, "40567ffc9ac29ec2"],
    [["atan"], ["40c401bb5446565f"], notRecorded, "40567fa45b957936"],
    [["atan"], ["bf68889d33d764de"], notRecorded, "bfc5f6ae69bc6a0c"],
    [["atan"], ["c0ee2656b0ae09ac"], notRecorded, "c0567ff0cc096e19"],
    [["atan"], ["3ff0000000000000"], notRecorded, "4046800000000000"],
    [["atan"], ["bff0000000000000"], notRecorded, "c046800000000000"],
    [["atan"], ["4202a05f20000000"], notRecorded, "40567ffffff9d911"],
    [["atan"], ["3ddb7cdfd9d7bdbb"], notRecorded, "3e389bbcd20626ed"],
    [["atan"], ["3ffbb67ae8584caa"], notRecorded, "404dffffffffffff"],
    [["atan"], ["7e37e43c8800759c"], notRecorded, "4056800000000000"]
  ]),
  ...rowsOf("cssAtan2", [
    [["atan2"], ["c0256ceebfa099bc", "c0881a9f0015ffbb"], notRecorded, "c0666689823421fa"],
    [["atan2"], ["3fa1805cf28d263e", "bff2c35a73aecb0a"], notRecorded, "40664a9273211525"],
    [["atan2"], ["bf86a0a387002a1e", "c02c3f16673491d9"], notRecorded, "c0667e90d08c0e5b"],
    [["atan2"], ["3f75e28b188e9019", "bf7c7fc85053e0ec"], notRecorded, "4061cf523bc54c7b"],
    [["atan2"], ["407191dbbb5a5998", "c06118f84157521a"], notRecorded, "405cfc878a0d8f6c"],
    [["atan2"], ["c083d770a0241001", "c069fd7d3f33571d"], notRecorded, "c05b08752c6438f7"],
    [["atan2"], ["3f516a851e41f1ea", "3fa09bc2f7d276a5"], notRecorded, "3ffe07bf01542a65"],
    [["atan2"], ["40207928e96ccf1d", "3fac5b846c6206a7"], notRecorded, "40566757c1a8f216"],
    [["atan2"], ["c059353757b8cdef", "3fc0996a5a8f2f39"], notRecorded, "c0567b48abfa4ac6"],
    [["atan2"], ["bf5d976ac44ee994", "404142c86fc99dc9"], notRecorded, "bf688e76f89aa9b4"],
    [["atan2"], ["4007b4683e8caf60", "3fd8f44d617884e8"], notRecorded, "4054a03a44038de2"],
    [["atan2"], ["3fc63df62c29c545", "c04b91b4c4d78fe9"], notRecorded, "40667a38d0f39e0b"],
    [["atan2"], ["bfc540647dd5fa99", "40726522c6c15c3b"], notRecorded, "bfa08c58f6724b59"],
    [["atan2"], ["40012baed87dff70", "4011811b6d10c26a"], notRecorded, "403a2061c4127b2b"],
    [["atan2"], ["405c2758b3dcd6e2", "405a3d658032b451"], notRecorded, "404781f08af4a2c8"],
    [["atan2"], ["3f80901598a0edcc", "c0556cc7ce03c95e"], notRecorded, "40667fd3b4eb5ccf"],
    [["atan2"], ["bfa72d0b90ff5749", "3f68a39424ad9898"], notRecorded, "c0558cb4f9ba071b"],
    [["atan2"], ["40632cc575524fb1", "3f7d1e77ee8fb09e"], notRecorded, "40567fd47ec9bebd"],
    [["atan2"], ["3fb8803d40d2cc9c", "c0555f25136e715e"], notRecorded, "40667df284eaf5d4"],
    [["atan2"], ["3fa3640d4e1b6ee7", "bf5126da45ad7649"], notRecorded, "4056e55578048b6b"],
    [["atan2"], ["4035549673dd8db4", "bf76652b8f735a6b"], notRecorded, "405680f09f9e6600"],
    [["atan2"], ["c040b41fffd013c3", "4052404897b49a01"], notRecorded, "c03896ceb15724c2"],
    [["atan2"], ["401f8a1a42a9a001", "bf549fe1476fe2fe"], notRecorded, "40568095de845840"],
    [["atan2"], ["c025d95034d21b7a", "c019e8ad634e35b7"], notRecorded, "c05e2a81ef861d29"],
    [["atan2"], ["400d865dc67bc70e", "bf93c72ff9b6d427"], notRecorded, "40569330c01d22d0"],
    [["atan2"], ["3fe53550d5433bf8", "4021f99f70863ea3"], notRecorded, "4010deaed8bc35e9"],
    [["atan2"], ["3fcbea099649a666", "bfc9a80cb339da8d"], notRecorded, "406092c5f7145b33"],
    [["atan2"], ["3f6e205d3f0ba25d", "40175a9c2fa9694a"], notRecorded, "3fa27a500c408691"],
    [["atan2"], ["bf8a892ba1501ebc", "c020bfcda8ac4d07"], notRecorded, "c0667d29cf817a3c"],
    [["atan2"], ["4020bf8419f446b6", "c038073871900da6"], notRecorded, "4064192786e58937"],
    [["atan2"], ["3ff0000000000000", "3ff0000000000000"], notRecorded, "4046800000000000"],
    [["atan2"], ["3ff0000000000000", "bff0000000000000"], notRecorded, "4060e00000000000"],
    [["atan2"], ["bff0000000000000", "bff0000000000000"], notRecorded, "c060e00000000000"],
    [["atan2"], ["0000000000000000", "bff0000000000000"], notRecorded, "4066800000000000"],
    [["atan2"], ["3ff0000000000000", "01a56e1fc2f8f359"], notRecorded, "4056800000000000"],
    [["atan2"], ["4008000000000000", "4010000000000000"], notRecorded, "40426f58ce59e23c"]
  ]),
  ...rowsOf("cssSin", [
    [["cos"], ["c07b95a625d2fdcf"], notRecorded, "bfefa2e2d3c123ee"],
    [["sin"], ["406132e8dae0a5dc"], notRecorded, "3fe594d7e17176e6"],
    [["cos"], ["407a85eb9d417d70"], notRecorded, "3fecd9f58868d28a"],
    [["sin"], ["c063fce35adb71e8"], notRecorded, "bfd5fdc7f3fc56e6"],
    [["cos"], ["4072fbc386d603e8"], notRecorded, "bfea9c92546212ca"],
    [["sin"], ["c073f2c90a15a299"], notRecorded, "3fe4eba05142aeb8"],
    [["sin"], ["40d37f986d0f7500"], notRecorded, "3fce23554142e50e"],
    [["sin"], ["c11f3f2408f177c1"], notRecorded, "bfdb0e70e24961b5"],
    [["sin"], ["4093ab0fb424df0d"], notRecorded, "3f96107e3306ccd7"],
    [["sin"], ["4184105892a4e966"], notRecorded, "3fe1bda775b640a4"],
    [["cos"], ["41436c5b69abe308"], notRecorded, "bfeea14dea48fd10"],
    [["cos"], ["c170b54527bea712"], notRecorded, "3fec205ba179fc0c"],
    [["sin"], ["3feb0697482e715e"], notRecorded, "3f8e2fdc43c9c02e"],
    [["sin"], ["3fc21cf2144725b8"], notRecorded, "3f643b8340d3fb01"],
    [["sin"], ["bf7d8ae72010b657"], notRecorded, "bf207febf8aa3eb0"],
    [["sin"], ["3f871ecbf8064249"], notRecorded, "3f29d35c00d55a88"],
    [["sin"], ["bf3bb19d83c8409f"], notRecorded, "bedeef2d216678f0"],
    [["sin"], ["bfaa99846b11daa6"], notRecorded, "bf4db64d80878481"],
    [["sin"], ["c2098b04d2352a0a"], notRecorded, "3fe5adc1f752db82"],
    [["sin"], ["423524299443a87f"], notRecorded, "bfef185819388c1c"],
    [["sin"], ["4255bc6918cb973c"], notRecorded, "3fbc5f36079651d0"],
    [["sin"], ["c257d6cacb1d2dc8"], notRecorded, "bfd0df112820ce92"],
    [["sin"], ["c25ea2050bfec3f2"], notRecorded, "bfe8e3ec3cf86aa7"],
    [["sin"], ["42570720c50bfead"], notRecorded, "3fecc19f9da723da"],
    [["sin"], ["403e000000000000"], notRecorded, "3fdfffffffffffff"],
    [["cos"], ["404e000000000000"], notRecorded, "3febb67ae8584cab"],
    [["sin"], ["3ddb7cdfd9d7bdbb"], notRecorded, "3d7eb443a0930a1f"],
    [["sin"], ["4197d78400000000"], notRecorded, "bfef838b8c811c18"],
    [["sin"], ["419d6f3456000000"], notRecorded, "bfc52047aaba33db"],
    [["sin"], ["c1cdcd6500000000"], notRecorded, "3fef838b8c811c18"]
  ]),
  ...rowsOf("cssCos", [
    [["cos"], ["c074afbd011f096c"], notRecorded, "3febfbc025ef55b4"],
    [["sin"], ["405ba3a6d8e1bad0"], notRecorded, "bfd67913e97e95b2"],
    [["cos"], ["4078450e5fc05500"], notRecorded, "3fec2bc8f785afde"],
    [["cos"], ["407797cb13bdacd0"], notRecorded, "3fee8567921718a6"],
    [["cos"], ["4066618f2d1c2550"], notRecorded, "bfeffedef6591941"],
    [["cos"], ["c080cbd84f29d8ae"], notRecorded, "bfeff814ea0dd501"],
    [["cos"], ["c0cb64e611d9ebab"], notRecorded, "3fef059b15c7933e"],
    [["sin"], ["4153d0d12aba7b9f"], notRecorded, "bfe233bb79525a48"],
    [["cos"], ["418fd0bcb7267763"], notRecorded, "3fefc4c65f955a04"],
    [["cos"], ["c11406bda0743d60"], notRecorded, "bfec18e50454ba94"],
    [["cos"], ["41887ccb63bf4912"], notRecorded, "3fea0a9c17c02f1e"],
    [["cos"], ["40ffdc01be1e6bd9"], notRecorded, "bfefed1dc04e5e38"],
    [["cos"], ["3fbf54204ab657ef"], notRecorded, "3feffffb37646de4"],
    [["cos"], ["beea0a09c2af7537"], notRecorded, "3fefffffffffff2d"],
    [["cos"], ["bee17f57a9fd379d"], notRecorded, "3fefffffffffffa1"],
    [["cos"], ["bf447009abfb0482"], notRecorded, "3feffffffff7db55"],
    [["cos"], ["bf0a60a47a49b325"], notRecorded, "3feffffffffff26f"],
    [["cos"], ["bf29334794651d8d"], notRecorded, "3fefffffffff39e8"],
    [["cos"], ["c25825f73516c206"], notRecorded, "3fea33e654a05fac"],
    [["cos"], ["42674dd015ae7044"], notRecorded, "3fe37bea46edf5e4"],
    [["cos"], ["c2554471df5a15cd"], notRecorded, "3fe8a2a185344aa2"],
    [["cos"], ["c25a929bc5bcc926"], notRecorded, "bfeb635dced27549"],
    [["cos"], ["426a1af4aad2436e"], notRecorded, "3fef80deb963e988"],
    [["cos"], ["426a98b759ef86fe"], notRecorded, "3fefee2a206ccdfb"],
    [["cos"], ["403e000000000000"], notRecorded, "3febb67ae8584cab"],
    [["sin"], ["404e000000000000"], notRecorded, "3fdfffffffffffff"],
    [["cos"], ["3ddb7cdfd9d7bdbb"], notRecorded, "3ff0000000000000"],
    [["cos"], ["4197d78400000000"], notRecorded, "3fc63a1a7e0b737c"],
    [["cos"], ["419d6f3456000000"], notRecorded, "bfef8fa6d263c772"],
    [["cos"], ["c1cdcd6500000000"], notRecorded, "3fc63a1a7e0b737c"]
  ]),
  ...rowsOf("matrixRotateA", [
    [["sin"], ["c0703c6d87da626b"], notRecorded, "bfc6b7cdddedfcb6"],
    [["sin"], ["4052eba824e23698"], notRecorded, "3fcfa78ff6391094"],
    [["cos"], ["4073d1ef502c3018"], notRecorded, "3fe77307182654e6"],
    [["sin"], ["405023ac4fbc6f58"], notRecorded, "3fdb7ead6e825212"],
    [["sin"], ["c10132665c2845f3"], notRecorded, "bfdcd9e6ac6babf5"],
    [["cos"], ["c0d3a701a8d40f7b"], notRecorded, "3fe9e5a54965ce8c"],
    [["sin"], ["409a22a4abdd9940"], notRecorded, "bfe368b67e4a532c"],
    [["sin"], ["c0cd6ab8146fd27c"], notRecorded, "3fe0b0c3341ca318"],
    [["cos"], ["bf15798f24d39822"], notRecorded, "3fefffffffffdc09"],
    [["cos"], ["bf0f3ac363f154ef"], notRecorded, "3fefffffffffecfd"],
    [["cos"], ["3f6b93ab619ff65f"], notRecorded, "3fefffffff12c8c6"],
    [["cos"], ["3f7c79c37f743180"], notRecorded, "3feffffffc0c46e5"],
    [["cos"], ["c25f4a86522a996d"], notRecorded, "bfeefebae3d98072"],
    [["cos"], ["426143464c886c05"], notRecorded, "bfefa35ebde17028"],
    [["cos"], ["c26b96daefd6a835"], notRecorded, "3fe43fd69e26f27e"],
    [["cos"], ["424a3e09c5005815"], notRecorded, "3fd481b6021c204e"],
    [["cos"], ["403e000000000000"], notRecorded, "3febb67ae8584cab"],
    [["cos"], ["3ff0000000000000"], notRecorded, "3feffec097f5af8a"],
    [["sin"], ["c0536ccccccccccd"], notRecorded, "3fcb4494670d7988"],
    [["cos"], ["4197d78400000000"], notRecorded, "3fc63a1a7e0b737c"]
  ]),
  ...rowsOf("matrixRotateB", [
    [["cos"], ["407e4b8b6080ca74"], notRecorded, "3fea4d40549bdfcb"],
    [["cos"], ["407380694f9f7ef4"], notRecorded, "bfe7c561cd707310"],
    [["cos"], ["c060b8f87fa37334"], notRecorded, "bfe71a9b06e3dd94"],
    [["sin"], ["4078dec20c5e68f8"], notRecorded, "3fe3aabf94600bf5"],
    [["sin"], ["c0b0c9ce78be0a85"], notRecorded, "3fd82cd088375944"],
    [["cos"], ["c11c0d574b85ecc5"], notRecorded, "3fed317ac12fe120"],
    [["cos"], ["414040a19b24f4c3"], notRecorded, "3feac5d419f2f664"],
    [["sin"], ["40c854a2b145a54e"], notRecorded, "bfe360f645f8018c"],
    [["sin"], ["3fca53c4e91e00ad"], notRecorded, "3f6d6860d607ddbc"],
    [["sin"], ["bf7d0d1a66dde755"], notRecorded, "bf2039a975f7d63d"],
    [["sin"], ["bec2c50a9d22caf5"], notRecorded, "be64f7486736949a"],
    [["sin"], ["bfdfb72cf94de414"], notRecorded, "bf81b68bee497ab5"],
    [["sin"], ["c2689a9faca50357"], notRecorded, "3fe9408f853adb36"],
    [["sin"], ["c23af6d33cb2a62f"], notRecorded, "3fcd8e90d96552c0"],
    [["sin"], ["c24e831024fed706"], notRecorded, "3fed2907e40ad122"],
    [["sin"], ["c26b97b0c7a776f7"], notRecorded, "bfea9df7b1ec2e84"],
    [["sin"], ["403e000000000000"], notRecorded, "3fdfffffffffffff"],
    [["sin"], ["3ff0000000000000"], notRecorded, "3f91df0b2b89dd1e"],
    [["cos"], ["c0536ccccccccccd"], notRecorded, "bfef43f5149cd4eb"],
    [["sin"], ["4197d78400000000"], notRecorded, "bfef838b8c811c18"]
  ]),
  ...rowsOf("matrixSkewXC", [
    [["tan"], ["c0594c04d0cd3300"], notRecorded, "4014395dcf2beed9"],
    [["tan"], ["c0448c49b158ec90"], notRecorded, "bfebe95469a2e868"],
    [["tan"], ["407b945cbb89589c"], notRecorded, "401a0e9083f23967"],
    [["tan"], ["40731355a835ac18"], notRecorded, "bff6aca3fe4d4ae6"],
    [["tan"], ["408127bc188d1218"], notRecorded, "3fc4328149f60c71"],
    [["tan"], ["4074f717d7c44170"], notRecorded, "bfdd3e3397ea0995"],
    [["tan"], ["40285d43543d8d40"], notRecorded, "3fcba20287351826"],
    [["tan"], ["c08410b8d1c80c2d"], notRecorded, "4012ac812e5d47bd"],
    [["tan"], ["bef891159a8c7e43"], notRecorded, "be9b70f98549a5cf"],
    [["tan"], ["bfa2940ba85b096b"], notRecorded, "bf44c08df81507d8"],
    [["tan"], ["3fa0986b06ec8285"], notRecorded, "3f4289876f6a2ef7"],
    [["tan"], ["3fb597e5c8b18bef"], notRecorded, "3f581eb9afd020bc"],
    [["tan"], ["bf9a2e41c5ec90f5"], notRecorded, "bf3d3e7e4b8de853"],
    [["tan"], ["3f61f8352675016f"], notRecorded, "3f04127b3204d9eb"],
    [["tan"], ["bf9f6a16b28a2819"], notRecorded, "bf418b8cd092aa16"],
    [["tan"], ["3f600ca1c7c429d7"], notRecorded, "3f01ed62cd453b15"],
    [["tan"], ["422ea3432f6f7c7e"], notRecorded, "c0040f2341f20952"],
    [["tan"], ["c2559bdae348ea5f"], notRecorded, "c00f4c7271f91fa0"],
    [["tan"], ["42822af7997c12a2"], notRecorded, "c065c374145d87f1"],
    [["tan"], ["42899e3e6e2e433b"], notRecorded, "bffb4460960f2082"],
    [["tan"], ["41a6adfe49b4ba99"], notRecorded, "bfe356e7236f31be"],
    [["tan"], ["c1ea7c3c92468eef"], notRecorded, "407178fb04a80cd4"],
    [["tan"], ["42e340fb8db6d42e"], notRecorded, "3ff590820f562252"],
    [["tan"], ["42b28ee5bfed892f"], notRecorded, "40050a785ee5d718"],
    [["tan"], ["3ff0000000000000"], notRecorded, "3f91dfbd9410a422"],
    [["tan"], ["403e000000000000"], notRecorded, "3fe279a74590331c"],
    [["tan"], ["4056400000000000"], notRecorded, "404ca51d76749a49"],
    [["tan"], ["c04e000000000000"], notRecorded, "bffbb67ae8584ca8"],
    [["tan"], ["430c6bf526340000"], notRecorded, "c016cc4eb290893e"]
  ]),
  ...rowsOf("matrixRotateFromVectorA", [
    [["sin", "atan2"], ["3fb19542a5e312ef", "402b237ed32e1186"], notRecorded, "3f74bb80c13841dc"],
    [["sin", "atan2"], ["3f8b9fe8a9a97a7e", "c07dcfe9458e0000"], notRecorded, "3efda6e67a598d68"],
    [["sin", "atan2"], ["4041c093c93701e2", "c07316c2d677e30e"], notRecorded, "3fbd8f6a604ed820"],
    [["cos", "atan2"], ["c08b05f813599815", "3fada682292fa8ea"], notRecorded, "bfeffffffecbce48"],
    [["cos", "atan2"], ["bf9ab2068b8586c6", "3f6e4a510fa1d13d"], notRecorded, "bfefaed341d21d32"],
    [["cos", "atan2"], ["400a82c017ba7d07", "3fdad42310fd0930"], notRecorded, "3fefbf3b6b43a310"],
    [["cos", "atan2"], ["bf6a571c965edf35", "bf67260ed8c48ff0"], notRecorded, "bfe809690170f157"],
    [["sin", "atan2"], ["3f5c465841632064", "3fd26886343abdc1"], notRecorded, "3f7893432b8b41ca"],
    [["cos", "atan2"], ["c05867a7027a35b3", "3fae38a789709ad5"], notRecorded, "bfefffff9ddbc8eb"],
    [["sin", "atan2"], ["c0117d933c1bd372", "405db04c2632259e"], notRecorded, "bfa2d6e5c4701e20"],
    [["sin", "atan2"], ["3f9e863ee8f065e3", "bfb48ad5d2992b13"], notRecorded, "3fd64967f762ddac"],
    [["cos", "atan2"], ["c08306e4cb3ab704", "c05bc4f1b08fcddc"], notRecorded, "bfef7afcac213ccc"],
    [["sin", "atan2"], ["3ff0000000000000", "4000000000000000"], notRecorded, "3fdc9f25c5bfedd9"],
    [["sin", "atan2"], ["4008000000000000", "c010000000000000"], notRecorded, "3fe3333333333333"],
    [["sin", "atan2"], ["bfd3333333333333", "3fe6666666666666"], notRecorded, "bfd935f94a2a4a4e"],
    [["cos", "atan2"], ["4029000000000000", "3f847ae147ae147b"], notRecorded, "3fefffff54338e56"],
    [["sin", "atan2"], ["c014000000000000", "c016000000000000"], notRecorded, "bfe586891863f080"],
    [["sin", "atan2"], ["3f50624dd2f1a9fc", "408f400000000000"], notRecorded, "3eb0c6f7a0b5a196"]
  ]),
  ...rowsOf("matrixRotateFromVectorB", [
    [["sin", "atan2"], ["408f167228d9a1d6", "c084c99b9d3756a0"], notRecorded, "bfe1c9907bada436"],
    [["sin", "atan2"], ["c000998272a349fe", "3ff4f6911274b22f"], notRecorded, "3fe115c049c1953c"],
    [["sin", "atan2"], ["c030fb53325c9d30", "bf739fc057be4c89"], notRecorded, "bf327d522d31e61f"],
    [["cos", "atan2"], ["3f6953635902666f", "402849be8aabf67b"], notRecorded, "3fefffffee9a886d"],
    [["sin", "atan2"], ["3fc0f7d0014aa6ec", "bf50a2ad6904ab0f"], notRecorded, "bf7f5f353f0335d6"],
    [["cos", "atan2"], ["3fbc94dfc9e6e6e8", "c045d7f845148798"], notRecorded, "bfeffff926d94c7b"],
    [["cos", "atan2"], ["c0534ac6fa973d6e", "c06722908510c0c8"], notRecorded, "bfed8918b6216772"],
    [["sin", "atan2"], ["c082387d35823e6d", "bfc6b2e68881b417"], notRecorded, "bf33eeb0f1e9664c"],
    [["sin", "atan2"], ["c0707672c4a7dc25", "bfc279b4358751e2"], notRecorded, "bf41f4c605dc7c19"],
    [["cos", "atan2"], ["40317e7fa9bea274", "4055c6647a551584"], notRecorded, "3fef5f9961b117cc"],
    [["sin", "atan2"], ["c050e4f9d678ceeb", "bf71c3b5797b3f42"], notRecorded, "bf10d2f0dc5211b1"],
    [["cos", "atan2"], ["3f8ef143cbd463c1", "c010276ccc2e2c7c"], notRecorded, "bfeffff152f96a4f"],
    [["cos", "atan2"], ["3ff0000000000000", "4000000000000000"], notRecorded, "3fec9f25c5bfedd9"],
    [["cos", "atan2"], ["4008000000000000", "c010000000000000"], notRecorded, "bfe999999999999a"],
    [["cos", "atan2"], ["bfd3333333333333", "3fe6666666666666"], notRecorded, "3fed69a2d686ac01"],
    [["sin", "atan2"], ["4029000000000000", "3f847ae147ae147b"], notRecorded, "3f4a36e25e5f7b90"],
    [["cos", "atan2"], ["c014000000000000", "c016000000000000"], notRecorded, "bfe7ad96ce07888a"],
    [["cos", "atan2"], ["3f50624dd2f1a9fc", "408f400000000000"], notRecorded, "3fefffffffffee68"]
  ]),
  ...rowsOf("canvasRotateA", [
    [["cos"], ["c01f843de9e17fa8"], notRecorded, "bf99c30e65a3a0ed"],
    [["cos"], ["c0115fdbd7db72dd"], notRecorded, "bfd712050f7e4440"],
    [["cos"], ["4017a0b4d0a6cce0"], notRecorded, "3fedc2f9a96004fd"],
    [["cos"], ["c01005fe05912a88"], notRecorded, "bfe4c646ff53fcac"],
    [["cos"], ["4022112f37b32dc8"], notRecorded, "bfed95110ae43143"],
    [["cos"], ["c00acaf46642d56c"], notRecorded, "bfef504347cb6914"],
    [["cos"], ["401a24c2b9bef7b0"], notRecorded, "3feefbcd1fd0770c"],
    [["cos"], ["c005dd79bffd8d8e"], notRecorded, "bfed5e1af07596c4"],
    [["cos"], ["4010d8a8e029a31c"], notRecorded, "bfdeba833d8efdee"],
    [["cos"], ["40204e6db2b50560"], notRecorded, "bfd2dd43c98e19a2"],
    [["cos"], ["c10ce9b84a6d6ba2"], notRecorded, "bfe2d636f43560a4"],
    [["cos"], ["4171229662045120"], notRecorded, "bfeb4026bd267310"],
    [["cos"], ["4230b60f9504e23d"], notRecorded, "bfeb5e2cc0f63546"],
    [["cos"], ["405e43ea47d5ebe0"], notRecorded, "bfbc1120c73bd763"],
    [["cos"], ["c1834bc2288a5799"], notRecorded, "bfdd38e3a80a14de"],
    [["cos"], ["c20f72ae224ca03d"], notRecorded, "bfeffc73063395a9"],
    [["cos"], ["40f613343c0c36fd"], notRecorded, "bfddcc32c07b0206"],
    [["cos"], ["c0c9461270f9ee07"], notRecorded, "bfefe84f9b6653ec"],
    [["cos"], ["43c8038325a5fa32"], notRecorded, "3fa6d7fa8a656340"],
    [["cos"], ["c087594c2d33c5a5"], notRecorded, "3feb7f8e8c690bd5"],
    [["cos"], ["400921fb54442d18"], notRecorded, "bff0000000000000"],
    [["cos"], ["3ff921fb54442d18"], notRecorded, "3c91a62633145c07"],
    [["cos"], ["3ff0000000000000"], notRecorded, "3fe14a280fb5068c"],
    [["cos"], ["4480f0cf064dd592"], notRecorded, "3fe0be2cef01c8f4"],
    [["cos"], ["43e0000000000000"], notRecorded, "3f882aa375b3c33e"],
    [["cos"], ["fe37e43c8800759c"], notRecorded, "bfe2699022adc4c1"]
  ]),
  ...rowsOf("canvasRotateB", [
    [["sin"], ["40066bbcb390a934"], notRecorded, "3fd54832803e917c"],
    [["sin"], ["c016204579c72f82"], notRecorded, "3fe5d9fd12df2d2e"],
    [["sin"], ["c00d8f2fe9b6be2e"], notRecorded, "3fe0d10985b56ece"],
    [["sin"], ["c00ff4d991f7b53c"], notRecorded, "3fe81a7b4306f8d6"],
    [["sin"], ["3fd71388a2f7d6e0"], notRecorded, "3fd6945baba1105e"],
    [["sin"], ["c010bb611930838a"], notRecorded, "3feb9e97e1be47d0"],
    [["sin"], ["400a5680fe071d78"], notRecorded, "bfc335b440bb3ed6"],
    [["sin"], ["c0151bed339bf405"], notRecorded, "3feb0761f78d3d03"],
    [["sin"], ["3fd3fe87a38d31e0"], notRecorded, "3fd3abac73fd3816"],
    [["sin"], ["c0193040a0f46132"], notRecorded, "bf8c8a5cd4736d12"],
    [["sin"], ["4342a02ca0eae5c5"], notRecorded, "bfe12fc6f985b702"],
    [["sin"], ["c0e1638a2e1332db"], notRecorded, "3fe66b12e0d051a4"],
    [["sin"], ["43a9b8d2100a640a"], notRecorded, "3fd60f0b8cae740c"],
    [["sin"], ["c41621057265f8e1"], notRecorded, "3fda00e93a963a6a"],
    [["sin"], ["c2446ec251a6bcb5"], notRecorded, "bfe364a93f310cc0"],
    [["sin"], ["c430a3d4923e3294"], notRecorded, "bfdfae1ea1f1a7e2"],
    [["sin"], ["c3dd5f0c04a3877f"], notRecorded, "bfe9fa709c122e50"],
    [["sin"], ["c3e979ce20c8adad"], notRecorded, "3fd9fb2e7f919000"],
    [["sin"], ["4080749cd4b4a11b"], notRecorded, "bfedf36ba0cbf9a6"],
    [["sin"], ["444081858801bccd"], notRecorded, "3fecfc75c12d385c"],
    [["sin"], ["400921fb54442d18"], notRecorded, "3ca1a62633145c07"],
    [["sin"], ["3ff921fb54442d18"], notRecorded, "3ff0000000000000"],
    [["sin"], ["3ff0000000000000"], notRecorded, "3feaed548f090cee"],
    [["sin"], ["4480f0cf064dd592"], notRecorded, "bfeb453ab76bf397"],
    [["sin"], ["43e0000000000000"], notRecorded, "3fefff6dfd42dc54"],
    [["sin"], ["fe37e43c8800759c"], notRecorded, "3fea2c16b010e385"]
  ]),
  ...rowsOf("rotatedRectX", [
    [["cos"], ["405562be49355741"], notRecorded, "c04fe739c0000000"],
    [["cos"], ["40547fa87b91bc2f"], notRecorded, "c04fb02b80000000"],
    [["cos"], ["4047ef77cbc0f88e"], notRecorded, "c047bb7880000000"],
    [["cos"], ["404a72536c27b5ee"], notRecorded, "c049853800000000"],
    [["sin"], ["4022c498917bd5ed"], notRecorded, "c024ded300000000"],
    [["cos"], ["405586744ad25af6"], notRecorded, "c04fed09c0000000"],
    [["cos"], ["4055821edc6be18e"], notRecorded, "c04fec5fc0000000"],
    [["cos"], ["4054cc781caf0c56"], notRecorded, "c04fc64940000000"],
    [["cos"], ["404e31b269fa4755"], notRecorded, "c04bd212c0000000"],
    [["cos"], ["40555e9760b60aa0"], notRecorded, "c04fe67fe0000000"],
    [["cos"], ["404e17b813d39dda"], notRecorded, "c04bc3b0c0000000"],
    [["sin"], ["40455fc4fe36f144"], notRecorded, "c045b88c00000000"]
  ]),
  ...rowsOf("rotatedRectY", [
    [["cos"], ["4061a3bfbee5799b"], notRecorded, "c048e8e880000000"],
    [["cos"], ["4066017ccd9d4b90"], notRecorded, "c04fec8180000000"],
    [["cos"], ["4066182fd26a9a04"], notRecorded, "c04ff2df40000000"],
    [["cos"], ["40661f0c71ee1b99"], notRecorded, "c04ff48cc0000000"],
    [["cos"], ["40663cef5aae64a0"], notRecorded, "c04ffa8540000000"],
    [["cos"], ["4064f29f45aff7b9"], notRecorded, "c04f405840000000"],
    [["sin"], ["405a173c272298f4"], notRecorded, "c02fc09920000000"],
    [["cos"], ["40650b57cf3b0d68"], notRecorded, "c04f575e80000000"],
    [["cos"], ["4065b5a80525cec1"], notRecorded, "c04fce29c0000000"],
    [["cos"], ["406627b934818b41"], notRecorded, "c04ff681c0000000"],
    [["cos"], ["406434724f30d4bf"], notRecorded, "c04e5ef2e0000000"],
    [["sin"], ["405aeeeb82f92d61"], notRecorded, "c0337e4ce0000000"]
  ]),
  ...rowsOf("mathPow", [
    [["pow"], ["3f675121f62b97ca", "c0134a89269205ac"], notRecorded, "427b910ed4bb56b5"],
    [["pow"], ["401620e429a52e17", "4003fb3acedca240"], notRecorded, "4051ec956b45262b"],
    [["pow"], ["3fda6606b57ab22d", "c02c2977e86d6cba"], notRecorded, "410fc7cfad42fcfb"],
    [["pow"], ["3f864607ad494f84", "401ab057e8e4dc38"], notRecorded, "3d364c8a37d0a9e6"],
    [["pow"], ["4063f95d60ad4f63", "c02ceb77c0e36918"], notRecorded, "3951c95eb8349582"],
    [["pow"], ["3fd6ad061434145f", "c02d71e45a335dda"], notRecorded, "41506dfe3de2c253"],
    [["pow"], ["3fa98e30a35ce360", "c01e7664d9e09796"], notRecorded, "41fe8de6906397ce"],
    [["pow"], ["3f66be57a9f6ccb5", "c02d9f773ad536a8"], notRecorded, "47cba08a9b50228c"],
    [["pow"], ["40575f2de36c0db8", "c0257317ce8f5ba1"], notRecorded, "3b8ba0b5e3eb8264"],
    [["pow"], ["40760a6e3416e92a", "c013d9ad99bc46b4"], notRecorded, "3d501193f0dc3854"],
    [["pow"], ["4039d991241089d5", "3fe1d4b35d7e7b80"], notRecorded, "40187f13c8ffff04"],
    [["pow"], ["3ff0ea9d1b73ace9", "402f1b549461d154"], notRecorded, "400306547c7917e8"],
    [["pow"], ["3fde9cfa79dc74e5", "c017094add903d3a"], notRecorded, "4051797ccf6fccf2"],
    [["pow"], ["4064653a49cdad7f", "4015fc1cbfb19850"], notRecorded, "427515657b09d62c"],
    [["pow"], ["3ff774971b325123", "bff0c4909e9795e0"], notRecorded, "3fe56e7c9d6be0ba"],
    [["pow"], ["3fefffff9233670f", "c17d2b8f5b30bafe"], notRecorded, "40804751bcb051f1"],
    [["pow"], ["3feffffded4d56a1", "c0e763cf805d81ab"], notRecorded, "3ff0c69e33f3d9ad"],
    [["pow"], ["3fefffff68bc306f", "40be7dec79fdd350"], notRecorded, "3fefee00b72b079e"],
    [["pow"], ["3ff000297e91a169", "41214aba56e86cc7"], notRecorded, "41f45da2154b74dd"],
    [["pow"], ["3feffffffc28b276", "c0eb5892785cb327"], notRecorded, "3ff001a43b186773"],
    [["pow"], ["3feffff08bea8960", "40ff45847510f054"], notRecorded, "3fd8e7674972641e"],
    [["pow"], ["3ff0000073ae50ad", "40d875375f5b004f"], notRecorded, "3ff02c728787da3b"],
    [["pow"], ["3feffff6b3f65bfb", "4191514e38566e79"], notRecorded, "22e5c844db835160"],
    [["pow"], ["3ff0000006f56b8c", "c0a098e682b79992"], notRecorded, "3fefff8c821bdd18"],
    [["pow"], ["3ff0002ef41e0edc", "c1490d3dcd394654"], notRecorded, "32ad73413800f0f0"],
    [["pow"], ["3feffffedd8e79f8", "c0f4d786fabf8488"], notRecorded, "3ff0c19adb9ecd3e"],
    [["pow"], ["3ff000000bf07940", "412ca0a16b382769"], notRecorded, "3ff0ae830bb370aa"],
    [["pow"], ["3ff0000000993fb7", "416956d71726a119"], notRecorded, "3ff07b2a6b5ab117"],
    [["pow"], ["3ff000161b1813af", "4159275e43cc4455"], notRecorded, "4c77682f07076c4c"],
    [["pow"], ["3ff00000cbdfa352", "40ff29120c7e99e0"], notRecorded, "3ff1a0ee34368d3c"],
    [["pow"], ["0000000000000000", "bff0000000000000"], notRecorded, "7ff0000000000000"],
    [["pow"], ["8000000000000000", "c008000000000000"], notRecorded, "fff0000000000000"],
    [["pow"], ["c000000000000000", "4008000000000000"], notRecorded, "c020000000000000"],
    [["pow"], ["4000000000000000", "c090c80000000000"], notRecorded, "0000000000000001"],
    [["pow"], ["4024000000000000", "4073440000000000"], notRecorded, "7fefa788589d81d3"],
    [["pow"], ["7e37e43c8800759c", "3ff028f5c28f5c29"], notRecorded, "7ed754e31cd07303"],
    [["pow"], ["4005bf0a8b145769", "400921fb54442d18"], notRecorded, "403724046eb09338"],
    [["pow"], ["4024000000000000", "c014000000000000"], notRecorded, "3ee4f8b588e368f1"],
    [["pow"], ["4000000000000000", "408ffc0000000000"], notRecorded, "7fe6a09e667f3bcd"]
  ]),
  ...rowsOf("exponentiation", [
    [["pow"], ["406546ee92b0552f", "401a1987c24247a8"], notRecorded, "42f480c0dd073f07"],
    [["pow"], ["3f63256e29d938d3", "3fd3deea3e638b40"], notRecorded, "3fc3825c9c3e52e7"],
    [["pow"], ["4006e34205cb2e1d", "c01b10a49868d9ec"], notRecorded, "3f4ab41f2794773a"],
    [["pow"], ["3f854110bfd3671f", "4021278a2cb5f90c"], notRecorded, "3c663651c90932f0"],
    [["pow"], ["3f6ac1e73d6660a1", "c02153b80a718584"], notRecorded, "446755d2c98a7379"],
    [["pow"], ["4025cb1dd2715cc2", "402f59911aba12d0"], notRecorded, "43502522245b7680"],
    [["pow"], ["3fcf2dea84d03c0c", "c025ea58e29dbcd6"], notRecorded, "41540ee6480ba93b"],
    [["pow"], ["3fbcaf1a085f2bf6", "4031a9e22027740a"], notRecorded, "3c72a7627d536b46"],
    [["pow"], ["3ffce8b17c21cb02", "c02791e75ad5f5ec"], notRecorded, "3f4ebe2e6d475e1c"],
    [["pow"], ["3f50e3072196e32d", "c01b1044fac70380"], notRecorded, "4421896e0c6324ee"],
    [["pow"], ["3feffebbded8b27c", "c0e63494743a058c"], notRecorded, "4091a4d9a61a2489"],
    [["pow"], ["3ff002b08382a683", "c09e992aae5dadf4"], notRecorded, "3fd1b2b4f24ce1fa"],
    [["pow"], ["3ff0000004890e8f", "409b70af7250ad00"], notRecorded, "3ff0001f1d050683"],
    [["pow"], ["3ff00000056554b6", "c16545fb8e93b619"], notRecorded, "3fe992b8144500b3"],
    [["pow"], ["3ff0000000689372", "c070ac9227e950a5"], notRecorded, "3fefffff26094649"],
    [["pow"], ["3feffe808c6ab2a9", "40e364ce5e0b23a7"], notRecorded, "3f46f8c6df7dea42"],
    [["pow"], ["3ff0000005cda5b9", "407c6b013dcf2df2"], notRecorded, "3ff0000a4eb50b5d"],
    [["pow"], ["3fefffff070612e2", "4156d1fa3f48ec2a"], notRecorded, "3faff24661c85d82"],
    [["pow"], ["3fefffe79a52bf78", "c0e7a3dbd4139782"], notRecorded, "3ffc1a0064b91777"],
    [["pow"], ["3ff0000024b5bd99", "c144f70690223eb0"], notRecorded, "3fe5f9d162d79eec"],
    [["pow"], ["0000000000000000", "bff0000000000000"], notRecorded, "7ff0000000000000"],
    [["pow"], ["c000000000000000", "4008000000000000"], notRecorded, "c020000000000000"],
    [["pow"], ["4000000000000000", "c090c80000000000"], notRecorded, "0000000000000001"],
    [["pow"], ["4024000000000000", "c014000000000000"], notRecorded, "3ee4f8b588e368f1"],
    [["pow"], ["400921fb54442d18", "4005bf0a8b145769"], notRecorded, "4036758b5c381110"]
  ]),
  ...rowsOf("lineLength", [
    [["hypotf"], ["40c19d8000000000", "40b9680000000000"], notRecorded, "40c5b7c660000000"],
    [["hypotf"], ["c0b4570000000000", "40b5020000000000"], notRecorded, "40bd3db3c0000000"],
    [["hypotf"], ["4064c00000000000", "40b8e70000000000"], notRecorded, "40b8e92920000000"],
    [["hypotf"], ["c0c45f8000000000", "c0cb440000000000"], notRecorded, "40d104a840000000"],
    [["hypotf"], ["c0cdfe0000000000", "c0b6a70000000000"], notRecorded, "40d0079ec0000000"],
    [["hypotf"], ["c0bfb30000000000", "40be930000000000"], notRecorded, "40c60544a0000000"],
    [["hypotf"], ["40c4418000000000", "c0d00b0000000000"], notRecorded, "40d2f8eee0000000"],
    [["hypotf"], ["40b6c80000000000", "40c58e8000000000"], notRecorded, "40c8618be0000000"],
    [["hypotf"], ["40c6ee8000000000", "c0c6460000000000"], notRecorded, "40cff7dc60000000"],
    [["hypotf"], ["40c2688000000000", "40c9080000000000"], notRecorded, "40cf124080000000"],
    [["hypotf"], ["c0d1bd0000000000", "4082500000000000"], notRecorded, "40d1bf5cc0000000"],
    [["hypotf"], ["c0c4b58000000000", "40ccb10000000000"], notRecorded, "40d1b13560000000"],
    [["hypotf"], ["c0be1a0000000000", "c0d2c6c000000000"], notRecorded, "40d43a70e0000000"],
    [["hypotf"], ["c0b9c70000000000", "40a89e0000000000"], notRecorded, "40bc90b3a0000000"],
    [["hypotf"], ["c0cd9f0000000000", "40c3168000000000"], notRecorded, "40d19e8960000000"],
    [["hypotf"], ["c0c3e00000000000", "c0c9b48000000000"], notRecorded, "40d03f0c60000000"],
    [["hypotf"], ["c0b0ab0000000000", "c0b9830000000000"], notRecorded, "40be795cc0000000"],
    [["hypotf"], ["40d3798000000000", "c0c8b78000000000"], notRecorded, "40d7109e60000000"],
    [["hypotf"], ["40cab28000000000", "40bbcf0000000000"], notRecorded, "40ce19dea0000000"],
    [["hypotf"], ["c0a54e0000000000", "40ce0a8000000000"], notRecorded, "40ce826fc0000000"],
    [["hypotf"], ["c0bb480000000000", "40be410000000000"], notRecorded, "40c45e6f20000000"],
    [["hypotf"], ["c0cc168000000000", "c0c6cd8000000000"], notRecorded, "40d216dde0000000"],
    [["hypotf"], ["40cb608000000000", "40c8e00000000000"], notRecorded, "40d27eb9c0000000"],
    [["hypotf"], ["40bf060000000000", "c0b0bc0000000000"], notRecorded, "40c19fdfa0000000"],
    [["hypotf"], ["40d1498000000000", "c0c3f78000000000"], notRecorded, "40d3f67880000000"],
    [["hypotf"], ["40c1130000000000", "c095c40000000000"], notRecorded, "40c14a24e0000000"],
    [["hypotf"], ["c0af7a0000000000", "c0be2f0000000000"], notRecorded, "40c1052900000000"],
    [["hypotf"], ["c0cbe58000000000", "c0bc490000000000"], notRecorded, "40cf46cfe0000000"],
    [["hypotf"], ["40b7310000000000", "40a6060000000000"], notRecorded, "40b9ac4500000000"],
    [["hypotf"], ["40cb7f8000000000", "c0cf040000000000"], notRecorded, "40d4b99d40000000"],
    [["hypotf"], ["4008000000000000", "4010000000000000"], notRecorded, "4014000000000000"],
    [["hypotf"], ["3ff0000000000000", "3ff0000000000000"], notRecorded, "3ff6a09e60000000"],
    [["hypotf"], ["0000000000000000", "401c000000000000"], notRecorded, "401c000000000000"],
    [["hypotf"], ["416fffffe0000000", "3ff0000000000000"], notRecorded, "416fffffe0000000"],
    [["hypotf"], ["c014000000000000", "4028000000000000"], notRecorded, "402a000000000000"]
  ]),
  ...rowsOf("linePointX", [
    [
      ["hypotf", "cosf", "atan2f"],
      ["c0d29e0000000000", "40c3d28000000000", "3fdbaa1849d0e222"],
      notRecorded,
      "c0c01845a0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["c0b3df0000000000", "408d700000000000", "3fd020ff3ed21b95"],
      notRecorded,
      "c09407fb00000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["c0d2970000000000", "40d08b4000000000", "3fc62c91f7827ab2"],
      notRecorded,
      "c0a9c36900000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40c6aa8000000000", "40bf610000000000", "3fdc988c55ef873a"],
      notRecorded,
      "40b4413d40000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40934c0000000000", "40d2b94000000000", "3fddf20d4e71f8c2"],
      notRecorded,
      "40820ed580000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["c07b700000000000", "40cb638000000000", "3fe286e332eba07e"],
      notRecorded,
      "c06fc550e0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40a1920000000000", "40d0b7c000000000", "3fd399c5e3bb4e7e"],
      notRecorded,
      "4085863e00000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40c1f88000000000", "c0cd638000000000", "3fe0beeb9d012368"],
      notRecorded,
      "40b2ceefc0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40bd230000000000", "40d04e8000000000", "3fdd1dab57b575b2"],
      notRecorded,
      "40aa82bc20000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40c1ea0000000000", "c0cea08000000000", "3fdf49af470dc522"],
      notRecorded,
      "40b183efc0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40ca5c8000000000", "40cf508000000000", "3fe07dee3ad9621e"],
      notRecorded,
      "40bb2bfb40000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["4008000000000000", "4010000000000000", "3fe0000000000000"],
      notRecorded,
      "3ff8000000000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["3ff0000000000000", "3ff0000000000000", "3fd7ae147ae147ae"],
      notRecorded,
      "3fd7ae1480000000"
    ]
  ]),
  ...rowsOf("linePointY", [
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0d03e4000000000", "40a7860000000000", "3fdac3c8499bab14"],
      notRecorded,
      "4093acca60000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["40d37a0000000000", "40d2b68000000000", "3fdc3a9e09f4f5b0"],
      notRecorded,
      "40c081f720000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0c6740000000000", "40c5b58000000000", "3fdf6920a76e5334"],
      notRecorded,
      "40b54f2580000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0ce578000000000", "c0d2478000000000", "3fd26588a9a524b6"],
      notRecorded,
      "c0b5047000000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["40c9f50000000000", "c09e040000000000", "3fcdb564c77ab33c"],
      notRecorded,
      "c07bddc580000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0d014c000000000", "40c99b8000000000", "3fd75ae9fff28e2c"],
      notRecorded,
      "40b2b08440000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["40bd050000000000", "c0d35f4000000000", "3fdf98c6607c6528"],
      notRecorded,
      "c0c320c280000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0a5280000000000", "40c5ee0000000000", "3fe288cea268837a"],
      notRecorded,
      "40b9674240000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c088f00000000000", "40d355c000000000", "3fd536f6411ca178"],
      notRecorded,
      "40b9a2f700000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0cf9e0000000000", "40b0dc0000000000", "3fdc0da00cedff04"],
      notRecorded,
      "409d8f5a40000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["4008000000000000", "4010000000000000", "3fe0000000000000"],
      notRecorded,
      "4000000000000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["3ff0000000000000", "3ff0000000000000", "3fd7ae147ae147ae"],
      notRecorded,
      "3fd7ae1480000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c014000000000000", "4028000000000000", "3fe9eb851eb851ec"],
      notRecorded,
      "402370a3c0000000"
    ]
  ]),
  ...rowsOf("pathLength", [
    [["hypotf", "sinf", "cosf", "tanf", "atan2f"], ["M 10 80 A 45 45 0 0 0 125 125"], notRecorded, "40683f47a0000000"],
    [["hypotf", "sinf", "cosf", "tanf", "atan2f"], ["M 10 80 A 45 45 0 1 0 125 125"], notRecorded, "4068412140000000"],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45"],
      notRecorded,
      "407b7139e0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77"],
      notRecorded,
      "40764dfec0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7"],
      notRecorded,
      "404df77d00000000",
      ["transforms"]
    ],
    [["hypotf", "sinf", "cosf", "tanf", "atan2f"], ["M 50 50 A 5 5 0 1 1 50.0001 50"], notRecorded, "403f6b97a0000000"],
    [["hypotf", "sinf", "cosf", "tanf", "atan2f"], ["M 0 0 A 300 300 0 0 1 1 0"], notRecorded, "3fefffe3a0000000"],
    [["hypotf"], ["M 0 0 C 10 90 70 -40 100 20"], notRecorded, "4061342900000000"],
    [["hypotf"], ["M 0 0 Q 33 77 120 13 T 150 150"], notRecorded, "4075c63680000000"]
  ]),
  ...rowsOf("pathPointX", [
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fb999999999999a"],
      notRecorded,
      "401765b440000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fd7ae147ae147ae"],
      notRecorded,
      "4038030fe0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fe0000000000000"],
      notRecorded,
      "404680ad20000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fe9eb851eb851ec"],
      notRecorded,
      "40599a6740000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fb999999999999a"],
      notRecorded,
      "40175c4d80000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fd7ae147ae147ae"],
      notRecorded,
      "4037fefea0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fe0000000000000"],
      notRecorded,
      "40467f5460000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fe9eb851eb851ec"],
      notRecorded,
      "40599aace0000000"
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fb999999999999a"],
      notRecorded,
      "40420ac740000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fd7ae147ae147ae"],
      notRecorded,
      "406149f8e0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fe0000000000000"],
      notRecorded,
      "4067163ec0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fe9eb851eb851ec"],
      notRecorded,
      "40686a1c00000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fb999999999999a"],
      notRecorded,
      "402ed03d00000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fd7ae147ae147ae"],
      notRecorded,
      "405445a3e0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fe0000000000000"],
      notRecorded,
      "4059fb5640000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fe9eb851eb851ec"],
      notRecorded,
      "404f495200000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fb999999999999a"],
      notRecorded,
      "4000c2d420000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fd7ae147ae147ae"],
      notRecorded,
      "40206a30c0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fe0000000000000"],
      notRecorded,
      "402fb05060000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fe9eb851eb851ec"],
      notRecorded,
      "403dc8e120000000",
      ["transforms"]
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fb999999999999a"],
      notRecorded,
      "404787cda0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fd7ae147ae147ae"],
      notRecorded,
      "40472d7740000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fe0000000000000"],
      notRecorded,
      "4049000180000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fe9eb851eb851ec"],
      notRecorded,
      "404b533940000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fb999999999999a"],
      notRecorded,
      "3fb9998180000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fd7ae147ae147ae"],
      notRecorded,
      "3fd7adfea0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fe0000000000000"],
      notRecorded,
      "3fdfffe2e0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fe9eb851eb851ec"],
      notRecorded,
      "3fe9eb6dc0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fb999999999999a"],
      notRecorded,
      "4001edd300000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fd7ae147ae147ae"],
      notRecorded,
      "403bb7b6a0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fe0000000000000"],
      notRecorded,
      "40457b9d80000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fe9eb851eb851ec"],
      notRecorded,
      "405443b500000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fb999999999999a"],
      notRecorded,
      "403303f160000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fd7ae147ae147ae"],
      notRecorded,
      "405a65ff40000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fe0000000000000"],
      notRecorded,
      "4062039b80000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fe9eb851eb851ec"],
      notRecorded,
      "4064be44e0000000"
    ]
  ]),
  ...rowsOf("pathPointY", [
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fb999999999999a"],
      notRecorded,
      "4058b77a00000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fd7ae147ae147ae"],
      notRecorded,
      "40624ac020000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fe0000000000000"],
      notRecorded,
      "4063ff9220000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fe9eb851eb851ec"],
      notRecorded,
      "40632d9960000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fb999999999999a"],
      notRecorded,
      "4058b7b8c0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fd7ae147ae147ae"],
      notRecorded,
      "40624b70c0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fe0000000000000"],
      notRecorded,
      "4064006e00000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fe9eb851eb851ec"],
      notRecorded,
      "40632e22a0000000"
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fb999999999999a"],
      notRecorded,
      "c0394043e0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fd7ae147ae147ae"],
      notRecorded,
      "c0530396a0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fe0000000000000"],
      notRecorded,
      "c046f67740000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fe9eb851eb851ec"],
      notRecorded,
      "405583cce0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fb999999999999a"],
      notRecorded,
      "c0401469c0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fd7ae147ae147ae"],
      notRecorded,
      "c058fee5a0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fe0000000000000"],
      notRecorded,
      "c05149df60000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fe9eb851eb851ec"],
      notRecorded,
      "4040159d40000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fb999999999999a"],
      notRecorded,
      "4024859ba0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fd7ae147ae147ae"],
      notRecorded,
      "4037fcaea0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fe0000000000000"],
      notRecorded,
      "4037c030a0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fe9eb851eb851ec"],
      notRecorded,
      "4027da5740000000",
      ["transforms"]
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fb999999999999a"],
      notRecorded,
      "404885cf60000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fd7ae147ae147ae"],
      notRecorded,
      "4044c9e440000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fe0000000000000"],
      notRecorded,
      "4044000000000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fe9eb851eb851ec"],
      notRecorded,
      "40476ba740000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fb999999999999a"],
      notRecorded,
      "bf205b2100000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fd7ae147ae147ae"],
      notRecorded,
      "bf396495a0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fe0000000000000"],
      notRecorded,
      "bf3b467fa0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fe9eb851eb851ec"],
      notRecorded,
      "bf30c930c0000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fb999999999999a"],
      notRecorded,
      "402b244aa0000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fd7ae147ae147ae"],
      notRecorded,
      "403e404580000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fe0000000000000"],
      notRecorded,
      "4034eddc80000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fe9eb851eb851ec"],
      notRecorded,
      "400d226460000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fb999999999999a"],
      notRecorded,
      "403ce632e0000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fd7ae147ae147ae"],
      notRecorded,
      "4036dd8080000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fe0000000000000"],
      notRecorded,
      "bfe5d32420000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fe9eb851eb851ec"],
      notRecorded,
      "4055716880000000"
    ]
  ]),
  ...rowsOf("audioChannel", [
    [["log2f"], ["sine440", "0"], notRecorded, "a4f763ae1a37c8aca735bc18535928e8c0d89f6ac1fdeeb9f4d05155421f70c4"],
    [["log2f"], ["sine1234", "0"], notRecorded, "3b3deccc6b2f41f9d94ac91a934f52f5607ce213a6dcd1ee6869236ceee2d8fc"],
    [["log2f"], ["square", "0"], notRecorded, "b556d46a41869797519b4ff42a2f98d9c3b13c8fd360853506c38ee400ba43a5"],
    [["log2f"], ["sawtooth", "0"], notRecorded, "7d386f3e1d07202af0738b15dc399dca6a3f373eef01c91f5054ff0f76776186"],
    [["log2f"], ["triangle", "0"], notRecorded, "e8bf4765140151ce6c5ffa32be04572c668a2d776a50a51c425ee33c6024fa3d"],
    [["log2f"], ["periodic", "0"], notRecorded, "79817dad3ee372456a6720bbc52c0e13e18af03630d91f91a10c96b604b3e247"],
    [
      ["log2f", "exp2f"],
      ["detune", "0"],
      notRecorded,
      "c360c1c6e19602fe7b97fe7e8b48f7b4ab5042fe40c0a8a2b4e8e2bd1fcfec41"
    ],
    [["log2f"], ["lowpass", "0"], notRecorded, "514de9df87647a3acc511402dc361478bff40f6175cd4f3e8628f3373e8ff1b0"],
    [["log2f"], ["peaking", "0"], notRecorded, "61259bf5c92e6225ac28a81f8944fd59cf850e621aff81bcfd8e7bc7c97cd5d9"],
    [["log2f"], ["highshelf", "0"], notRecorded, "8129b9c6ac7f7564fc2d28ec99057b30bae50c0937d7a2e9d2545e799dbaa716"],
    [
      ["exp", "sin", "log2f", "powf"],
      ["compressor", "0"],
      notRecorded,
      "28f0a8de196915f7d9127e2253ea4fb7452b0ca992d081918563bf8404ba2829"
    ],
    [["log2f"], ["stereoPanner", "0"], notRecorded, "4fe867b181bc0b3b8155c3e8333e1e82eaa0ae0b630b2c246ddf37d655b8db0c"],
    [["log2f"], ["stereoPanner", "1"], notRecorded, "4564ffd838e3050302026821814032bce8e84976c028f69d9965cbbc23dbe4d7"],
    [
      ["log2f", "acosf"],
      ["equalPower", "0"],
      notRecorded,
      "fa0474bb77e25b533bb5c2a113a76d50c15bbfe6f3f0f9dbaa072160e955dfc7"
    ],
    [
      ["log2f", "acosf"],
      ["equalPower", "1"],
      notRecorded,
      "49955cfa25508e688cae5490066e7ff30145a083c88500667d89c8106ecf5c78"
    ],
    [
      ["acosf"],
      ["equalPowerSamples", "0"],
      notRecorded,
      "dc70b63c34d947a4010e2e4063ee958a7ca93e31a876b2eb5cf1108860cda5c3"
    ],
    [
      ["acosf"],
      ["equalPowerSamples", "1"],
      notRecorded,
      "17466c6d430472f7bb0df517c7a907db72b6ad85a4a66302fd5ab7f584fe88b8"
    ],
    [["acosf"], ["cone", "0"], notRecorded, "a19342b9c51918f4c9c7c9b7896fe5c0db8d94499e32b16c1c209ab31d0950b5"],
    [["acosf"], ["cone", "1"], notRecorded, "8801daf2f1f9d06ccd1f5d78982ad3e9d2e54b3cd69a0440111c1b12cae7df4d"],
    [
      ["log2f"],
      ["frequencyRamp", "0"],
      notRecorded,
      "8843a7efb087f2caef23578195237f5a1dcbbd2ec5f88f5a92c9f23f839f0aeb"
    ],
    [
      ["log2f", "exp2f"],
      ["detuneRamp", "0"],
      notRecorded,
      "67b98c80c843785a07cd163549cac779e9e8b0e0cddf5f531b637ead449ede11"
    ]
  ]),
  ...rowsOf("compressorReduction", [
    [["exp", "sin", "log2f", "powf"], ["compressor"], notRecorded, "c02a760560000000"]
  ]),
  ...rowsOf("analyserFrequencies", [
    [
      ["hypot", "cos", "log2f"],
      ["analyserSine"],
      notRecorded,
      "99e962fb704663dd132ffe8ba67f54692fc95902b7f0a5597b3e7c3f7ed1a797"
    ],
    [
      ["hypot", "cos", "log2f"],
      ["analyserSawtooth"],
      notRecorded,
      "aa7afc5cd930bd3b833a4ce1c786a7ab2c1a77004945bf97ee6cd02bff16beb0"
    ],
    [
      ["hypot", "cos"],
      ["analyserSamples"],
      notRecorded,
      "0887d971496a10e784a16b109616486586ef6152084d8714593b092a1f6a54d2"
    ]
  ]),
  ...rowsOf("decodedAudio", [
    [["sin", "cos"], ["22050to44100"], notRecorded, "2084c13f55cb0e61af093127b250fdfb1e5e3c43a0be551acf8666029d845aae"],
    [["sin", "cos"], ["44100to48000"], notRecorded, "00327f422c3a6817b4ec51dcec71634a78eb428b6dcf04e8cadc33a6f417bc56"]
  ]),
  ...rowsOf("biquadResponse", [
    [["exp2f"], ["40963d3260000000"], notRecorded, "b80c5bfe02d57772a986ca3abee2302c5c9a1a4e2af1aea1b641a93754b72624"],
    [["exp2f"], ["409755b620000000"], notRecorded, "7dbd0516f8ec152909a951cb8481edb37c150547c5532bef27c132f475422c5a"],
    [["exp2f"], ["4094c702a0000000"], notRecorded, "75338ee2fc86c7c3776bffb20a855662b7e485e1887230e25e83cbc0e16d199e"],
    [["exp2f"], ["c07c95d320000000"], notRecorded, "06655b13e21d28d18ae25c3ca33ba9ced3e5674d7a89bc356e8d1e98f2085746"],
    [["exp2f"], ["4087351660000000"], notRecorded, "2d165f0337a1ee4dafb00da441a0db4f4ffa3eb87f9aa9380ab51ca5a0f8f54b"],
    [["exp2f"], ["405e366be0000000"], notRecorded, "facdbb283fe9fc75e70dc70541717079838177c2b87dcc3984d81aa2beae7403"],
    [["exp2f"], ["c0a1fb5040000000"], notRecorded, "e65bab21b166aca845a7f1e497ef921837b0bf9170e7e7c6947e4390bd376778"],
    [["exp2f"], ["c08069f580000000"], notRecorded, "17b68ce407178d814db86a846ce9fcc683c2545ba7776b7f5524694f5bd2110b"]
  ]),
  ...rowsOf("compressorRender", [
    [
      ["exp", "sin", "powf"],
      ["c02cb15ec0000000"],
      notRecorded,
      "9131a1a7b1b49f8ec83d10a090f0cad28378e84989eed4cd2008fb11487c9ade"
    ],
    [
      ["exp", "sin", "powf"],
      ["c05856ee60000000"],
      notRecorded,
      "2920c6def2bda958ff4f6fbc72e92ebfc5975f67728521e085ceb0cda96fe117"
    ],
    [
      ["exp", "sin", "powf"],
      ["c0522e7900000000"],
      notRecorded,
      "f671d95f82621da00f67ecfac4a48ad7ec97266493c735f9464501d0225fa117"
    ],
    [
      ["exp", "sin", "powf"],
      ["c055bc59c0000000"],
      notRecorded,
      "b3aa41d62b8ab2e53c7ac948ceac97797533073060c39257a5f143e40f9a441f"
    ],
    [
      ["exp", "sin", "powf"],
      ["c043eb21c0000000"],
      notRecorded,
      "afd0f4d3499d4a5de009e0ec5e6e71567054a8f4ef92e22fbe6de3d0ccafbb5f"
    ],
    [
      ["exp", "sin", "powf"],
      ["c0586598a0000000"],
      notRecorded,
      "d9d6733efaf8e7a1789bf75b83f675c0872191bdcd90bda682691d5561a8d463"
    ],
    [
      ["exp", "sin", "powf"],
      ["c02f9d6c40000000"],
      notRecorded,
      "3f8a02bfe05b96c3073b6151d699da9a712baad1146049030e17e843f896360c"
    ],
    [
      ["exp", "sin", "powf"],
      ["c047e7afe0000000"],
      notRecorded,
      "4f97c949800ee7444df2774fade9c452cda6db899e1e75f29b4c5de9308637ae"
    ]
  ])
]
