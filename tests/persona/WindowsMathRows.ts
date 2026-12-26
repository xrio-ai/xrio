// SPDX-License-Identifier: AGPL-3.0-only
import { type MathRow, rowsOf } from "./WindowsMath.ts"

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
 * A filter's detune and a compressor's threshold are read where the one
 * exp2f or powf call they set lies nearest a tie, and three arcs of one
 * cubic where its tanf call's input does, at radii and end points that make
 * the arc's own transforms exact. The paths' and the renders' values were
 * read in Chromium 159, on Linux and on Windows, but for the straight lines
 * just above the largest float. The others are the C libraries' results
 * carried through the browser's own arithmetic after the call: glibc's, the
 * same in glibc 2.35, 2.39 and 2.43, and Windows' C runtime's on x86 with
 * FMA3. glibc's `log2f` and `exp2f` give Windows' result for every float, so
 * a row reading either of them alone reads alike on both systems.
 */
export const windowsMathRows: ReadonlyArray<MathRow> = [
  ...rowsOf("cssLog", [
    [["log"], ["28e2882994122521"], "c06ff3fb217d2f27", "c06ff3fb217d2f27"],
    [["log"], ["6b3c269270e434a4"], "407e0390b7b6739d", "407e0390b7b6739d"],
    [["log"], ["05f47dac745cb5c2"], "c08417f20e019121", "c08417f20e019121"],
    [["log"], ["47f18ff7a2c686e8"], "405634397e1aabf7", "405634397e1aabf7"],
    [["log"], ["1b9274efdd48bdbd"], "c079344d11bf12cb", "c079344d11bf12cb"],
    [["log"], ["14485ed78e85d427"], "c07e416cef694d3c", "c07e416cef694d3c"],
    [["log"], ["5ed4e16da329d703"], "40756ae51f380182", "40756ae51f380182"],
    [["log"], ["236e83ace1c49c6e"], "c073c1f662f16b3a", "c073c1f662f16b3a"],
    [["log"], ["5fd46969ff42f4ba"], "40761bfa34836544", "40761bfa34836544"],
    [["log"], ["6060a9db86038626"], "40767c8b578d06d3", "40767c8b578d06d3"],
    [["log"], ["4024d8da198643a2"], "4002c0a5fece4a56", "4002c0a5fece4a55"],
    [["log"], ["3fd3368ad591c728"], "bff340b033777146", "bff340b033777146"],
    [["log"], ["3f5c28386d19a4b2"], "c019770d04699f8e", "c019770d04699f8e"],
    [["log"], ["401e4b4a85861b10"], "4000328050f74794", "4000328050f74794"],
    [["log"], ["3fd4b0a60c6f92b1"], "bff211547c6ccd08", "bff211547c6ccd09"],
    [["log"], ["3fd960abf160d5c9"], "bfed99b998744ef0", "bfed99b998744ef1"],
    [["log"], ["40658bf929914ccc"], "401499426f7ea0de", "401499426f7ea0de"],
    [["log"], ["403860fd95415b88"], "40098cbb5dbf5d2a", "40098cbb5dbf5d29"],
    [["log"], ["40107bbc1100975f"], "3ff6a82a0a0302cc", "3ff6a82a0a0302cd"],
    [["log"], ["3f639d7142e18cfd"], "c0182372f9bc41c8", "c0182372f9bc41c8"],
    [["log"], ["3ff0000000001340"], "3d733ffffffff46c", "3d733ffffffff46c"],
    [["log"], ["3fefffffffffd980"], "bd73400000000b95", "bd73400000000b95"],
    [["log"], ["3ff00000000014c0"], "3d74bffffffff28c", "3d74bffffffff28c"],
    [["log"], ["3ff0000000001640"], "3d763ffffffff088", "3d763ffffffff088"],
    [["log"], ["3fefffffffffcf80"], "bd78400000001261", "bd78400000001261"],
    [["log"], ["3ff0000000001940"], "3d793fffffffec14", "3d793fffffffec14"],
    [["log"], ["3fefffffffffca80"], "bd7ac0000000165d", "bd7ac0000000165d"],
    [["log"], ["3ff0000000001bc0"], "3d7bbfffffffe7f0", "3d7bbfffffffe7f0"],
    [["log"], ["3fefffffffffc680"], "bd7cc000000019d5", "bd7cc000000019d5"],
    [["log"], ["3ff0000000001d40"], "3d7d3fffffffe544", "3d7d3fffffffe544"],
    [["log"], ["4000000000000000"], "3fe62e42fefa39ef", "3fe62e42fefa39ef"],
    [["log"], ["4024000000000000"], "40026bb1bbb55516", "40026bb1bbb55516"],
    [["log"], ["3fe0000000000000"], "bfe62e42fefa39ef", "bfe62e42fefa39ef"],
    [["log"], ["4005bf0a8b145769"], "3ff0000000000000", "3ff0000000000000"],
    [["log"], ["400921fb54442d18"], "3ff250d048e7a1bd", "3ff250d048e7a1bd"],
    [["log"], ["0010000000000000"], "c086232bdd7abcd2", "c086232bdd7abcd2"],
    [["log"], ["7fefffffffffffff"], "40862e42fefa39ef", "40862e42fefa39ef"],
    [["log"], ["3ff0000000000001"], "3cafffffffffffff", "3cafffffffffffff"],
    [["log"], ["3fefffffffffffff"], "bca0000000000000", "bca0000000000000"]
  ]),
  ...rowsOf("cssLog2", [
    [["log2"], ["7984e3943524c035"], "408ccb13cdf29fc7", "408ccb13cdf29fc7"],
    [["log2"], ["7223cc621c8ed4d6"], "40891a755ee5050b", "40891a755ee5050b"],
    [["log2"], ["1a07f1d1b0679eaa"], "c082f358d302401d", "c082f358d302401d"],
    [["log2"], ["4bad10520cbbbeb2"], "40677b8e88762a72", "40677b8e88762a72"],
    [["log2"], ["59dd46a4003fe09b"], "4079edf2408ba741", "4079edf2408ba741"],
    [["log2"], ["3adb9d9941335c8e"], "c0544d9b083017ea", "c0544d9b083017ea"],
    [["log2"], ["36fb9d252d9ced0b"], "c061e6ce46267d4f", "c061e6ce46267d4f"],
    [["log2"], ["160f3e82c6f373f7"], "c084f0469fb2f6b2", "c084f0469fb2f6b2"],
    [["log2"], ["495b2789550d1b72"], "4062d86b7298cc0b", "4062d86b7298cc0b"],
    [["log2"], ["6eb164328b1d8f07"], "408760f660d1c5ba", "408760f660d1c5ba"],
    [["log2"], ["3fa36dae57ce3132"], "c012e12deb26ba1e", "c012e12deb26ba1e"],
    [["log2"], ["40312a46e0a608f8"], "401067d809a0e5ae", "401067d809a0e5af"],
    [["log2"], ["406e0e9308318e90"], "401fa374f26fa8f2", "401fa374f26fa8f1"],
    [["log2"], ["400f81efa8385991"], "3fffa45b721c915a", "3fffa45b721c9159"],
    [["log2"], ["3fa01c9d939d627a"], "c013f5b70b134652", "c013f5b70b134652"],
    [["log2"], ["4017b57008b81729"], "400489ed4b447c19", "400489ed4b447c19"],
    [["log2"], ["4028ce1914a6ff4b"], "400d0f7d42ced98c", "400d0f7d42ced98d"],
    [["log2"], ["3fcc55830d099eb2"], "c001677f71106691", "c001677f71106691"],
    [["log2"], ["3ff0008c6d0da163"], "3f2952818c178e7f", "3f2952818c178e7f"],
    [["log2"], ["3fefffffffffd3bc"], "bd7fee4f62d2e6a9", "bd7fee4f62d2e6a9"],
    [["log2"], ["3feffffffe1c0857"], "be35d1bd3d0ceac5", "be35d1bd3d0ceac5"],
    [["log2"], ["3ff00000002d0484"], "3e103c97236553fd", "3e103c97236553fd"],
    [["log2"], ["3feffffffffd20fa"], "bdc091a89ec9d151", "bdc091a89ec9d151"],
    [["log2"], ["3fefffffffde2493"], "bdf86c39e1795d04", "bdf86c39e1795d04"],
    [["log2"], ["3ff0021bf3805a3a"], "3f4856466e6908cd", "3f4856466e6908cd"],
    [["log2"], ["3ff27001acefc362"], "3fca2f73eb3c875e", "3fca2f73eb3c875d"],
    [["log2"], ["3ff00001686863ed"], "3ec03faa4fee9193", "3ec03faa4fee9193"],
    [["log2"], ["3fefffffff133117"], "be255a45f36482c5", "be255a45f36482c5"],
    [["log2"], ["4008000000000000"], "3ff95c01a39fbd68", "3ff95c01a39fbd68"],
    [["log2"], ["4024000000000000"], "400a934f0979a371", "400a934f0979a371"],
    [["log2"], ["3fb999999999999a"], "c00a934f0979a371", "c00a934f0979a371"],
    [["log2"], ["4005bf0a8b145769"], "3ff71547652b82fe", "3ff71547652b82fe"],
    [["log2"], ["0010000000000000"], "c08ff00000000000", "c08ff00000000000"],
    [["log2"], ["7fefffffffffffff"], "4090000000000000", "4090000000000000"],
    [["log2"], ["3ff0000000000001"], "3cb71547652b82fd", "3cb71547652b82fd"]
  ]),
  ...rowsOf("cssExp", [
    [["exp"], ["c07cb134ad0a271d"], "1689e3861d493074", "1689e3861d493075"],
    [["exp"], ["407a8014e7173204"], "662a2c87e9998576", "662a2c87e9998577"],
    [["exp"], ["408548d1d07b0998"], "7d58a4b091c6d5f5", "7d58a4b091c6d5f6"],
    [["exp"], ["4052b5bd9af13c48"], "46af5c32cf434afc", "46af5c32cf434afc"],
    [["exp"], ["c07d0bffd2315074"], "1606befbbb052ba8", "1606befbbb052ba8"],
    [["exp"], ["c0729d0f97e23584"], "25144756aa9e9e9a", "25144756aa9e9e9a"],
    [["exp"], ["c072000ce1744b9b"], "25f69dc63604dc06", "25f69dc63604dc07"],
    [["exp"], ["c08428ad45bc873f"], "05c43f3d69135541", "05c43f3d69135541"],
    [["exp"], ["406aa9289cb07190"], "532a1e1f24e62a91", "532a1e1f24e62a91"],
    [["exp"], ["40654b2d9a684edc"], "4f4b22b6400a3c8a", "4f4b22b6400a3c8a"],
    [["exp"], ["c075f1c5bec8cc65"], "2045ebb3500a3929", "2045ebb3500a3928"],
    [["exp"], ["407be07316dbfe04"], "68265ae0abf0a82a", "68265ae0abf0a82a"],
    [["exp"], ["4081398bdf09c07a"], "71a26d97f8d82d01", "71a26d97f8d82d00"],
    [["exp"], ["c07cfb0fb6ce8f91"], "16206407079758ba", "16206407079758b9"],
    [["exp"], ["407efba520c1cbec"], "6ca22d5e2c910a01", "6ca22d5e2c910a01"],
    [["exp"], ["3fca115157deec58"], "3ff39d2d54d4232e", "3ff39d2d54d4232e"],
    [["exp"], ["bfef0758f96e331c"], "3fd84516ff8485b9", "3fd84516ff8485b9"],
    [["exp"], ["3fe3cf3343ec6c04"], "3ffdb6e2cfdd5b72", "3ffdb6e2cfdd5b72"],
    [["exp"], ["bfaaa958e8117fa0"], "3fee605511f87ad8", "3fee605511f87ad7"],
    [["exp"], ["3fd81eaf3e48cdb0"], "3ff752d11531a4aa", "3ff752d11531a4ab"],
    [["exp"], ["3fe8929fdff87ec8"], "40013dea6aaac9a4", "40013dea6aaac9a4"],
    [["exp"], ["bfd341adbd6440c4"], "3fe7af6c155f336d", "3fe7af6c155f336c"],
    [["exp"], ["3fb91ffd57c4ec00"], "3ff1a6634a5b5bbe", "3ff1a6634a5b5bbe"],
    [["exp"], ["bfc5ee6dbf88c5d0"], "3feaf60e457dbde8", "3feaf60e457dbde7"],
    [["exp"], ["3fb9c7c8f5930410"], "3ff1b1f8aa5ccbb0", "3ff1b1f8aa5ccbb0"],
    [["exp"], ["bfdefa325ea93354"], "3fe3b8bb9527885a", "3fe3b8bb9527885a"],
    [["exp"], ["bfd89af2e4e22f4c"], "3fe5c9470676de58", "3fe5c9470676de58"],
    [["exp"], ["bfe3d07552be8356"], "3fe13a62024e721c", "3fe13a62024e721b"],
    [["exp"], ["3f5e872106377400"], "3ff007a39a85364c", "3ff007a39a85364c"],
    [["exp"], ["3fe8839f7c5132ba"], "400135d713d1e2bc", "400135d713d1e2bd"],
    [["exp"], ["3ff0000000000000"], "4005bf0a8b145769", "4005bf0a8b145769"],
    [["exp"], ["bff0000000000000"], "3fd78b56362cef38", "3fd78b56362cef38"],
    [["exp"], ["3fe0000000000000"], "3ffa61298e1e069c", "3ffa61298e1e069c"],
    [["exp"], ["3e10000000000000"], "3ff0000000400000", "3ff0000000400000"],
    [["exp"], ["be10000000000000"], "3fefffffff800000", "3fefffffff800000"],
    [["exp"], ["4085900000000000"], "7e26009282aba144", "7e26009282aba144"],
    [["exp"], ["3fe62e42fefa39ef"], "4000000000000000", "4000000000000000"]
  ]),
  ...rowsOf("cssPow", [
    [["pow"], ["3ff6b6769feee8b8", "3fd384e3cb74da00"], "3ff1cde2d63ca20f", "3ff1cde2d63ca210"],
    [["pow"], ["407027d1ace205b9", "c02cad0ab78a597e"], "38c11a229f060661", "38c11a229f060662"],
    [["pow"], ["402ae9680043576d", "c01f358f6ab7a4ec"], "3e1ab96866216c18", "3e1ab96866216c19"],
    [["pow"], ["407694fa4dbe8a3e", "4022f7340a99b892"], "44f7dbcfbcabeb5f", "44f7dbcfbcabeb5f"],
    [["pow"], ["405cc98ff6f7bed0", "c02b9dfbb12e5888"], "3a05d2a6956048e8", "3a05d2a6956048e7"],
    [["pow"], ["3fbbe06a5055ba79", "4023c81ed13cde28"], "3df485315a3cd74a", "3df485315a3cd74a"],
    [["pow"], ["401fcccc6baae32b", "c031aa401585f726"], "3ca1ef3bfebb30e6", "3ca1ef3bfebb30e6"],
    [["pow"], ["3ff384b5912630f7", "c01eec168900da16"], "3fcb88d25226bd9e", "3fcb88d25226bd9e"],
    [["pow"], ["40352d6108d2b825", "40338343f6f7fd8a"], "454ec1cb7f0535c9", "454ec1cb7f0535c8"],
    [["pow"], ["407b5ac86ad2b918", "402de97d298b49e4"], "4822a289a01f5898", "4822a289a01f5898"],
    [["pow"], ["3fa09a676658216e", "40291999e6fd8810"], "3c0e45e49401061e", "3c0e45e49401061e"],
    [["pow"], ["3f5e3c7afbb14665", "c0163e323467183e"], "4316a689090ead37", "4316a689090ead37"],
    [["pow"], ["407195cf33582141", "c002798a40d618a8"], "3ec2836bd3d8c9fc", "3ec2836bd3d8c9fc"],
    [["pow"], ["3f57e76a29db1636", "40290f6d9eebf87c"], "388f0912baf3e5c8", "388f0912baf3e5c7"],
    [["pow"], ["40867faa0a27374b", "3ffe2a701ad89380"], "410dc31fa5678679", "410dc31fa5678679"],
    [["pow"], ["3ff00000005ff47e", "c1515a5f847fa250"], "3fefcc21568cd6b8", "3fefcc21568cd6b8"],
    [["pow"], ["3ff0000129d591ca", "c18200790383c413"], "3c27be97fcc8487c", "3c27be97fcc8487c"],
    [["pow"], ["3fefff0fd7ef29e0", "415177b5bee5e7e2"], "10a5dca2ab242f00", "10a5dca2ab242f00"],
    [["pow"], ["3ff00415ca4fdd75", "408595f472f99f25"], "3fffda8e7a694f56", "3fffda8e7a694f56"],
    [["pow"], ["3ff002ea29349656", "c12545b787e121e9"], "133921c19d0d032d", "133921c19d0d032d"],
    [["pow"], ["3ff0000276ecaa55", "c060d7ff0f717ae6"], "3feffd67e91f341a", "3feffd67e91f341a"],
    [["pow"], ["3ff00000346ebbca", "c09dd63a5507a775"], "3feffcf1ef775742", "3feffcf1ef775742"],
    [["pow"], ["3feffbb047e96d37", "40c5d2e241492c73"], "3f66d7fcbb5fa4fd", "3f66d7fcbb5fa4fd"],
    [["pow"], ["3ff0000002972cbe", "c151663ea4e280f2"], "3fee9f3b6f5b8e24", "3fee9f3b6f5b8e24"],
    [["pow"], ["3fefffff5b123be0", "c16ae75590804180"], "40530bf6c84d3b2d", "40530bf6c84d3b2d"],
    [["pow"], ["3fefffedec9422b1", "40b554a9fdf33734"], "3fee875c3e88480a", "3fee875c3e88480b"],
    [["pow"], ["3feffcc838b8ed0c", "40f0ef785b1037ed"], "3d79a95b6749cfc5", "3d79a95b6749cfc5"],
    [["pow"], ["3feffffffdc401fa", "416d7d44b841760a"], "3fee017c6a332fea", "3fee017c6a332fea"],
    [["pow"], ["3ff0034988f16eaf", "40da5cb5063b44b9"], "41e2ef836ed8dffd", "41e2ef836ed8dffd"],
    [["pow"], ["3feffdcc0171b248", "40d08cdb99da8473"], "3f857638744153d4", "3f857638744153d4"],
    [["pow"], ["4000000000000000", "3fe0000000000000"], "3ff6a09e667f3bcd", "3ff6a09e667f3bcd"],
    [["pow"], ["4024000000000000", "bff0000000000000"], "3fb999999999999a", "3fb999999999999a"],
    [["pow"], ["4005bf0a8b145769", "400921fb54442d18"], "403724046eb09338", "403724046eb09338"],
    [["pow"], ["400921fb54442d18", "4005bf0a8b145769"], "4036758b5c381110", "4036758b5c381110"],
    [["pow"], ["3ff0000000001000", "41cdcd6500000000"], "3ff003ba1bae53ec", "3ff003ba1bae53ec"],
    [["pow"], ["c000000000000000", "4008000000000000"], "c020000000000000", "c020000000000000"],
    [["pow"], ["c008000000000000", "c014000000000000"], "bf70db20a88f4696", "bf70db20a88f4696"],
    [["pow"], ["4024000000000000", "4072c40000000000"], "7e453e304ce2b2f5", "7e453e304ce2b2f5"]
  ]),
  ...rowsOf("cssHypot", [
    [["hypot"], ["40bc38c0529e49c1", "3ff59d1e66454527"], "40bc38c05ae512f5", "40bc38c05ae512f5"],
    [["hypot"], ["c0c2be7fbe6c3ff9", "4008b47ef780f200"], "40c2be7fceb4243e", "40c2be7fceb4243e"],
    [["hypot"], ["3f7dee0304e084d3", "bfc6201d276b3895"], "3fc6252c276d364c", "3fc6252c276d364b"],
    [["hypot"], ["4096c55322358def", "4004f484475bbcb6"], "4096c5558b4e16d6", "4096c5558b4e16d6"],
    [["hypot"], ["4070a00d594e4419", "bffc45ecf31cb555"], "4070a02563b77fa5", "4070a02563b77fa5"],
    [["hypot"], ["3fe7fdf795fb05bf", "40b25381949b4718"], "40b25381988862b9", "40b25381988862b8"],
    [["hypot"], ["3f5920f9a0d30469", "40835a6fb83f74f8"], "40835a6fb83fb639", "40835a6fb83fb63a"],
    [["hypot"], ["3fd067719508f3dc", "3ffb1aa46abd5e0f"], "3ffb699e3e09fd5d", "3ffb699e3e09fd5e"],
    [["hypot"], ["bfef9801b58f81bc", "40717d39f8ba704e"], "40717d411b128655", "40717d411b128656"],
    [["hypot"], ["bf8b0ad52e324e63", "40152ee949c84195"], "40152eed9a7b8fc4", "40152eed9a7b8fc4"],
    [["hypot"], ["402fc70807ac0ab2", "bf7324d8812c18c4"], "402fc7081ebcf209", "402fc7081ebcf209"],
    [["hypot"], ["3fe7743544bc9a86", "bfca88eb8df85ef3"], "3fe85fc068437632", "3fe85fc068437633"],
    [["hypot"], ["4027d888e78dd3bd", "40acb569a59695d1"], "40acb5738cd77403", "40acb5738cd77402"],
    [["hypot"], ["c0c23ab58b0b2070", "3fb69711e93766fe"], "40c23ab58b0ea03f", "40c23ab58b0ea03f"],
    [["hypot"], ["40c15b7a4f4e0254", "4054d0f825bfb264"], "40c15bac3cdd9968", "40c15bac3cdd9967"],
    [["hypot"], ["2e9544774bf6466d", "2f3b50dce1c52f98"], "2f3b50dd663c9187", "2f3b50dd663c9186"],
    [["hypot"], ["ae72145d609e799b", "2e79436437a25863"], "2e7f10eb234eec61", "2e7f10eb234eec61"],
    [["hypot"], ["de80f213055ef848", "de183db0d3b6b76b"], "5e80f2585f837dfd", "5e80f2585f837dfc"],
    [["hypot"], ["23fd26447ebbc752", "236c293ce3f2bc2f"], "23fd2647e554ca99", "23fd2647e554ca99"],
    [["hypot"], ["b4c51ce037b0ec4c", "b3d7625856b2e512"], "34c51ce037e4b909", "34c51ce037e4b90a"],
    [["hypot"], ["bb32493b0ae6de8b", "3ae139e1b33c3512"], "3b324b42367ad965", "3b324b42367ad964"],
    [["hypot"], ["b4b835b7e1c8e7d1", "35803e0f90c88417"], "35803e0f954b4099", "35803e0f954b4099"],
    [["hypot"], ["338575f1d6129cc5", "b39bc1954a1423de"], "339dc214eb8fc06b", "339dc214eb8fc06c"],
    [["hypot"], ["2d67225f72c1dfc0", "2d0c84010fdb59d9"], "2d6723789cd36397", "2d6723789cd36398"],
    [["hypot"], ["ababa554eb7dbd02", "2aaeb68f7922939b"], "2baba554eb8ecc77", "2baba554eb8ecc76"],
    [["hypot"], ["56e2027293925025", "57a2e2a61b1554c6"], "57a2e2a623aba71e", "57a2e2a623aba71e"],
    [["hypot"], ["a9518c2f1bd1cb1c", "a943a82fc2a73a6d"], "29541cd449cd4e54", "29541cd449cd4e53"],
    [["hypot"], ["a5642eb4d7cf6400", "2403be200903940d"], "25642eb4d7cf649b", "25642eb4d7cf649a"],
    [["hypot"], ["380bf1464492f8ec", "382a881714fb36e5"], "382b6f9296ed3dce", "382b6f9296ed3dcd"],
    [["hypot"], ["abcd7961fc8e3878", "ad28c6c755f68e33"], "2d28c6c755f68f4b", "2d28c6c755f68f4c"],
    [["hypot"], ["3ff0000000000000", "3ff0000000000000"], "3ff6a09e667f3bcd", "3ff6a09e667f3bcd"],
    [["hypot"], ["4008000000000000", "4010000000000000"], "4014000000000000", "4014000000000000"],
    [["hypot"], ["7e37e43c8800759c", "7e37e43c8800759c"], "7e40e4d50f99b211", "7e40e4d50f99b211"],
    [["hypot"], ["3ff0000000000000", "3ddb7cdfd9d7bdbb"], "3ff0000000000000", "3ff0000000000000"],
    [["hypot"], ["c014000000000000", "4028000000000000"], "402a000000000000", "402a000000000000"]
  ]),
  ...rowsOf("cssTan", [
    [["tan"], ["404dc2fef04cb1c0"], "3ffb3020cbd2a82a", "3ffb3020cbd2a82a"],
    [["tan"], ["405ca4a04b094150"], "c0017ef16d3a5a66", "c0017ef16d3a5a66"],
    [["tan"], ["c0786ccc5cc39112"], "bfe3136432107e6e", "bfe3136432107e6d"],
    [["tan"], ["407fd3ea50d46ae4"], "bfe30ac0b3b3bc85", "bfe30ac0b3b3bc86"],
    [["tan"], ["c083b681bfc64093"], "40519c1a44878c51", "40519c1a44878c51"],
    [["tan"], ["4062ad9fb9f52840"], "bfe2e7c4876b76d1", "bfe2e7c4876b76d2"],
    [["tan"], ["c0823fa5ccdf2540"], "bfeedac30d524d13", "bfeedac30d524d14"],
    [["tan"], ["c0844c05fbfe3d01"], "4006966fb5fad5ff", "4006966fb5fad5fe"],
    [["tan"], ["4073eba8233a3278"], "bfec159e643a3f39", "bfec159e643a3f3a"],
    [["tan"], ["4082bed0034f6b72"], "3ffb8c399a740a2a", "3ffb8c399a740a29"],
    [["tan"], ["c16a59e6fc0a5337"], "c003ada07e77f3d0", "c003ada07e77f3d0"],
    [["tan"], ["40964971e8719115"], "bfcf0ee20d23efd6", "bfcf0ee20d23efd6"],
    [["tan"], ["413a5ab079836dc9"], "3ff4d520458e06ab", "3ff4d520458e06aa"],
    [["tan"], ["40e165899b5ac4b6"], "bfca81cc80308f98", "bfca81cc80308f98"],
    [["tan"], ["4181228519099dda"], "400767d9b129391d", "400767d9b129391d"],
    [["tan"], ["c0b82fe79c298041"], "c0087b9d5ecb81b3", "c0087b9d5ecb81b2"],
    [["tan"], ["c13ced30d5353fcf"], "3fe35ad5e3982ad5", "3fe35ad5e3982ad5"],
    [["tan"], ["4132601df7e5142a"], "3ff5ff1d367f0e80", "3ff5ff1d367f0e7f"],
    [["tan"], ["c12a7e44f127a967"], "3fc57c87d03c63c3", "3fc57c87d03c63c3"],
    [["tan"], ["c184b440fef60a38"], "c016636621df3eec", "c016636621df3eec"],
    [["tan"], ["3ebdcb8add7c0039"], "3e60a405f9c477ba", "3e60a405f9c477ba"],
    [["tan"], ["3fc0d083b317529c"], "3f62c8327cd15217", "3f62c8327cd15217"],
    [["tan"], ["3ecc7f7882b30127"], "3e6fd51e7948d571", "3e6fd51e7948d571"],
    [["tan"], ["bfb29c2089f5cd26"], "bf54c9957b167571", "bf54c9957b167571"],
    [["tan"], ["bec1a9c34ab0253e"], "be63badb8b24924c", "be63badb8b24924c"],
    [["tan"], ["bf052e18729fb6b6"], "bea7a889ef1251d4", "bea7a889ef1251d4"],
    [["tan"], ["3f8eb158ecddaf95"], "3f31245ee7bb159b", "3f31245ee7bb159b"],
    [["tan"], ["bf425a84fc9d868b"], "bee4804bf0241876", "bee4804bf0241876"],
    [["tan"], ["bf782f5f28dc9394"], "bf1b03d41feb7451", "bf1b03d41feb7451"],
    [["tan"], ["3f149a9a7074aafc"], "3eb703c9d566ca1a", "3eb703c9d566ca1a"],
    [["tan"], ["3ff0000000000000"], "3f91dfbd9410a422", "3f91dfbd9410a422"],
    [["tan"], ["403e000000000000"], "3fe279a74590331c", "3fe279a74590331c"],
    [["tan"], ["404e000000000000"], "3ffbb67ae8584ca8", "3ffbb67ae8584ca8"],
    [["tan"], ["40567ffffbce4218"], "418b521d1e83fe6f", "418b521d1e83fe6f"],
    [["tan"], ["beb0c6f7a0b5ed8d"], "be52bd8646c1beee", "be52bd8646c1beee"],
    [["tan"], ["3ddb7cdfd9d7bdbb"], "3d7eb443a0930a1f", "3d7eb443a0930a1f"],
    [["tan"], ["41957529fc000000"], "bf91dfbd93a8cc4d", "bf91dfbd93a8cc4d"]
  ]),
  ...rowsOf("cssAsin", [
    [["asin"], ["3fefa29a736ec4fa"], "405455c144762ce7", "405455c144762ce7"],
    [["asin"], ["bfd76595ea5c99bc"], "c0357167e4880b47", "c0357167e4880b46"],
    [["asin"], ["bfd42cc554c7462c"], "c0325ff68dd3f774", "c0325ff68dd3f774"],
    [["asin"], ["3fe093dec1dff042"], "403f339a900987bf", "403f339a900987bf"],
    [["asin"], ["bfe5cd9017f7f5e6"], "c045796ea26c71d8", "c045796ea26c71d8"],
    [["asin"], ["3fe7c39e299ad1c0"], "4047fa59a8f8ea6b", "4047fa59a8f8ea6b"],
    [["asin"], ["3fee60e7f0cfd6bc"], "4051ebad896612fc", "4051ebad896612fc"],
    [["asin"], ["3fe4500fab497868"], "4043b39aaa35c126", "4043b39aaa35c127"],
    [["asin"], ["bfa857dcd50c0740"], "c005cd285bcff089", "c005cd285bcff089"],
    [["asin"], ["3fddc041335a34dc"], "403bb37c5ab5e9c8", "403bb37c5ab5e9c8"],
    [["asin"], ["3fc7fb977c5305b8"], "4025992077e4d35a", "4025992077e4d35a"],
    [["asin"], ["bfe2baa81318e152"], "c041e95cb963e647", "c041e95cb963e647"],
    [["asin"], ["3fe8c4747ddf8a98"], "40495b3bf657dd85", "40495b3bf657dd85"],
    [["asin"], ["3f7a237e3a5b2700"], "3fd76693a832631d", "3fd76693a832631c"],
    [["asin"], ["3feb789c400f8b58"], "404d92a18bf88157", "404d92a18bf88157"],
    [["asin"], ["3feffffe967dde5e"], "40567bbe9d2bfea9", "40567bbe9d2bfeaa"],
    [["asin"], ["bfefffffff84ba02"], "c0567fd83da6cc02", "c0567fd83da6cc02"],
    [["asin"], ["3feffffffecca32f"], "40567fc138114621", "40567fc138114622"],
    [["asin"], ["3feffffffffd03b7"], "40567ff9d0048314", "40567ff9d0048313"],
    [["asin"], ["bfefffffd067819f"], "c0567e74b7f524e0", "c0567e74b7f524e0"],
    [["asin"], ["bfeffffff918107d"], "c0567f696e4f1d0d", "c0567f696e4f1d0d"],
    [["asin"], ["3feffffffc9f7b5c"], "40567f96b599a028", "40567f96b599a027"],
    [["asin"], ["3feffeb6753dd1f1"], "40563efe11c6c196", "40563efe11c6c195"],
    [["asin"], ["3feffffffd608f88"], "40567fa3357e7437", "40567fa3357e7438"],
    [["asin"], ["3fefff867c52de41"], "405658867bc777ba", "405658867bc777bb"],
    [["asin"], ["3fefffd91c0b2a3d"], "405669ab0b71ae95", "405669ab0b71ae96"],
    [["asin"], ["3fef2b2177a8be52"], "40533a3b3fbd1a94", "40533a3b3fbd1a95"],
    [["asin"], ["3feffffe98348afc"], "40567bc132eaf5df", "40567bc132eaf5df"],
    [["asin"], ["3feffffffdaf8b43"], "40567fa8d658e7ab", "40567fa8d658e7ac"],
    [["asin"], ["bfeffffb50db4df3"], "c056783fec9756f9", "c056783fec9756fa"],
    [["asin"], ["3fe0000000000000"], "403e000000000001", "403e000000000001"],
    [["asin"], ["bfe0000000000000"], "c03e000000000001", "c03e000000000001"],
    [["asin"], ["3ff0000000000000"], "4056800000000000", "4056800000000000"],
    [["asin"], ["bff0000000000000"], "c056800000000000", "c056800000000000"],
    [["asin"], ["3ddb7cdfd9d7bdbb"], "3e389bbcd20626ed", "3e389bbcd20626ed"],
    [["asin"], ["3fe6a09e667f3bcd"], "4046800000000001", "4046800000000001"]
  ]),
  ...rowsOf("cssAcos", [
    [["acos"], ["bfc21e2d66303de8"], "405888c9bc5c5c13", "405888c9bc5c5c13"],
    [["acos"], ["bfec0b840223f802"], "4062e6c6e955a27f", "4062e6c6e955a27f"],
    [["acos"], ["bfdd13596c3d0a14"], "405d414c6aed537b", "405d414c6aed537b"],
    [["acos"], ["3fce4faf7bbb6280"], "405313517ac40701", "405313517ac40701"],
    [["acos"], ["3fe6d3e701431710"], "40463ec7cfb9a1a8", "40463ec7cfb9a1a8"],
    [["acos"], ["3fc6f21d3c1801b0"], "4053eb146fdafcf6", "4053eb146fdafcf6"],
    [["acos"], ["bfeb0e0c79513be6"], "40627718da5820f2", "40627718da5820f2"],
    [["acos"], ["3fe818aad1e915f8"], "404492f54683494f", "404492f54683494f"],
    [["acos"], ["bfe0eac3427820d2"], "405e7a8c0617f62b", "405e7a8c0617f62b"],
    [["acos"], ["bfcc0113e4ff83c0"], "4059a8cdb8dece71", "4059a8cdb8dece71"],
    [["acos"], ["3fe4ae690893f7f0"], "4048de66c99ab354", "4048de66c99ab354"],
    [["acos"], ["bfdd46a05fbeec5c"], "405d4e3155810196", "405d4e3155810196"],
    [["acos"], ["bfd863c3e098e2ec"], "405c19acb18dfc1e", "405c19acb18dfc1f"],
    [["acos"], ["bfd0e143087200f8"], "405a52ba5e434111", "405a52ba5e434111"],
    [["acos"], ["bfdd3cf63f7de0e0"], "405d4bc2bb88e537", "405d4bc2bb88e537"],
    [["acos"], ["bfeffffffffba4e8"], "40667ffc435c4710", "40667ffc435c4710"],
    [["acos"], ["3feffffffffc411c"], "3f3bb8e0046c7445", "3f3bb8e0046c7445"],
    [["acos"], ["bfefffacc9f1a37a"], "40666faac33472be", "40666faac33472bf"],
    [["acos"], ["3fefff430798e419"], "3fe89d0be681eabc", "3fe89d0be681eabc"],
    [["acos"], ["bfefff1b3fc933bc"], "406664eb5f2b5ba3", "406664eb5f2b5ba2"],
    [["acos"], ["3fefffeffa053835"], "3fccab3739b965f7", "3fccab3739b965f7"],
    [["acos"], ["bfeaa9acc6e4a35a"], "40624dc3bce3f60b", "40624dc3bce3f60a"],
    [["acos"], ["bfeffffffff841ec"], "40667ffb0494a1be", "40667ffb0494a1be"],
    [["acos"], ["3feffffbd38c0644"], "3fbd435b0923077e", "3fbd435b0923077e"],
    [["acos"], ["3fefffffffbffc14"], "3f5ca6bccbedccfe", "3f5ca6bccbedccfe"],
    [["acos"], ["3feffffd2b5e1925"], "3fb819616789b105", "3fb819616789b105"],
    [["acos"], ["3fef6e12dd27ead6"], "4025a950a5efe511", "4025a950a5efe511"],
    [["acos"], ["3feffffff8ff8b5a"], "3f82f3824c0e7f0d", "3f82f3824c0e7f0d"],
    [["acos"], ["bfed188b8afe5dfd"], "40636cd83551bf15", "40636cd83551bf15"],
    [["acos"], ["bfeffffffe5e31b8"], "40667fdb66db84d9", "40667fdb66db84d9"],
    [["acos"], ["3fe0000000000000"], "404e000000000001", "404e000000000001"],
    [["acos"], ["bff0000000000000"], "4066800000000000", "4066800000000000"],
    [["acos"], ["0000000000000000"], "4056800000000000", "4056800000000000"],
    [["acos"], ["3feffffde7210be9"], "3fb4be483b0fcd43", "3fb4be483b0fcd43"],
    [["acos"], ["bfe0000000000000"], "405e000000000001", "405e000000000001"],
    [["acos"], ["3fe6a09e667f3bcd"], "4046800000000000", "4046800000000000"]
  ]),
  ...rowsOf("cssAtan", [
    [["atan"], ["c06b631bf59bec99"], "c0566f43794b9a23", "c0566f43794b9a23"],
    [["atan"], ["bf592bc45e42af07"], "bfb688c177379e3c", "bfb688c177379e3c"],
    [["atan"], ["bf61221840ee91f7"], "bfbead42ce634dcd", "bfbead42ce634dcd"],
    [["atan"], ["c10c2110b552cc8b"], "c0567ffbed1dd08d", "c0567ffbed1dd08d"],
    [["atan"], ["4105c412198a7194"], "40567ffabc3ac1bd", "40567ffabc3ac1bd"],
    [["atan"], ["c000fc2ca2530945"], "c05031e2a3354f73", "c05031e2a3354f73"],
    [["atan"], ["c0bdd99fd912b626"], "c0567f8527b9435d", "c0567f8527b9435d"],
    [["atan"], ["3f817d7784f0ac1b"], "3fdf50adbee3b37c", "3fdf50adbee3b37e"],
    [["atan"], ["40f58f7df2260afd"], "40567ff55ec802c1", "40567ff55ec802c1"],
    [["atan"], ["3f8298a069fa253c"], "3fe0a5d1448ddd78", "3fe0a5d1448ddd78"],
    [["atan"], ["c02577893a85b401"], "c0552b5925a88ba9", "c0552b5925a88ba9"],
    [["atan"], ["40dae4a13fc80c9f"], "40567fdde976751a", "40567fdde976751a"],
    [["atan"], ["3fe37f256d7c6bfc"], "403f5a4c8b4d73ae", "403f5a4c8b4d73ae"],
    [["atan"], ["c1210aaaf353a77a"], "c0567ffe51a6c024", "c0567ffe51a6c024"],
    [["atan"], ["3f79d177db275e1b"], "3fd71d06778f0491", "3fd71d06778f0491"],
    [["atan"], ["40dfead141c08858"], "40567fe347209ea7", "40567fe347209ea7"],
    [["atan"], ["3f50e7f69dbd75c1"], "3fae452f9068fbc5", "3fae452f9068fbc5"],
    [["atan"], ["4005cd39c8698517"], "40517660ef3c166d", "40517660ef3c166d"],
    [["atan"], ["407e2de258dcedcb"], "40567867ebf7fe1e", "40567867ebf7fe1e"],
    [["atan"], ["40369582ede5f616"], "4055ddbcdac8dc48", "4055ddbcdac8dc48"],
    [["atan"], ["3f5d52b10f70a605"], "3fba405528eabae8", "3fba405528eabae8"],
    [["atan"], ["405605409c321e37"], "4056565ef6ef4c22", "4056565ef6ef4c21"],
    [["atan"], ["412c58e1d39dd88e"], "40567ffefd48d311", "40567ffefd48d311"],
    [["atan"], ["400d3285d9a66861"], "4052ab56b4c93dcb", "4052ab56b4c93dcb"],
    [["atan"], ["4102c3688e596e82"], "40567ff9e48dadb8", "40567ff9e48dadb8"],
    [["atan"], ["bfbcbae8e33ef000"], "c0199d05662fa406", "c0199d05662fa407"],
    [["atan"], ["4110dfcb1cbaeaf8"], "40567ffc9ac29ec2", "40567ffc9ac29ec2"],
    [["atan"], ["40c401bb5446565f"], "40567fa45b957936", "40567fa45b957936"],
    [["atan"], ["bf68889d33d764de"], "bfc5f6ae69bc6a0c", "bfc5f6ae69bc6a0c"],
    [["atan"], ["c0ee2656b0ae09ac"], "c0567ff0cc096e19", "c0567ff0cc096e19"],
    [["atan"], ["3ff0000000000000"], "4046800000000000", "4046800000000000"],
    [["atan"], ["bff0000000000000"], "c046800000000000", "c046800000000000"],
    [["atan"], ["4202a05f20000000"], "40567ffffff9d911", "40567ffffff9d911"],
    [["atan"], ["3ddb7cdfd9d7bdbb"], "3e389bbcd20626ed", "3e389bbcd20626ed"],
    [["atan"], ["3ffbb67ae8584caa"], "404dffffffffffff", "404dffffffffffff"],
    [["atan"], ["7e37e43c8800759c"], "4056800000000000", "4056800000000000"]
  ]),
  ...rowsOf("cssAtan2", [
    [["atan2"], ["c0256ceebfa099bc", "c0881a9f0015ffbb"], "c0666689823421fa", "c0666689823421fa"],
    [["atan2"], ["3fa1805cf28d263e", "bff2c35a73aecb0a"], "40664a9273211525", "40664a9273211525"],
    [["atan2"], ["bf86a0a387002a1e", "c02c3f16673491d9"], "c0667e90d08c0e5c", "c0667e90d08c0e5b"],
    [["atan2"], ["3f75e28b188e9019", "bf7c7fc85053e0ec"], "4061cf523bc54c7b", "4061cf523bc54c7b"],
    [["atan2"], ["407191dbbb5a5998", "c06118f84157521a"], "405cfc878a0d8f6d", "405cfc878a0d8f6c"],
    [["atan2"], ["c083d770a0241001", "c069fd7d3f33571d"], "c05b08752c6438f7", "c05b08752c6438f7"],
    [["atan2"], ["3f516a851e41f1ea", "3fa09bc2f7d276a5"], "3ffe07bf01542a65", "3ffe07bf01542a65"],
    [["atan2"], ["40207928e96ccf1d", "3fac5b846c6206a7"], "40566757c1a8f215", "40566757c1a8f216"],
    [["atan2"], ["c059353757b8cdef", "3fc0996a5a8f2f39"], "c0567b48abfa4ac5", "c0567b48abfa4ac6"],
    [["atan2"], ["bf5d976ac44ee994", "404142c86fc99dc9"], "bf688e76f89aa9b4", "bf688e76f89aa9b4"],
    [["atan2"], ["4007b4683e8caf60", "3fd8f44d617884e8"], "4054a03a44038de2", "4054a03a44038de2"],
    [["atan2"], ["3fc63df62c29c545", "c04b91b4c4d78fe9"], "40667a38d0f39e0b", "40667a38d0f39e0b"],
    [["atan2"], ["bfc540647dd5fa99", "40726522c6c15c3b"], "bfa08c58f6724b59", "bfa08c58f6724b59"],
    [["atan2"], ["40012baed87dff70", "4011811b6d10c26a"], "403a2061c4127b2c", "403a2061c4127b2b"],
    [["atan2"], ["405c2758b3dcd6e2", "405a3d658032b451"], "404781f08af4a2c8", "404781f08af4a2c8"],
    [["atan2"], ["3f80901598a0edcc", "c0556cc7ce03c95e"], "40667fd3b4eb5ccf", "40667fd3b4eb5ccf"],
    [["atan2"], ["bfa72d0b90ff5749", "3f68a39424ad9898"], "c0558cb4f9ba071a", "c0558cb4f9ba071b"],
    [["atan2"], ["40632cc575524fb1", "3f7d1e77ee8fb09e"], "40567fd47ec9bebd", "40567fd47ec9bebd"],
    [["atan2"], ["3fb8803d40d2cc9c", "c0555f25136e715e"], "40667df284eaf5d4", "40667df284eaf5d4"],
    [["atan2"], ["3fa3640d4e1b6ee7", "bf5126da45ad7649"], "4056e55578048b6b", "4056e55578048b6b"],
    [["atan2"], ["4035549673dd8db4", "bf76652b8f735a6b"], "405680f09f9e65ff", "405680f09f9e6600"],
    [["atan2"], ["c040b41fffd013c3", "4052404897b49a01"], "c03896ceb15724c2", "c03896ceb15724c2"],
    [["atan2"], ["401f8a1a42a9a001", "bf549fe1476fe2fe"], "40568095de845840", "40568095de845840"],
    [["atan2"], ["c025d95034d21b7a", "c019e8ad634e35b7"], "c05e2a81ef861d29", "c05e2a81ef861d29"],
    [["atan2"], ["400d865dc67bc70e", "bf93c72ff9b6d427"], "40569330c01d22d0", "40569330c01d22d0"],
    [["atan2"], ["3fe53550d5433bf8", "4021f99f70863ea3"], "4010deaed8bc35e9", "4010deaed8bc35e9"],
    [["atan2"], ["3fcbea099649a666", "bfc9a80cb339da8d"], "406092c5f7145b33", "406092c5f7145b33"],
    [["atan2"], ["3f6e205d3f0ba25d", "40175a9c2fa9694a"], "3fa27a500c408691", "3fa27a500c408691"],
    [["atan2"], ["bf8a892ba1501ebc", "c020bfcda8ac4d07"], "c0667d29cf817a3d", "c0667d29cf817a3c"],
    [["atan2"], ["4020bf8419f446b6", "c038073871900da6"], "4064192786e58938", "4064192786e58937"],
    [["atan2"], ["3ff0000000000000", "3ff0000000000000"], "4046800000000000", "4046800000000000"],
    [["atan2"], ["3ff0000000000000", "bff0000000000000"], "4060e00000000000", "4060e00000000000"],
    [["atan2"], ["bff0000000000000", "bff0000000000000"], "c060e00000000000", "c060e00000000000"],
    [["atan2"], ["0000000000000000", "bff0000000000000"], "4066800000000000", "4066800000000000"],
    [["atan2"], ["3ff0000000000000", "01a56e1fc2f8f359"], "4056800000000000", "4056800000000000"],
    [["atan2"], ["4008000000000000", "4010000000000000"], "40426f58ce59e23c", "40426f58ce59e23c"]
  ]),
  ...rowsOf("cssSin", [
    [["cos"], ["c07b95a625d2fdcf"], "bfefa2e2d3c123ed", "bfefa2e2d3c123ee"],
    [["sin"], ["406132e8dae0a5dc"], "3fe594d7e17176e6", "3fe594d7e17176e6"],
    [["cos"], ["407a85eb9d417d70"], "3fecd9f58868d289", "3fecd9f58868d28a"],
    [["sin"], ["c063fce35adb71e8"], "bfd5fdc7f3fc56e6", "bfd5fdc7f3fc56e6"],
    [["cos"], ["4072fbc386d603e8"], "bfea9c92546212ca", "bfea9c92546212ca"],
    [["sin"], ["c073f2c90a15a299"], "3fe4eba05142aeb7", "3fe4eba05142aeb8"],
    [["sin"], ["40d37f986d0f7500"], "3fce23554142e50e", "3fce23554142e50e"],
    [["sin"], ["c11f3f2408f177c1"], "bfdb0e70e24961b6", "bfdb0e70e24961b5"],
    [["sin"], ["4093ab0fb424df0d"], "3f96107e3306ccd7", "3f96107e3306ccd7"],
    [["sin"], ["4184105892a4e966"], "3fe1bda775b640a4", "3fe1bda775b640a4"],
    [["cos"], ["41436c5b69abe308"], "bfeea14dea48fd10", "bfeea14dea48fd10"],
    [["cos"], ["c170b54527bea712"], "3fec205ba179fc0c", "3fec205ba179fc0c"],
    [["sin"], ["3feb0697482e715e"], "3f8e2fdc43c9c02f", "3f8e2fdc43c9c02e"],
    [["sin"], ["3fc21cf2144725b8"], "3f643b8340d3fb01", "3f643b8340d3fb01"],
    [["sin"], ["bf7d8ae72010b657"], "bf207febf8aa3eb0", "bf207febf8aa3eb0"],
    [["sin"], ["3f871ecbf8064249"], "3f29d35c00d55a88", "3f29d35c00d55a88"],
    [["sin"], ["bf3bb19d83c8409f"], "bedeef2d216678f0", "bedeef2d216678f0"],
    [["sin"], ["bfaa99846b11daa6"], "bf4db64d80878481", "bf4db64d80878481"],
    [["sin"], ["c2098b04d2352a0a"], "3fe5adc1f752db82", "3fe5adc1f752db82"],
    [["sin"], ["423524299443a87f"], "bfef185819388c1d", "bfef185819388c1c"],
    [["sin"], ["4255bc6918cb973c"], "3fbc5f36079651d0", "3fbc5f36079651d0"],
    [["sin"], ["c257d6cacb1d2dc8"], "bfd0df112820ce92", "bfd0df112820ce92"],
    [["sin"], ["c25ea2050bfec3f2"], "bfe8e3ec3cf86aa8", "bfe8e3ec3cf86aa7"],
    [["sin"], ["42570720c50bfead"], "3fecc19f9da723da", "3fecc19f9da723da"],
    [["sin"], ["403e000000000000"], "3fdfffffffffffff", "3fdfffffffffffff"],
    [["cos"], ["404e000000000000"], "3febb67ae8584cab", "3febb67ae8584cab"],
    [["sin"], ["3ddb7cdfd9d7bdbb"], "3d7eb443a0930a1f", "3d7eb443a0930a1f"],
    [["sin"], ["4197d78400000000"], "bfef838b8c811c18", "bfef838b8c811c18"],
    [["sin"], ["419d6f3456000000"], "bfc52047aaba33db", "bfc52047aaba33db"],
    [["sin"], ["c1cdcd6500000000"], "3fef838b8c811c18", "3fef838b8c811c18"]
  ]),
  ...rowsOf("cssCos", [
    [["cos"], ["c074afbd011f096c"], "3febfbc025ef55b3", "3febfbc025ef55b4"],
    [["sin"], ["405ba3a6d8e1bad0"], "bfd67913e97e95b2", "bfd67913e97e95b2"],
    [["cos"], ["4078450e5fc05500"], "3fec2bc8f785afdf", "3fec2bc8f785afde"],
    [["cos"], ["407797cb13bdacd0"], "3fee8567921718a6", "3fee8567921718a6"],
    [["cos"], ["4066618f2d1c2550"], "bfeffedef6591941", "bfeffedef6591941"],
    [["cos"], ["c080cbd84f29d8ae"], "bfeff814ea0dd501", "bfeff814ea0dd501"],
    [["cos"], ["c0cb64e611d9ebab"], "3fef059b15c7933d", "3fef059b15c7933e"],
    [["sin"], ["4153d0d12aba7b9f"], "bfe233bb79525a47", "bfe233bb79525a48"],
    [["cos"], ["418fd0bcb7267763"], "3fefc4c65f955a03", "3fefc4c65f955a04"],
    [["cos"], ["c11406bda0743d60"], "bfec18e50454ba94", "bfec18e50454ba94"],
    [["cos"], ["41887ccb63bf4912"], "3fea0a9c17c02f1e", "3fea0a9c17c02f1e"],
    [["cos"], ["40ffdc01be1e6bd9"], "bfefed1dc04e5e38", "bfefed1dc04e5e38"],
    [["cos"], ["3fbf54204ab657ef"], "3feffffb37646de4", "3feffffb37646de4"],
    [["cos"], ["beea0a09c2af7537"], "3fefffffffffff2d", "3fefffffffffff2d"],
    [["cos"], ["bee17f57a9fd379d"], "3fefffffffffffa1", "3fefffffffffffa1"],
    [["cos"], ["bf447009abfb0482"], "3feffffffff7db55", "3feffffffff7db55"],
    [["cos"], ["bf0a60a47a49b325"], "3feffffffffff26f", "3feffffffffff26f"],
    [["cos"], ["bf29334794651d8d"], "3fefffffffff39e8", "3fefffffffff39e8"],
    [["cos"], ["c25825f73516c206"], "3fea33e654a05fac", "3fea33e654a05fac"],
    [["cos"], ["42674dd015ae7044"], "3fe37bea46edf5e5", "3fe37bea46edf5e4"],
    [["cos"], ["c2554471df5a15cd"], "3fe8a2a185344aa3", "3fe8a2a185344aa2"],
    [["cos"], ["c25a929bc5bcc926"], "bfeb635dced27549", "bfeb635dced27549"],
    [["cos"], ["426a1af4aad2436e"], "3fef80deb963e989", "3fef80deb963e988"],
    [["cos"], ["426a98b759ef86fe"], "3fefee2a206ccdfc", "3fefee2a206ccdfb"],
    [["cos"], ["403e000000000000"], "3febb67ae8584cab", "3febb67ae8584cab"],
    [["sin"], ["404e000000000000"], "3fdfffffffffffff", "3fdfffffffffffff"],
    [["cos"], ["3ddb7cdfd9d7bdbb"], "3ff0000000000000", "3ff0000000000000"],
    [["cos"], ["4197d78400000000"], "3fc63a1a7e0b737c", "3fc63a1a7e0b737c"],
    [["cos"], ["419d6f3456000000"], "bfef8fa6d263c772", "bfef8fa6d263c772"],
    [["cos"], ["c1cdcd6500000000"], "3fc63a1a7e0b737c", "3fc63a1a7e0b737c"]
  ]),
  ...rowsOf("matrixRotateA", [
    [["sin"], ["c0703c6d87da626b"], "bfc6b7cdddedfcb5", "bfc6b7cdddedfcb6"],
    [["sin"], ["4052eba824e23698"], "3fcfa78ff6391093", "3fcfa78ff6391094"],
    [["cos"], ["4073d1ef502c3018"], "3fe77307182654e6", "3fe77307182654e6"],
    [["sin"], ["405023ac4fbc6f58"], "3fdb7ead6e825212", "3fdb7ead6e825212"],
    [["sin"], ["c10132665c2845f3"], "bfdcd9e6ac6babf4", "bfdcd9e6ac6babf5"],
    [["cos"], ["c0d3a701a8d40f7b"], "3fe9e5a54965ce8c", "3fe9e5a54965ce8c"],
    [["sin"], ["409a22a4abdd9940"], "bfe368b67e4a532c", "bfe368b67e4a532c"],
    [["sin"], ["c0cd6ab8146fd27c"], "3fe0b0c3341ca317", "3fe0b0c3341ca318"],
    [["cos"], ["bf15798f24d39822"], "3fefffffffffdc09", "3fefffffffffdc09"],
    [["cos"], ["bf0f3ac363f154ef"], "3fefffffffffecfd", "3fefffffffffecfd"],
    [["cos"], ["3f6b93ab619ff65f"], "3fefffffff12c8c5", "3fefffffff12c8c6"],
    [["cos"], ["3f7c79c37f743180"], "3feffffffc0c46e5", "3feffffffc0c46e5"],
    [["cos"], ["c25f4a86522a996d"], "bfeefebae3d98071", "bfeefebae3d98072"],
    [["cos"], ["426143464c886c05"], "bfefa35ebde17028", "bfefa35ebde17028"],
    [["cos"], ["c26b96daefd6a835"], "3fe43fd69e26f27e", "3fe43fd69e26f27e"],
    [["cos"], ["424a3e09c5005815"], "3fd481b6021c204e", "3fd481b6021c204e"],
    [["cos"], ["403e000000000000"], "3febb67ae8584cab", "3febb67ae8584cab"],
    [["cos"], ["3ff0000000000000"], "3feffec097f5af8a", "3feffec097f5af8a"],
    [["sin"], ["c0536ccccccccccd"], "3fcb4494670d7988", "3fcb4494670d7988"],
    [["cos"], ["4197d78400000000"], "3fc63a1a7e0b737c", "3fc63a1a7e0b737c"]
  ]),
  ...rowsOf("matrixRotateB", [
    [["cos"], ["407e4b8b6080ca74"], "3fea4d40549bdfca", "3fea4d40549bdfcb"],
    [["cos"], ["407380694f9f7ef4"], "bfe7c561cd707310", "bfe7c561cd707310"],
    [["cos"], ["c060b8f87fa37334"], "bfe71a9b06e3dd93", "bfe71a9b06e3dd94"],
    [["sin"], ["4078dec20c5e68f8"], "3fe3aabf94600bf5", "3fe3aabf94600bf5"],
    [["sin"], ["c0b0c9ce78be0a85"], "3fd82cd088375943", "3fd82cd088375944"],
    [["cos"], ["c11c0d574b85ecc5"], "3fed317ac12fe120", "3fed317ac12fe120"],
    [["cos"], ["414040a19b24f4c3"], "3feac5d419f2f664", "3feac5d419f2f664"],
    [["sin"], ["40c854a2b145a54e"], "bfe360f645f8018d", "bfe360f645f8018c"],
    [["sin"], ["3fca53c4e91e00ad"], "3f6d6860d607ddbc", "3f6d6860d607ddbc"],
    [["sin"], ["bf7d0d1a66dde755"], "bf2039a975f7d63d", "bf2039a975f7d63d"],
    [["sin"], ["bec2c50a9d22caf5"], "be64f7486736949a", "be64f7486736949a"],
    [["sin"], ["bfdfb72cf94de414"], "bf81b68bee497ab5", "bf81b68bee497ab5"],
    [["sin"], ["c2689a9faca50357"], "3fe9408f853adb36", "3fe9408f853adb36"],
    [["sin"], ["c23af6d33cb2a62f"], "3fcd8e90d96552bf", "3fcd8e90d96552c0"],
    [["sin"], ["c24e831024fed706"], "3fed2907e40ad123", "3fed2907e40ad122"],
    [["sin"], ["c26b97b0c7a776f7"], "bfea9df7b1ec2e84", "bfea9df7b1ec2e84"],
    [["sin"], ["403e000000000000"], "3fdfffffffffffff", "3fdfffffffffffff"],
    [["sin"], ["3ff0000000000000"], "3f91df0b2b89dd1e", "3f91df0b2b89dd1e"],
    [["cos"], ["c0536ccccccccccd"], "bfef43f5149cd4eb", "bfef43f5149cd4eb"],
    [["sin"], ["4197d78400000000"], "bfef838b8c811c18", "bfef838b8c811c18"]
  ]),
  ...rowsOf("matrixSkewXC", [
    [["tan"], ["c0594c04d0cd3300"], "4014395dcf2beeda", "4014395dcf2beed9"],
    [["tan"], ["c0448c49b158ec90"], "bfebe95469a2e868", "bfebe95469a2e868"],
    [["tan"], ["407b945cbb89589c"], "401a0e9083f23968", "401a0e9083f23967"],
    [["tan"], ["40731355a835ac18"], "bff6aca3fe4d4ae7", "bff6aca3fe4d4ae6"],
    [["tan"], ["408127bc188d1218"], "3fc4328149f60c70", "3fc4328149f60c71"],
    [["tan"], ["4074f717d7c44170"], "bfdd3e3397ea0994", "bfdd3e3397ea0995"],
    [["tan"], ["40285d43543d8d40"], "3fcba20287351827", "3fcba20287351826"],
    [["tan"], ["c08410b8d1c80c2d"], "4012ac812e5d47be", "4012ac812e5d47bd"],
    [["tan"], ["bef891159a8c7e43"], "be9b70f98549a5cf", "be9b70f98549a5cf"],
    [["tan"], ["bfa2940ba85b096b"], "bf44c08df81507d8", "bf44c08df81507d8"],
    [["tan"], ["3fa0986b06ec8285"], "3f4289876f6a2ef7", "3f4289876f6a2ef7"],
    [["tan"], ["3fb597e5c8b18bef"], "3f581eb9afd020bc", "3f581eb9afd020bc"],
    [["tan"], ["bf9a2e41c5ec90f5"], "bf3d3e7e4b8de853", "bf3d3e7e4b8de853"],
    [["tan"], ["3f61f8352675016f"], "3f04127b3204d9eb", "3f04127b3204d9eb"],
    [["tan"], ["bf9f6a16b28a2819"], "bf418b8cd092aa16", "bf418b8cd092aa16"],
    [["tan"], ["3f600ca1c7c429d7"], "3f01ed62cd453b15", "3f01ed62cd453b15"],
    [["tan"], ["422ea3432f6f7c7e"], "c0040f2341f20952", "c0040f2341f20952"],
    [["tan"], ["c2559bdae348ea5f"], "c00f4c7271f91fa0", "c00f4c7271f91fa0"],
    [["tan"], ["42822af7997c12a2"], "c065c374145d87f1", "c065c374145d87f1"],
    [["tan"], ["42899e3e6e2e433b"], "bffb4460960f2082", "bffb4460960f2082"],
    [["tan"], ["41a6adfe49b4ba99"], "bfe356e7236f31bd", "bfe356e7236f31be"],
    [["tan"], ["c1ea7c3c92468eef"], "407178fb04a80cd4", "407178fb04a80cd4"],
    [["tan"], ["42e340fb8db6d42e"], "3ff590820f562252", "3ff590820f562252"],
    [["tan"], ["42b28ee5bfed892f"], "40050a785ee5d717", "40050a785ee5d718"],
    [["tan"], ["3ff0000000000000"], "3f91dfbd9410a422", "3f91dfbd9410a422"],
    [["tan"], ["403e000000000000"], "3fe279a74590331c", "3fe279a74590331c"],
    [["tan"], ["4056400000000000"], "404ca51d76749a49", "404ca51d76749a49"],
    [["tan"], ["c04e000000000000"], "bffbb67ae8584ca8", "bffbb67ae8584ca8"],
    [["tan"], ["430c6bf526340000"], "c016cc4eb290893e", "c016cc4eb290893e"]
  ]),
  ...rowsOf("matrixRotateFromVectorA", [
    [["sin", "atan2"], ["3fb19542a5e312ef", "402b237ed32e1186"], "3f74bb80c13841dd", "3f74bb80c13841dc"],
    [["sin", "atan2"], ["3f8b9fe8a9a97a7e", "c07dcfe9458e0000"], "3efda6e67a598d67", "3efda6e67a598d68"],
    [["sin", "atan2"], ["4041c093c93701e2", "c07316c2d677e30e"], "3fbd8f6a604ed81f", "3fbd8f6a604ed820"],
    [["cos", "atan2"], ["c08b05f813599815", "3fada682292fa8ea"], "bfeffffffecbce48", "bfeffffffecbce48"],
    [["cos", "atan2"], ["bf9ab2068b8586c6", "3f6e4a510fa1d13d"], "bfefaed341d21d32", "bfefaed341d21d32"],
    [["cos", "atan2"], ["400a82c017ba7d07", "3fdad42310fd0930"], "3fefbf3b6b43a310", "3fefbf3b6b43a310"],
    [["cos", "atan2"], ["bf6a571c965edf35", "bf67260ed8c48ff0"], "bfe809690170f157", "bfe809690170f157"],
    [["sin", "atan2"], ["3f5c465841632064", "3fd26886343abdc1"], "3f7893432b8b41ca", "3f7893432b8b41ca"],
    [["cos", "atan2"], ["c05867a7027a35b3", "3fae38a789709ad5"], "bfefffff9ddbc8eb", "bfefffff9ddbc8eb"],
    [["sin", "atan2"], ["c0117d933c1bd372", "405db04c2632259e"], "bfa2d6e5c4701dfd", "bfa2d6e5c4701e20"],
    [["sin", "atan2"], ["3f9e863ee8f065e3", "bfb48ad5d2992b13"], "3fd64967f762ddac", "3fd64967f762ddac"],
    [["cos", "atan2"], ["c08306e4cb3ab704", "c05bc4f1b08fcddc"], "bfef7afcac213ccd", "bfef7afcac213ccc"],
    [["sin", "atan2"], ["3ff0000000000000", "4000000000000000"], "3fdc9f25c5bfedd9", "3fdc9f25c5bfedd9"],
    [["sin", "atan2"], ["4008000000000000", "c010000000000000"], "3fe3333333333333", "3fe3333333333333"],
    [["sin", "atan2"], ["bfd3333333333333", "3fe6666666666666"], "bfd935f94a2a4a4e", "bfd935f94a2a4a4e"],
    [["cos", "atan2"], ["4029000000000000", "3f847ae147ae147b"], "3fefffff54338e56", "3fefffff54338e56"],
    [["sin", "atan2"], ["c014000000000000", "c016000000000000"], "bfe586891863f080", "bfe586891863f080"],
    [["sin", "atan2"], ["3f50624dd2f1a9fc", "408f400000000000"], "3eb0c6f7a0b5a196", "3eb0c6f7a0b5a196"]
  ]),
  ...rowsOf("matrixRotateFromVectorB", [
    [["sin", "atan2"], ["408f167228d9a1d6", "c084c99b9d3756a0"], "bfe1c9907bada437", "bfe1c9907bada436"],
    [["sin", "atan2"], ["c000998272a349fe", "3ff4f6911274b22f"], "3fe115c049c1953c", "3fe115c049c1953c"],
    [["sin", "atan2"], ["c030fb53325c9d30", "bf739fc057be4c89"], "bf327d522d3209de", "bf327d522d31e61f"],
    [["cos", "atan2"], ["3f6953635902666f", "402849be8aabf67b"], "3fefffffee9a886d", "3fefffffee9a886d"],
    [["sin", "atan2"], ["3fc0f7d0014aa6ec", "bf50a2ad6904ab0f"], "bf7f5f353f0335d6", "bf7f5f353f0335d6"],
    [["cos", "atan2"], ["3fbc94dfc9e6e6e8", "c045d7f845148798"], "bfeffff926d94c7b", "bfeffff926d94c7b"],
    [["cos", "atan2"], ["c0534ac6fa973d6e", "c06722908510c0c8"], "bfed8918b6216773", "bfed8918b6216772"],
    [["sin", "atan2"], ["c082387d35823e6d", "bfc6b2e68881b417"], "bf33eeb0f1e9664c", "bf33eeb0f1e9664c"],
    [["sin", "atan2"], ["c0707672c4a7dc25", "bfc279b4358751e2"], "bf41f4c605dc7c19", "bf41f4c605dc7c19"],
    [["cos", "atan2"], ["40317e7fa9bea274", "4055c6647a551584"], "3fef5f9961b117cc", "3fef5f9961b117cc"],
    [["sin", "atan2"], ["c050e4f9d678ceeb", "bf71c3b5797b3f42"], "bf10d2f0dc5211b1", "bf10d2f0dc5211b1"],
    [["cos", "atan2"], ["3f8ef143cbd463c1", "c010276ccc2e2c7c"], "bfeffff152f96a4f", "bfeffff152f96a4f"],
    [["cos", "atan2"], ["3ff0000000000000", "4000000000000000"], "3fec9f25c5bfedd9", "3fec9f25c5bfedd9"],
    [["cos", "atan2"], ["4008000000000000", "c010000000000000"], "bfe999999999999a", "bfe999999999999a"],
    [["cos", "atan2"], ["bfd3333333333333", "3fe6666666666666"], "3fed69a2d686ac01", "3fed69a2d686ac01"],
    [["sin", "atan2"], ["4029000000000000", "3f847ae147ae147b"], "3f4a36e25e5f7b90", "3f4a36e25e5f7b90"],
    [["cos", "atan2"], ["c014000000000000", "c016000000000000"], "bfe7ad96ce07888a", "bfe7ad96ce07888a"],
    [["cos", "atan2"], ["3f50624dd2f1a9fc", "408f400000000000"], "3fefffffffffee68", "3fefffffffffee68"]
  ]),
  ...rowsOf("canvasRotateA", [
    [["cos"], ["c01f843de9e17fa8"], "bf99c30e65a3a0ee", "bf99c30e65a3a0ed"],
    [["cos"], ["c0115fdbd7db72dd"], "bfd712050f7e4440", "bfd712050f7e4440"],
    [["cos"], ["4017a0b4d0a6cce0"], "3fedc2f9a96004fe", "3fedc2f9a96004fd"],
    [["cos"], ["c01005fe05912a88"], "bfe4c646ff53fcac", "bfe4c646ff53fcac"],
    [["cos"], ["4022112f37b32dc8"], "bfed95110ae43143", "bfed95110ae43143"],
    [["cos"], ["c00acaf46642d56c"], "bfef504347cb6915", "bfef504347cb6914"],
    [["cos"], ["401a24c2b9bef7b0"], "3feefbcd1fd0770c", "3feefbcd1fd0770c"],
    [["cos"], ["c005dd79bffd8d8e"], "bfed5e1af07596c4", "bfed5e1af07596c4"],
    [["cos"], ["4010d8a8e029a31c"], "bfdeba833d8efded", "bfdeba833d8efdee"],
    [["cos"], ["40204e6db2b50560"], "bfd2dd43c98e19a2", "bfd2dd43c98e19a2"],
    [["cos"], ["c10ce9b84a6d6ba2"], "bfe2d636f43560a4", "bfe2d636f43560a4"],
    [["cos"], ["4171229662045120"], "bfeb4026bd267311", "bfeb4026bd267310"],
    [["cos"], ["4230b60f9504e23d"], "bfeb5e2cc0f63547", "bfeb5e2cc0f63546"],
    [["cos"], ["405e43ea47d5ebe0"], "bfbc1120c73bd762", "bfbc1120c73bd763"],
    [["cos"], ["c1834bc2288a5799"], "bfdd38e3a80a14de", "bfdd38e3a80a14de"],
    [["cos"], ["c20f72ae224ca03d"], "bfeffc73063395a9", "bfeffc73063395a9"],
    [["cos"], ["40f613343c0c36fd"], "bfddcc32c07b0206", "bfddcc32c07b0206"],
    [["cos"], ["c0c9461270f9ee07"], "bfefe84f9b6653ec", "bfefe84f9b6653ec"],
    [["cos"], ["43c8038325a5fa32"], "3fa6d7fa8a656340", "3fa6d7fa8a656340"],
    [["cos"], ["c087594c2d33c5a5"], "3feb7f8e8c690bd5", "3feb7f8e8c690bd5"],
    [["cos"], ["400921fb54442d18"], "bff0000000000000", "bff0000000000000"],
    [["cos"], ["3ff921fb54442d18"], "3c91a62633145c07", "3c91a62633145c07"],
    [["cos"], ["3ff0000000000000"], "3fe14a280fb5068c", "3fe14a280fb5068c"],
    [["cos"], ["4480f0cf064dd592"], "3fe0be2cef01c8f4", "3fe0be2cef01c8f4"],
    [["cos"], ["43e0000000000000"], "3f882aa375b3c33e", "3f882aa375b3c33e"],
    [["cos"], ["fe37e43c8800759c"], "bfe2699022adc4c1", "bfe2699022adc4c1"]
  ]),
  ...rowsOf("canvasRotateB", [
    [["sin"], ["40066bbcb390a934"], "3fd54832803e917c", "3fd54832803e917c"],
    [["sin"], ["c016204579c72f82"], "3fe5d9fd12df2d2e", "3fe5d9fd12df2d2e"],
    [["sin"], ["c00d8f2fe9b6be2e"], "3fe0d10985b56ece", "3fe0d10985b56ece"],
    [["sin"], ["c00ff4d991f7b53c"], "3fe81a7b4306f8d6", "3fe81a7b4306f8d6"],
    [["sin"], ["3fd71388a2f7d6e0"], "3fd6945baba1105e", "3fd6945baba1105e"],
    [["sin"], ["c010bb611930838a"], "3feb9e97e1be47cf", "3feb9e97e1be47d0"],
    [["sin"], ["400a5680fe071d78"], "bfc335b440bb3ed5", "bfc335b440bb3ed6"],
    [["sin"], ["c0151bed339bf405"], "3feb0761f78d3d02", "3feb0761f78d3d03"],
    [["sin"], ["3fd3fe87a38d31e0"], "3fd3abac73fd3815", "3fd3abac73fd3816"],
    [["sin"], ["c0193040a0f46132"], "bf8c8a5cd4736d12", "bf8c8a5cd4736d12"],
    [["sin"], ["4342a02ca0eae5c5"], "bfe12fc6f985b702", "bfe12fc6f985b702"],
    [["sin"], ["c0e1638a2e1332db"], "3fe66b12e0d051a3", "3fe66b12e0d051a4"],
    [["sin"], ["43a9b8d2100a640a"], "3fd60f0b8cae740c", "3fd60f0b8cae740c"],
    [["sin"], ["c41621057265f8e1"], "3fda00e93a963a6a", "3fda00e93a963a6a"],
    [["sin"], ["c2446ec251a6bcb5"], "bfe364a93f310cc1", "bfe364a93f310cc0"],
    [["sin"], ["c430a3d4923e3294"], "bfdfae1ea1f1a7e2", "bfdfae1ea1f1a7e2"],
    [["sin"], ["c3dd5f0c04a3877f"], "bfe9fa709c122e51", "bfe9fa709c122e50"],
    [["sin"], ["c3e979ce20c8adad"], "3fd9fb2e7f919000", "3fd9fb2e7f919000"],
    [["sin"], ["4080749cd4b4a11b"], "bfedf36ba0cbf9a5", "bfedf36ba0cbf9a6"],
    [["sin"], ["444081858801bccd"], "3fecfc75c12d385d", "3fecfc75c12d385c"],
    [["sin"], ["400921fb54442d18"], "3ca1a62633145c07", "3ca1a62633145c07"],
    [["sin"], ["3ff921fb54442d18"], "3ff0000000000000", "3ff0000000000000"],
    [["sin"], ["3ff0000000000000"], "3feaed548f090cee", "3feaed548f090cee"],
    [["sin"], ["4480f0cf064dd592"], "bfeb453ab76bf397", "bfeb453ab76bf397"],
    [["sin"], ["43e0000000000000"], "3fefff6dfd42dc54", "3fefff6dfd42dc54"],
    [["sin"], ["fe37e43c8800759c"], "3fea2c16b010e385", "3fea2c16b010e385"]
  ]),
  ...rowsOf("mathPow", [
    [["pow"], ["3f675121f62b97ca", "c0134a89269205ac"], "427b910ed4bb56b5", "427b910ed4bb56b5"],
    [["pow"], ["401620e429a52e17", "4003fb3acedca240"], "4051ec956b45262b", "4051ec956b45262b"],
    [["pow"], ["3fda6606b57ab22d", "c02c2977e86d6cba"], "410fc7cfad42fcfb", "410fc7cfad42fcfb"],
    [["pow"], ["3f864607ad494f84", "401ab057e8e4dc38"], "3d364c8a37d0a9e7", "3d364c8a37d0a9e6"],
    [["pow"], ["4063f95d60ad4f63", "c02ceb77c0e36918"], "3951c95eb8349582", "3951c95eb8349582"],
    [["pow"], ["3fd6ad061434145f", "c02d71e45a335dda"], "41506dfe3de2c253", "41506dfe3de2c253"],
    [["pow"], ["3fa98e30a35ce360", "c01e7664d9e09796"], "41fe8de6906397cf", "41fe8de6906397ce"],
    [["pow"], ["3f66be57a9f6ccb5", "c02d9f773ad536a8"], "47cba08a9b50228c", "47cba08a9b50228c"],
    [["pow"], ["40575f2de36c0db8", "c0257317ce8f5ba1"], "3b8ba0b5e3eb8264", "3b8ba0b5e3eb8264"],
    [["pow"], ["40760a6e3416e92a", "c013d9ad99bc46b4"], "3d501193f0dc3854", "3d501193f0dc3854"],
    [["pow"], ["4039d991241089d5", "3fe1d4b35d7e7b80"], "40187f13c8ffff03", "40187f13c8ffff04"],
    [["pow"], ["3ff0ea9d1b73ace9", "402f1b549461d154"], "400306547c7917e8", "400306547c7917e8"],
    [["pow"], ["3fde9cfa79dc74e5", "c017094add903d3a"], "4051797ccf6fccf2", "4051797ccf6fccf2"],
    [["pow"], ["4064653a49cdad7f", "4015fc1cbfb19850"], "427515657b09d62c", "427515657b09d62c"],
    [["pow"], ["3ff774971b325123", "bff0c4909e9795e0"], "3fe56e7c9d6be0ba", "3fe56e7c9d6be0ba"],
    [["pow"], ["3fefffff9233670f", "c17d2b8f5b30bafe"], "40804751bcb051f1", "40804751bcb051f1"],
    [["pow"], ["3feffffded4d56a1", "c0e763cf805d81ab"], "3ff0c69e33f3d9ac", "3ff0c69e33f3d9ad"],
    [["pow"], ["3fefffff68bc306f", "40be7dec79fdd350"], "3fefee00b72b079f", "3fefee00b72b079e"],
    [["pow"], ["3ff000297e91a169", "41214aba56e86cc7"], "41f45da2154b74dc", "41f45da2154b74dd"],
    [["pow"], ["3feffffffc28b276", "c0eb5892785cb327"], "3ff001a43b186773", "3ff001a43b186773"],
    [["pow"], ["3feffff08bea8960", "40ff45847510f054"], "3fd8e7674972641f", "3fd8e7674972641e"],
    [["pow"], ["3ff0000073ae50ad", "40d875375f5b004f"], "3ff02c728787da3b", "3ff02c728787da3b"],
    [["pow"], ["3feffff6b3f65bfb", "4191514e38566e79"], "22e5c844db835160", "22e5c844db835160"],
    [["pow"], ["3ff0000006f56b8c", "c0a098e682b79992"], "3fefff8c821bdd18", "3fefff8c821bdd18"],
    [["pow"], ["3ff0002ef41e0edc", "c1490d3dcd394654"], "32ad73413800f0f0", "32ad73413800f0f0"],
    [["pow"], ["3feffffedd8e79f8", "c0f4d786fabf8488"], "3ff0c19adb9ecd3e", "3ff0c19adb9ecd3e"],
    [["pow"], ["3ff000000bf07940", "412ca0a16b382769"], "3ff0ae830bb370aa", "3ff0ae830bb370aa"],
    [["pow"], ["3ff0000000993fb7", "416956d71726a119"], "3ff07b2a6b5ab116", "3ff07b2a6b5ab117"],
    [["pow"], ["3ff000161b1813af", "4159275e43cc4455"], "4c77682f07076c4d", "4c77682f07076c4c"],
    [["pow"], ["3ff00000cbdfa352", "40ff29120c7e99e0"], "3ff1a0ee34368d3c", "3ff1a0ee34368d3c"],
    [["pow"], ["0000000000000000", "bff0000000000000"], "7ff0000000000000", "7ff0000000000000"],
    [["pow"], ["8000000000000000", "c008000000000000"], "fff0000000000000", "fff0000000000000"],
    [["pow"], ["c000000000000000", "4008000000000000"], "c020000000000000", "c020000000000000"],
    [["pow"], ["4000000000000000", "c090c80000000000"], "0000000000000001", "0000000000000001"],
    [["pow"], ["4024000000000000", "4073440000000000"], "7fefa788589d81d3", "7fefa788589d81d3"],
    [["pow"], ["7e37e43c8800759c", "3ff028f5c28f5c29"], "7ed754e31cd07303", "7ed754e31cd07303"],
    [["pow"], ["4005bf0a8b145769", "400921fb54442d18"], "403724046eb09338", "403724046eb09338"],
    [["pow"], ["4024000000000000", "c014000000000000"], "3ee4f8b588e368f1", "3ee4f8b588e368f1"],
    [["pow"], ["4000000000000000", "408ffc0000000000"], "7fe6a09e667f3bcd", "7fe6a09e667f3bcd"]
  ]),
  ...rowsOf("exponentiation", [
    [["pow"], ["406546ee92b0552f", "401a1987c24247a8"], "42f480c0dd073f07", "42f480c0dd073f07"],
    [["pow"], ["3f63256e29d938d3", "3fd3deea3e638b40"], "3fc3825c9c3e52e6", "3fc3825c9c3e52e7"],
    [["pow"], ["4006e34205cb2e1d", "c01b10a49868d9ec"], "3f4ab41f27947739", "3f4ab41f2794773a"],
    [["pow"], ["3f854110bfd3671f", "4021278a2cb5f90c"], "3c663651c90932f0", "3c663651c90932f0"],
    [["pow"], ["3f6ac1e73d6660a1", "c02153b80a718584"], "446755d2c98a7379", "446755d2c98a7379"],
    [["pow"], ["4025cb1dd2715cc2", "402f59911aba12d0"], "43502522245b767f", "43502522245b7680"],
    [["pow"], ["3fcf2dea84d03c0c", "c025ea58e29dbcd6"], "41540ee6480ba93b", "41540ee6480ba93b"],
    [["pow"], ["3fbcaf1a085f2bf6", "4031a9e22027740a"], "3c72a7627d536b45", "3c72a7627d536b46"],
    [["pow"], ["3ffce8b17c21cb02", "c02791e75ad5f5ec"], "3f4ebe2e6d475e1c", "3f4ebe2e6d475e1c"],
    [["pow"], ["3f50e3072196e32d", "c01b1044fac70380"], "4421896e0c6324ee", "4421896e0c6324ee"],
    [["pow"], ["3feffebbded8b27c", "c0e63494743a058c"], "4091a4d9a61a2489", "4091a4d9a61a2489"],
    [["pow"], ["3ff002b08382a683", "c09e992aae5dadf4"], "3fd1b2b4f24ce1f9", "3fd1b2b4f24ce1fa"],
    [["pow"], ["3ff0000004890e8f", "409b70af7250ad00"], "3ff0001f1d050683", "3ff0001f1d050683"],
    [["pow"], ["3ff00000056554b6", "c16545fb8e93b619"], "3fe992b8144500b2", "3fe992b8144500b3"],
    [["pow"], ["3ff0000000689372", "c070ac9227e950a5"], "3fefffff26094649", "3fefffff26094649"],
    [["pow"], ["3feffe808c6ab2a9", "40e364ce5e0b23a7"], "3f46f8c6df7dea42", "3f46f8c6df7dea42"],
    [["pow"], ["3ff0000005cda5b9", "407c6b013dcf2df2"], "3ff0000a4eb50b5d", "3ff0000a4eb50b5d"],
    [["pow"], ["3fefffff070612e2", "4156d1fa3f48ec2a"], "3faff24661c85d82", "3faff24661c85d82"],
    [["pow"], ["3fefffe79a52bf78", "c0e7a3dbd4139782"], "3ffc1a0064b91777", "3ffc1a0064b91777"],
    [["pow"], ["3ff0000024b5bd99", "c144f70690223eb0"], "3fe5f9d162d79eec", "3fe5f9d162d79eec"],
    [["pow"], ["0000000000000000", "bff0000000000000"], "7ff0000000000000", "7ff0000000000000"],
    [["pow"], ["c000000000000000", "4008000000000000"], "c020000000000000", "c020000000000000"],
    [["pow"], ["4000000000000000", "c090c80000000000"], "0000000000000001", "0000000000000001"],
    [["pow"], ["4024000000000000", "c014000000000000"], "3ee4f8b588e368f1", "3ee4f8b588e368f1"],
    [["pow"], ["400921fb54442d18", "4005bf0a8b145769"], "4036758b5c381110", "4036758b5c381110"]
  ]),
  ...rowsOf("lineLength", [
    [["hypotf"], ["40c19d8000000000", "40b9680000000000"], "40c5b7c660000000", "40c5b7c660000000"],
    [["hypotf"], ["c0b4570000000000", "40b5020000000000"], "40bd3db3c0000000", "40bd3db3c0000000"],
    [["hypotf"], ["4064c00000000000", "40b8e70000000000"], "40b8e92920000000", "40b8e92920000000"],
    [["hypotf"], ["c0c45f8000000000", "c0cb440000000000"], "40d104a840000000", "40d104a840000000"],
    [["hypotf"], ["c0cdfe0000000000", "c0b6a70000000000"], "40d0079ec0000000", "40d0079ec0000000"],
    [["hypotf"], ["c0bfb30000000000", "40be930000000000"], "40c60544a0000000", "40c60544a0000000"],
    [["hypotf"], ["40c4418000000000", "c0d00b0000000000"], "40d2f8eee0000000", "40d2f8eee0000000"],
    [["hypotf"], ["40b6c80000000000", "40c58e8000000000"], "40c8618be0000000", "40c8618be0000000"],
    [["hypotf"], ["40c6ee8000000000", "c0c6460000000000"], "40cff7dc60000000", "40cff7dc60000000"],
    [["hypotf"], ["40c2688000000000", "40c9080000000000"], "40cf124080000000", "40cf124080000000"],
    [["hypotf"], ["c0d1bd0000000000", "4082500000000000"], "40d1bf5cc0000000", "40d1bf5cc0000000"],
    [["hypotf"], ["c0c4b58000000000", "40ccb10000000000"], "40d1b13560000000", "40d1b13560000000"],
    [["hypotf"], ["c0be1a0000000000", "c0d2c6c000000000"], "40d43a70e0000000", "40d43a70e0000000"],
    [["hypotf"], ["c0b9c70000000000", "40a89e0000000000"], "40bc90b3a0000000", "40bc90b3a0000000"],
    [["hypotf"], ["c0cd9f0000000000", "40c3168000000000"], "40d19e8960000000", "40d19e8960000000"],
    [["hypotf"], ["c0c3e00000000000", "c0c9b48000000000"], "40d03f0c60000000", "40d03f0c60000000"],
    [["hypotf"], ["c0b0ab0000000000", "c0b9830000000000"], "40be795cc0000000", "40be795cc0000000"],
    [["hypotf"], ["40d3798000000000", "c0c8b78000000000"], "40d7109e60000000", "40d7109e60000000"],
    [["hypotf"], ["40cab28000000000", "40bbcf0000000000"], "40ce19dea0000000", "40ce19dea0000000"],
    [["hypotf"], ["c0a54e0000000000", "40ce0a8000000000"], "40ce826fc0000000", "40ce826fc0000000"],
    [["hypotf"], ["c0bb480000000000", "40be410000000000"], "40c45e6f20000000", "40c45e6f20000000"],
    [["hypotf"], ["c0cc168000000000", "c0c6cd8000000000"], "40d216dde0000000", "40d216dde0000000"],
    [["hypotf"], ["40cb608000000000", "40c8e00000000000"], "40d27eb9c0000000", "40d27eb9c0000000"],
    [["hypotf"], ["40bf060000000000", "c0b0bc0000000000"], "40c19fdfa0000000", "40c19fdfa0000000"],
    [["hypotf"], ["40d1498000000000", "c0c3f78000000000"], "40d3f67880000000", "40d3f67880000000"],
    [["hypotf"], ["40c1130000000000", "c095c40000000000"], "40c14a24e0000000", "40c14a24e0000000"],
    [["hypotf"], ["c0af7a0000000000", "c0be2f0000000000"], "40c1052900000000", "40c1052900000000"],
    [["hypotf"], ["c0cbe58000000000", "c0bc490000000000"], "40cf46cfe0000000", "40cf46cfe0000000"],
    [["hypotf"], ["40b7310000000000", "40a6060000000000"], "40b9ac4500000000", "40b9ac4500000000"],
    [["hypotf"], ["40cb7f8000000000", "c0cf040000000000"], "40d4b99d40000000", "40d4b99d40000000"],
    [["hypotf"], ["4008000000000000", "4010000000000000"], "4014000000000000", "4014000000000000"],
    [["hypotf"], ["3ff0000000000000", "3ff0000000000000"], "3ff6a09e60000000", "3ff6a09e60000000"],
    [["hypotf"], ["0000000000000000", "401c000000000000"], "401c000000000000", "401c000000000000"],
    [["hypotf"], ["416fffffe0000000", "3ff0000000000000"], "416fffffe0000000", "416fffffe0000000"],
    [["hypotf"], ["c014000000000000", "4028000000000000"], "402a000000000000", "402a000000000000"],
    // Just above the largest float, where Windows' C runtime gives infinity
    // and glibc rounds to the largest float.
    [["hypotf"], ["47e9c104a0000000", "47e2fe32c0000000"], "7ff0000000000000", "47efffffe0000000"],
    [["hypotf"], ["c7da5fa880000000", "c7ed281700000000"], "7ff0000000000000", "47efffffe0000000"],
    [["hypotf"], ["47cb4e1780000000", "c7ef437020000000"], "7ff0000000000000", "47efffffe0000000"],
    [["hypotf"], ["c7e69f78e0000000", "c7e6a1c3c0000000"], "7ff0000000000000", "47efffffe0000000"],
    [["hypotf"], ["47efffff40000000", "474962be40000000"], "7ff0000000000000", "47efffffe0000000"],
    [["hypotf"], ["c744217cc0000000", "c7efffff80000000"], "7ff0000000000000", "47efffffe0000000"],
    [["hypotf"], ["4753b460e0000000", "47effffe60000000"], "7ff0000000000000", "47efffffe0000000"],
    [["hypotf"], ["c7efff20c0000000", "c78ddfff00000000"], "7ff0000000000000", "47efffffe0000000"]
  ]),
  ...rowsOf("linePointX", [
    [
      ["hypotf", "cosf", "atan2f"],
      ["c0d29e0000000000", "40c3d28000000000", "3fdbaa1849d0e222"],
      "c0c01845a0000000",
      "c0c01845a0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["c0b3df0000000000", "408d700000000000", "3fd020ff3ed21b95"],
      "c09407fb00000000",
      "c09407fb00000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["c0d2970000000000", "40d08b4000000000", "3fc62c91f7827ab2"],
      "c0a9c36900000000",
      "c0a9c36900000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40c6aa8000000000", "40bf610000000000", "3fdc988c55ef873a"],
      "40b4413d60000000",
      "40b4413d40000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40934c0000000000", "40d2b94000000000", "3fddf20d4e71f8c2"],
      "40820ed580000000",
      "40820ed580000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["c07b700000000000", "40cb638000000000", "3fe286e332eba07e"],
      "c06fc55120000000",
      "c06fc550e0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40a1920000000000", "40d0b7c000000000", "3fd399c5e3bb4e7e"],
      "4085863e00000000",
      "4085863e00000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40c1f88000000000", "c0cd638000000000", "3fe0beeb9d012368"],
      "40b2ceefa0000000",
      "40b2ceefc0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40bd230000000000", "40d04e8000000000", "3fdd1dab57b575b2"],
      "40aa82bc20000000",
      "40aa82bc20000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40c1ea0000000000", "c0cea08000000000", "3fdf49af470dc522"],
      "40b183efc0000000",
      "40b183efc0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["40ca5c8000000000", "40cf508000000000", "3fe07dee3ad9621e"],
      "40bb2bfb40000000",
      "40bb2bfb40000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["4008000000000000", "4010000000000000", "3fe0000000000000"],
      "3ff8000000000000",
      "3ff8000000000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["3ff0000000000000", "3ff0000000000000", "3fd7ae147ae147ae"],
      "3fd7ae1480000000",
      "3fd7ae1480000000"
    ]
  ]),
  ...rowsOf("linePointY", [
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0d03e4000000000", "40a7860000000000", "3fdac3c8499bab14"],
      "4093acca80000000",
      "4093acca60000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["40d37a0000000000", "40d2b68000000000", "3fdc3a9e09f4f5b0"],
      "40c081f720000000",
      "40c081f720000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0c6740000000000", "40c5b58000000000", "3fdf6920a76e5334"],
      "40b54f2580000000",
      "40b54f2580000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0ce578000000000", "c0d2478000000000", "3fd26588a9a524b6"],
      "c0b5047000000000",
      "c0b5047000000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["40c9f50000000000", "c09e040000000000", "3fcdb564c77ab33c"],
      "c07bddc580000000",
      "c07bddc580000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0d014c000000000", "40c99b8000000000", "3fd75ae9fff28e2c"],
      "40b2b08440000000",
      "40b2b08440000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["40bd050000000000", "c0d35f4000000000", "3fdf98c6607c6528"],
      "c0c320c280000000",
      "c0c320c280000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0a5280000000000", "40c5ee0000000000", "3fe288cea268837a"],
      "40b9674240000000",
      "40b9674240000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c088f00000000000", "40d355c000000000", "3fd536f6411ca178"],
      "40b9a2f700000000",
      "40b9a2f700000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c0cf9e0000000000", "40b0dc0000000000", "3fdc0da00cedff04"],
      "409d8f5a40000000",
      "409d8f5a40000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["4008000000000000", "4010000000000000", "3fe0000000000000"],
      "4000000000000000",
      "4000000000000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["3ff0000000000000", "3ff0000000000000", "3fd7ae147ae147ae"],
      "3fd7ae1480000000",
      "3fd7ae1480000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["c014000000000000", "4028000000000000", "3fe9eb851eb851ec"],
      "402370a3c0000000",
      "402370a3c0000000"
    ]
  ]),
  ...rowsOf("pathLength", [
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125"],
      "40683f47a0000000",
      "40683f47a0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125"],
      "4068412140000000",
      "4068412140000000"
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45"],
      "407b7139e0000000",
      "407b7139e0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77"],
      "40764dfee0000000",
      "40764dfec0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7"],
      "404df77d40000000",
      "404df77d00000000",
      ["transforms"]
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50"],
      "403f6b97a0000000",
      "403f6b97a0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0"],
      "3fefffe3a0000000",
      "3fefffe3a0000000"
    ],
    [["hypotf"], ["M 0 0 C 10 90 70 -40 100 20"], "4061342900000000", "4061342900000000"],
    [["hypotf"], ["M 0 0 Q 33 77 120 13 T 150 150"], "4075c63680000000", "4075c63680000000"],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 569 342 A 512 512 0 0 1 229 611"],
      "407bfabce0000000",
      "407bfabce0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M -503 -569 A 512 512 0 0 1 -25 -238"],
      "4083529e60000000",
      "4083529e60000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 65 707 A 256 256 0 0 1 117 532"],
      "40675577c0000000",
      "4067557780000000"
    ]
  ]),
  ...rowsOf("pathPointX", [
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fb999999999999a"],
      "401765b440000000",
      "401765b440000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fd7ae147ae147ae"],
      "4038030fe0000000",
      "4038030fe0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fe0000000000000"],
      "404680ad20000000",
      "404680ad20000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fe9eb851eb851ec"],
      "40599a6740000000",
      "40599a6740000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fb999999999999a"],
      "40175c4d80000000",
      "40175c4d80000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fd7ae147ae147ae"],
      "4037fefea0000000",
      "4037fefea0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fe0000000000000"],
      "40467f5460000000",
      "40467f5460000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fe9eb851eb851ec"],
      "40599aace0000000",
      "40599aace0000000"
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fb999999999999a"],
      "40420ac740000000",
      "40420ac740000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fd7ae147ae147ae"],
      "406149f8e0000000",
      "406149f8e0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fe0000000000000"],
      "4067163ec0000000",
      "4067163ec0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fe9eb851eb851ec"],
      "40686a1c00000000",
      "40686a1c00000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fb999999999999a"],
      "402ed03d40000000",
      "402ed03d00000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fd7ae147ae147ae"],
      "405445a420000000",
      "405445a3e0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fe0000000000000"],
      "4059fb5620000000",
      "4059fb5640000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fe9eb851eb851ec"],
      "404f495160000000",
      "404f495200000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fb999999999999a"],
      "4000c2d3a0000000",
      "4000c2d420000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fd7ae147ae147ae"],
      "40206a2ec0000000",
      "40206a30c0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fe0000000000000"],
      "402fb04fc0000000",
      "402fb05060000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fe9eb851eb851ec"],
      "403dc8e3a0000000",
      "403dc8e120000000",
      ["transforms"]
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fb999999999999a"],
      "404787cda0000000",
      "404787cda0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fd7ae147ae147ae"],
      "40472d7740000000",
      "40472d7740000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fe0000000000000"],
      "4049000180000000",
      "4049000180000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fe9eb851eb851ec"],
      "404b533940000000",
      "404b533940000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fb999999999999a"],
      "3fb9998100000000",
      "3fb9998180000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fd7ae147ae147ae"],
      "3fd7adfea0000000",
      "3fd7adfea0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fe0000000000000"],
      "3fdfffe2e0000000",
      "3fdfffe2e0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fe9eb851eb851ec"],
      "3fe9eb6dc0000000",
      "3fe9eb6dc0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fb999999999999a"],
      "4001edd300000000",
      "4001edd300000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fd7ae147ae147ae"],
      "403bb7b6a0000000",
      "403bb7b6a0000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fe0000000000000"],
      "40457b9d80000000",
      "40457b9d80000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fe9eb851eb851ec"],
      "405443b500000000",
      "405443b500000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fb999999999999a"],
      "403303f160000000",
      "403303f160000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fd7ae147ae147ae"],
      "405a65ff40000000",
      "405a65ff40000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fe0000000000000"],
      "4062039b80000000",
      "4062039b80000000"
    ],
    [
      ["hypotf", "cosf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fe9eb851eb851ec"],
      "4064be44e0000000",
      "4064be44e0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 569 342 A 512 512 0 0 1 229 611", "3fe0000000000000"],
      "407ace0a80000000",
      "407ace0a80000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M -503 -569 A 512 512 0 0 1 -25 -238", "3fe0000000000000"],
      "c06a8eacc0000000",
      "c06a8eacc0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 65 707 A 256 256 0 0 1 117 532", "3fe0000000000000"],
      "4052b7b000000000",
      "4052b7b000000000"
    ]
  ]),
  ...rowsOf("pathPointY", [
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fb999999999999a"],
      "4058b77a00000000",
      "4058b77a00000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fd7ae147ae147ae"],
      "40624ac020000000",
      "40624ac020000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fe0000000000000"],
      "4063ff9220000000",
      "4063ff9220000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 0 0 125 125", "3fe9eb851eb851ec"],
      "40632d9960000000",
      "40632d9960000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fb999999999999a"],
      "4058b7b8c0000000",
      "4058b7b8c0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fd7ae147ae147ae"],
      "40624b70c0000000",
      "40624b70c0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fe0000000000000"],
      "4064006e00000000",
      "4064006e00000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 80 A 45 45 0 1 0 125 125", "3fe9eb851eb851ec"],
      "40632e22a0000000",
      "40632e22a0000000"
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fb999999999999a"],
      "c0394043e0000000",
      "c0394043e0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fd7ae147ae147ae"],
      "c0530396a0000000",
      "c0530396a0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fe0000000000000"],
      "c046f67740000000",
      "c046f67740000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 10 10 A 30 50 23.7 0 1 162.55 162.45", "3fe9eb851eb851ec"],
      "405583cce0000000",
      "405583cce0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fb999999999999a"],
      "c0401469e0000000",
      "c0401469c0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fd7ae147ae147ae"],
      "c058fee5a0000000",
      "c058fee5a0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fe0000000000000"],
      "c05149df20000000",
      "c05149df60000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 100 37 -61.3 1 1 13 77", "3fe9eb851eb851ec"],
      "4040159e20000000",
      "4040159d40000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fb999999999999a"],
      "4024859bc0000000",
      "4024859ba0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fd7ae147ae147ae"],
      "4037fcb020000000",
      "4037fcaea0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fe0000000000000"],
      "4037c030c0000000",
      "4037c030a0000000",
      ["transforms"]
    ],
    [
      ["sin", "cos", "hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 3.3 4.4 a 7.7 13.13 211 0 0 31.4 -2.7", "3fe9eb851eb851ec"],
      "4027da5a00000000",
      "4027da5740000000",
      ["transforms"]
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fb999999999999a"],
      "404885cf60000000",
      "404885cf60000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fd7ae147ae147ae"],
      "4044c9e440000000",
      "4044c9e440000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fe0000000000000"],
      "4044000000000000",
      "4044000000000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 50 50 A 5 5 0 1 1 50.0001 50", "3fe9eb851eb851ec"],
      "40476ba740000000",
      "40476ba740000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fb999999999999a"],
      "bf2313efc0000000",
      "bf205b2100000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fd7ae147ae147ae"],
      "bf3964ca20000000",
      "bf396495a0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fe0000000000000"],
      "bf3b46a340000000",
      "bf3b467fa0000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 0 0 A 300 300 0 0 1 1 0", "3fe9eb851eb851ec"],
      "bf30c93580000000",
      "bf30c930c0000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fb999999999999a"],
      "402b244aa0000000",
      "402b244aa0000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fd7ae147ae147ae"],
      "403e404580000000",
      "403e404580000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fe0000000000000"],
      "4034eddc80000000",
      "4034eddc80000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 C 10 90 70 -40 100 20", "3fe9eb851eb851ec"],
      "400d226460000000",
      "400d226460000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fb999999999999a"],
      "403ce632e0000000",
      "403ce632e0000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fd7ae147ae147ae"],
      "4036dd8080000000",
      "4036dd8080000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fe0000000000000"],
      "bfe5d32420000000",
      "bfe5d32420000000"
    ],
    [
      ["hypotf", "sinf", "atan2f"],
      ["M 0 0 Q 33 77 120 13 T 150 150", "3fe9eb851eb851ec"],
      "4055716880000000",
      "4055716880000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 569 342 A 512 512 0 0 1 229 611", "3fe0000000000000"],
      "4080121b80000000",
      "4080121b80000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M -503 -569 A 512 512 0 0 1 -25 -238", "3fe0000000000000"],
      "c07ddee840000000",
      "c07ddee840000000"
    ],
    [
      ["hypotf", "sinf", "cosf", "tanf", "atan2f"],
      ["M 65 707 A 256 256 0 0 1 117 532", "3fe0000000000000"],
      "408335a820000000",
      "408335a820000000"
    ]
  ]),
  ...rowsOf("audioChannel", [
    [
      ["log2f"],
      ["sine440", "0"],
      "a4f763ae1a37c8aca735bc18535928e8c0d89f6ac1fdeeb9f4d05155421f70c4",
      "a4f763ae1a37c8aca735bc18535928e8c0d89f6ac1fdeeb9f4d05155421f70c4"
    ],
    [
      ["log2f"],
      ["sine1234", "0"],
      "3b3deccc6b2f41f9d94ac91a934f52f5607ce213a6dcd1ee6869236ceee2d8fc",
      "3b3deccc6b2f41f9d94ac91a934f52f5607ce213a6dcd1ee6869236ceee2d8fc"
    ],
    [
      ["log2f"],
      ["square", "0"],
      "b556d46a41869797519b4ff42a2f98d9c3b13c8fd360853506c38ee400ba43a5",
      "b556d46a41869797519b4ff42a2f98d9c3b13c8fd360853506c38ee400ba43a5"
    ],
    [
      ["log2f"],
      ["sawtooth", "0"],
      "7d386f3e1d07202af0738b15dc399dca6a3f373eef01c91f5054ff0f76776186",
      "7d386f3e1d07202af0738b15dc399dca6a3f373eef01c91f5054ff0f76776186"
    ],
    [
      ["log2f"],
      ["triangle", "0"],
      "e8bf4765140151ce6c5ffa32be04572c668a2d776a50a51c425ee33c6024fa3d",
      "e8bf4765140151ce6c5ffa32be04572c668a2d776a50a51c425ee33c6024fa3d"
    ],
    [
      ["log2f"],
      ["periodic", "0"],
      "79817dad3ee372456a6720bbc52c0e13e18af03630d91f91a10c96b604b3e247",
      "79817dad3ee372456a6720bbc52c0e13e18af03630d91f91a10c96b604b3e247"
    ],
    [
      ["log2f", "exp2f"],
      ["detune", "0"],
      "c360c1c6e19602fe7b97fe7e8b48f7b4ab5042fe40c0a8a2b4e8e2bd1fcfec41",
      "c360c1c6e19602fe7b97fe7e8b48f7b4ab5042fe40c0a8a2b4e8e2bd1fcfec41"
    ],
    [
      ["log2f"],
      ["lowpass", "0"],
      "514de9df87647a3acc511402dc361478bff40f6175cd4f3e8628f3373e8ff1b0",
      "514de9df87647a3acc511402dc361478bff40f6175cd4f3e8628f3373e8ff1b0"
    ],
    [
      ["log2f"],
      ["peaking", "0"],
      "61259bf5c92e6225ac28a81f8944fd59cf850e621aff81bcfd8e7bc7c97cd5d9",
      "61259bf5c92e6225ac28a81f8944fd59cf850e621aff81bcfd8e7bc7c97cd5d9"
    ],
    [
      ["log2f"],
      ["highshelf", "0"],
      "8129b9c6ac7f7564fc2d28ec99057b30bae50c0937d7a2e9d2545e799dbaa716",
      "8129b9c6ac7f7564fc2d28ec99057b30bae50c0937d7a2e9d2545e799dbaa716"
    ],
    [
      ["exp", "sin", "log2f", "powf"],
      ["compressor", "0"],
      "28f0a8de196915f7d9127e2253ea4fb7452b0ca992d081918563bf8404ba2829",
      "28f0a8de196915f7d9127e2253ea4fb7452b0ca992d081918563bf8404ba2829"
    ],
    [
      ["log2f"],
      ["stereoPanner", "0"],
      "4fe867b181bc0b3b8155c3e8333e1e82eaa0ae0b630b2c246ddf37d655b8db0c",
      "4fe867b181bc0b3b8155c3e8333e1e82eaa0ae0b630b2c246ddf37d655b8db0c"
    ],
    [
      ["log2f"],
      ["stereoPanner", "1"],
      "4564ffd838e3050302026821814032bce8e84976c028f69d9965cbbc23dbe4d7",
      "4564ffd838e3050302026821814032bce8e84976c028f69d9965cbbc23dbe4d7"
    ],
    [
      ["log2f", "acosf"],
      ["equalPower", "0"],
      "fa0474bb77e25b533bb5c2a113a76d50c15bbfe6f3f0f9dbaa072160e955dfc7",
      "fa0474bb77e25b533bb5c2a113a76d50c15bbfe6f3f0f9dbaa072160e955dfc7"
    ],
    [
      ["log2f", "acosf"],
      ["equalPower", "1"],
      "49955cfa25508e688cae5490066e7ff30145a083c88500667d89c8106ecf5c78",
      "49955cfa25508e688cae5490066e7ff30145a083c88500667d89c8106ecf5c78"
    ],
    [
      ["acosf"],
      ["equalPowerSamples", "0"],
      "dc70b63c34d947a4010e2e4063ee958a7ca93e31a876b2eb5cf1108860cda5c3",
      "dc70b63c34d947a4010e2e4063ee958a7ca93e31a876b2eb5cf1108860cda5c3"
    ],
    [
      ["acosf"],
      ["equalPowerSamples", "1"],
      "17466c6d430472f7bb0df517c7a907db72b6ad85a4a66302fd5ab7f584fe88b8",
      "17466c6d430472f7bb0df517c7a907db72b6ad85a4a66302fd5ab7f584fe88b8"
    ],
    [
      ["acosf"],
      ["cone", "0"],
      "a19342b9c51918f4c9c7c9b7896fe5c0db8d94499e32b16c1c209ab31d0950b5",
      "a19342b9c51918f4c9c7c9b7896fe5c0db8d94499e32b16c1c209ab31d0950b5"
    ],
    [
      ["acosf"],
      ["cone", "1"],
      "8801daf2f1f9d06ccd1f5d78982ad3e9d2e54b3cd69a0440111c1b12cae7df4d",
      "8801daf2f1f9d06ccd1f5d78982ad3e9d2e54b3cd69a0440111c1b12cae7df4d"
    ],
    [
      ["acosf"],
      ["equalPowerNear", "0"],
      "491aee5bd631ee3788c23b68d24931b29cb0c912bfe5e629534e09aeddb99fcf",
      "ee258c13725556a30a2c2e23c5c6350fb2c8cda03e8302941e1cacba8d04ea3e"
    ],
    [
      ["acosf"],
      ["equalPowerNear", "1"],
      "e5d3c72d6fb624722c9b1bf4254da8fc8e3d0bb064c5d49f553e9455527270c2",
      "db39da17b5dc47096f72e6e06ece37ce8eab528bab33fb27b72c097878eb5daf"
    ],
    [
      ["acosf"],
      ["coneTilted", "0"],
      "7fdd57a7de4db7046c5aa5e9b5b10ca667caa059cf64bd3966fe0c26da206afa",
      "7fdd57a7de4db7046c5aa5e9b5b10ca667caa059cf64bd3966fe0c26da206afa"
    ],
    [
      ["acosf"],
      ["coneTilted", "1"],
      "6da81eb2c526b69d0a792badc1c0f1714718ee7d8ded9f7b5d3a26bc67b0138c",
      "6da81eb2c526b69d0a792badc1c0f1714718ee7d8ded9f7b5d3a26bc67b0138c"
    ],
    [
      ["log2f"],
      ["frequencyRamp", "0"],
      "8843a7efb087f2caef23578195237f5a1dcbbd2ec5f88f5a92c9f23f839f0aeb",
      "8843a7efb087f2caef23578195237f5a1dcbbd2ec5f88f5a92c9f23f839f0aeb"
    ],
    [
      ["log2f", "exp2f"],
      ["detuneRamp", "0"],
      "67b98c80c843785a07cd163549cac779e9e8b0e0cddf5f531b637ead449ede11",
      "67b98c80c843785a07cd163549cac779e9e8b0e0cddf5f531b637ead449ede11"
    ]
  ]),
  ...rowsOf("compressorReduction", [
    [["exp", "sin", "log2f", "powf"], ["compressor"], "c02a760560000000", "c02a760560000000"]
  ]),
  ...rowsOf("analyserFrequencies", [
    [
      ["hypot", "cos", "log2f"],
      ["analyserSine"],
      "2ee1346157c7541f343252256a994602182b2401e9f841b89f7eb4f07da0dfa4",
      "99e962fb704663dd132ffe8ba67f54692fc95902b7f0a5597b3e7c3f7ed1a797"
    ],
    [
      ["hypot", "cos", "log2f"],
      ["analyserSawtooth"],
      "0f2691e7ca83fd58b360eb69fa273295fafa20cde2baf24ae372a30706d4f409",
      "aa7afc5cd930bd3b833a4ce1c786a7ab2c1a77004945bf97ee6cd02bff16beb0"
    ],
    [
      ["hypot", "cos"],
      ["analyserSamples"],
      "f7eebc9c2830c72221d53f9009cdae13b810b1353bc12851fc48f56b5496ea52",
      "0887d971496a10e784a16b109616486586ef6152084d8714593b092a1f6a54d2"
    ]
  ]),
  ...rowsOf("decodedAudio", [
    [
      ["sin", "cos"],
      ["22050to44100"],
      "2084c13f55cb0e61af093127b250fdfb1e5e3c43a0be551acf8666029d845aae",
      "2084c13f55cb0e61af093127b250fdfb1e5e3c43a0be551acf8666029d845aae"
    ],
    [
      ["sin", "cos"],
      ["44100to48000"],
      "00327f422c3a6817b4ec51dcec71634a78eb428b6dcf04e8cadc33a6f417bc56",
      "00327f422c3a6817b4ec51dcec71634a78eb428b6dcf04e8cadc33a6f417bc56"
    ],
    [
      ["sin", "cos"],
      ["651000to550100"],
      "c8172de919b25e687442550feb62d64867ea6580d43836cd690eda36cf43b385",
      "7dad20a84beb7f187560297d52c496e17af554fca7681d0c4556c50e6d54a3fb"
    ]
  ]),
  ...rowsOf("biquadResponse", [
    [
      ["exp2f"],
      ["40963d3260000000"],
      "b80c5bfe02d57772a986ca3abee2302c5c9a1a4e2af1aea1b641a93754b72624",
      "b80c5bfe02d57772a986ca3abee2302c5c9a1a4e2af1aea1b641a93754b72624"
    ],
    [
      ["exp2f"],
      ["409755b620000000"],
      "7dbd0516f8ec152909a951cb8481edb37c150547c5532bef27c132f475422c5a",
      "7dbd0516f8ec152909a951cb8481edb37c150547c5532bef27c132f475422c5a"
    ],
    [
      ["exp2f"],
      ["4094c702a0000000"],
      "75338ee2fc86c7c3776bffb20a855662b7e485e1887230e25e83cbc0e16d199e",
      "75338ee2fc86c7c3776bffb20a855662b7e485e1887230e25e83cbc0e16d199e"
    ],
    [
      ["exp2f"],
      ["c07c95d320000000"],
      "06655b13e21d28d18ae25c3ca33ba9ced3e5674d7a89bc356e8d1e98f2085746",
      "06655b13e21d28d18ae25c3ca33ba9ced3e5674d7a89bc356e8d1e98f2085746"
    ],
    [
      ["exp2f"],
      ["4087351660000000"],
      "2d165f0337a1ee4dafb00da441a0db4f4ffa3eb87f9aa9380ab51ca5a0f8f54b",
      "2d165f0337a1ee4dafb00da441a0db4f4ffa3eb87f9aa9380ab51ca5a0f8f54b"
    ],
    [
      ["exp2f"],
      ["405e366be0000000"],
      "facdbb283fe9fc75e70dc70541717079838177c2b87dcc3984d81aa2beae7403",
      "facdbb283fe9fc75e70dc70541717079838177c2b87dcc3984d81aa2beae7403"
    ],
    [
      ["exp2f"],
      ["c0a1fb5040000000"],
      "e65bab21b166aca845a7f1e497ef921837b0bf9170e7e7c6947e4390bd376778",
      "e65bab21b166aca845a7f1e497ef921837b0bf9170e7e7c6947e4390bd376778"
    ],
    [
      ["exp2f"],
      ["c08069f580000000"],
      "17b68ce407178d814db86a846ce9fcc683c2545ba7776b7f5524694f5bd2110b",
      "17b68ce407178d814db86a846ce9fcc683c2545ba7776b7f5524694f5bd2110b"
    ]
  ]),
  ...rowsOf("compressorRender", [
    [
      ["exp", "sin", "powf"],
      ["c02cb15ec0000000"],
      "9131a1a7b1b49f8ec83d10a090f0cad28378e84989eed4cd2008fb11487c9ade",
      "9131a1a7b1b49f8ec83d10a090f0cad28378e84989eed4cd2008fb11487c9ade"
    ],
    [
      ["exp", "sin", "powf"],
      ["c05856ee60000000"],
      "2920c6def2bda958ff4f6fbc72e92ebfc5975f67728521e085ceb0cda96fe117",
      "2920c6def2bda958ff4f6fbc72e92ebfc5975f67728521e085ceb0cda96fe117"
    ],
    [
      ["exp", "sin", "powf"],
      ["c0522e7900000000"],
      "f671d95f82621da00f67ecfac4a48ad7ec97266493c735f9464501d0225fa117",
      "f671d95f82621da00f67ecfac4a48ad7ec97266493c735f9464501d0225fa117"
    ],
    [
      ["exp", "sin", "powf"],
      ["c055bc59c0000000"],
      "f2c6820772c63cc8f0446af6d416e435a06bea843f1746b11b508b8b0a66197c",
      "b3aa41d62b8ab2e53c7ac948ceac97797533073060c39257a5f143e40f9a441f"
    ],
    [
      ["exp", "sin", "powf"],
      ["c043eb21c0000000"],
      "afd0f4d3499d4a5de009e0ec5e6e71567054a8f4ef92e22fbe6de3d0ccafbb5f",
      "afd0f4d3499d4a5de009e0ec5e6e71567054a8f4ef92e22fbe6de3d0ccafbb5f"
    ],
    [
      ["exp", "sin", "powf"],
      ["c0586598a0000000"],
      "d9d6733efaf8e7a1789bf75b83f675c0872191bdcd90bda682691d5561a8d463",
      "d9d6733efaf8e7a1789bf75b83f675c0872191bdcd90bda682691d5561a8d463"
    ],
    [
      ["exp", "sin", "powf"],
      ["c02f9d6c40000000"],
      "945ac6d58c65792c8a1b85ff2aee507ce2725b04f4f37f4909949a5458ba692b",
      "3f8a02bfe05b96c3073b6151d699da9a712baad1146049030e17e843f896360c"
    ],
    [
      ["exp", "sin", "powf"],
      ["c047e7afe0000000"],
      "4f97c949800ee7444df2774fade9c452cda6db899e1e75f29b4c5de9308637ae",
      "4f97c949800ee7444df2774fade9c452cda6db899e1e75f29b4c5de9308637ae"
    ]
  ])
]
