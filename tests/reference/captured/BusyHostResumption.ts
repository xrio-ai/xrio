// SPDX-License-Identifier: AGPL-3.0-only
import type { Reading } from "../Browsers.ts"

/**
 * The Windows Persona pass of a harness run on a host busy with other test
 * containers, in which Xrio Browser's second connection to the TLS site, the
 * loading predictor's, started after the first's handshake had ended and
 * resumed its session, while the reference's second connection made a full
 * handshake of its own. Each browser's network as the fixture recorded it;
 * the pass is Direct, so neither went through the upstream proxy.
 */
export const busyHostResumption: Readonly<Record<"xrio" | "headful", Pick<Reading, "network">>> = {
  "xrio": {
    "network": {
      "hellos": [
        {
          "hello": {
            "recordVersion": 769,
            "recordCount": 1,
            "legacyVersion": 771,
            "sessionIdLength": 32,
            "cipherSuites": [
              "GREASE",
              4865,
              4866,
              4867,
              49195,
              49199,
              49196,
              49200,
              52393,
              52392,
              49171,
              49172,
              156,
              157,
              47,
              53
            ],
            "compressionMethods": [
              0
            ],
            "extensionTypes": [
              0,
              5,
              10,
              11,
              13,
              16,
              18,
              23,
              27,
              35,
              43,
              45,
              51,
              17613,
              51764,
              65037,
              65281
            ],
            "greaseExtensions": [
              "",
              "00"
            ],
            "extensions": {
              "0": [
                "localhost"
              ],
              "5": "0100000000",
              "10": [
                "GREASE",
                4588,
                29,
                23,
                24
              ],
              "11": [
                0
              ],
              "13": [
                "GREASE",
                2308,
                2309,
                2310,
                1027,
                2052,
                1025,
                1283,
                2053,
                1281,
                2054,
                1537
              ],
              "16": [
                "h2",
                "http/1.1"
              ],
              "18": "",
              "23": "",
              "27": [
                2
              ],
              "35": "",
              "43": [
                "GREASE",
                772,
                771
              ],
              "45": [
                1
              ],
              "51": [
                [
                  "GREASE",
                  1
                ],
                [
                  4588,
                  1216
                ],
                [
                  29,
                  32
                ]
              ],
              "17613": [
                "h2"
              ],
              "51764":
                "00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f",
              "65037": {
                "kind": 0,
                "kdf": 1,
                "aead": 1,
                "encLength": 32
              },
              "65281": "00"
            }
          },
          "from": "harness",
          "evidence": {
            "records":
              "1603010798010007940303f34fcfc0b61daf74d1318a836aad30777015c70ed2f15f761799862f9c10e9b2207cb3049da350814ab1b15e2b7a3958ceafb6d04bad2da0e1ed74f099cd3dd39700204a4a130113021303c02bc02fc02cc030cca9cca8c013c014009c009d002f00350100072bcaca0000001b0003020002fe0d00da00000100017200201d2d747312b3a51d693d2e81eac27f4522a786319c7bf244ee04bc5dc64ccd5d00b036675e046f7ffbaed64f44d1ef3db35348963312eb22db07ca39dc62f78ace41ff26277e588c98368b7ad1e2021338b7b795fdd99ee07799ad1f188621639cbb021e99772f1c9d6bb777c30c1b0c18958757b008172205cd0ea955cf28561bbd6e9a778820810be367f4e354ea2a61a20ac353f7c42a87edeb19a6cc5ccf85b5d4ad363fb4329a62110e0562296645a7124aaeaaa71d213f4e1cadf7050fefe9ad970583fe85e6ad555683e3bed30495000b00020100000a000c000afafa11ec001d0017001800120000003304ef04edfafa00010011ec04c0b2e2b9fa76552cab22e05cb5b79a1470ca3e0048c4714859d3a48d5b86b72b08c95fb94cfa7b013b4c31f805a605c1b41a6802ef1b679064b1acba22c66c0e19e29da3b43da805248a649900214c389680397c6acf8941c4126484499679b8bba32b1c966c43f6d4661a5aa977774e6c87231b724d5f114ce67407f95ccf4f553c7a287a4794c138127ee17b35af5c08762b8a28d843e5773ee6fa588c236dca6c9486255294b56d51a912c44abab6d97fc0d6cfa7d4c7e7472031255805162f3f93677a87a296041c9f409080898c25db1da02b11bb4cc1f9e3a1d2d311e7e62c1460b6d622bec9ec3ddf24b2e2d8b0bfa4481998bb2295189ad82624f082fcb4bc37f91ffbb4a006e5780d340701f1393c99be707649341c2794588d209114de78646fc84157a474b5239346450808614e85f24a5c81ad0d31ca13c2b85509796f28a586c63be03645e91246aa9382806896b74ab409f35cb3d43705f611f9428ae38b2da4d19eda0a4084b734bc229f6e0339b572c6c483a9fada4e23fa1c309c7a91e86e277aa3b0aace4cb03708ebc57378aab4530a4ec3095058b554527d355b7191006195b684a8560a35a1cb7c346d6c35bcf94a90e075380f4a137fe92e7a494a0dd1019b83cdc35026664a08eb154e81b35aa959949c2aa4d0f77df12953bbfb7c3374328ec66849e22974676f3e0c51d5ea9ff53947e2ea357edc68c9aa9559d86adb5355edab78ef825a2f77b07db9ccc172563c555846e4752db746d8e8730057cdbf1bb213eb5af0b39477ccc5d1780640c07729d610d1d61efd283c4b063d8aa09099f974f1a68a5f02ad04a50539f0816f569cfb408520d2c69d1b581949046e89a5c9c59a89bb72faf418ff1728e5a82d58a623d86a5f5d88c9463bb6048ac832c13a37e38eec565202468123ea7b25a0160ec6a95ad868640264edc4c631a4b20d401759332d58c4445df08b7d49473500405212183394b68426a93579b03cf0b86891bfe65cac393671000996eafb6d481c61e7856aaa880e465975c7c05ba90528364532b07956e5b2383174764a2c4090cb4387569966691d5944609caa85313518c0f961e6263b9913703729942bd139ff5416c26a53efab482de7ce3da9b4f8b1b5433815940553ae8c014cfa3949b23e2f67c85f80a1385670e9c95315cc502af917e134ce8822008dd26352f882d811b795b56525697517755f23992781d74dde33487f5144057a8977f05739bb5a42cb1c542400544a63254cb8dfb65cdc97c05632880dc36d871ac9bf988ba9b2036d740236a6998c74b6fa1a09a0dc29ece084b2275a4dd1c9f432b9b54041c33597010376340c5f899c817d9c67a0fc7e46bc4357e261ede74e9ba72ed7186548701cf9317f369920dc6b243b20813352aaa8d176f7818374579f342c26f244197cb38a521468f058b78f2b345c78386ed48887472d32855570011a06c739269146df3993ec8927c9046a088946cd7b263e32423e32b2cce0a1a189adf97335dc4518f085c783654c95572eb7ab0d31d62ea22c220ffa2739f2a85f1278300ca32b6267984532c3d43e109c28871951d918250ebaa18d518b44f8c62190bab0e9aacd402819caf45e720475b062d058aa6621847f32b0ea8a6ec79eefa91c2fe67cc534d66ba5d9f04fcdd0488e500a906a82d7d628a640d7c4095f2645415d8da0b36f2e001d00205c78bacbf8b6c97ae007a8743658bac4b6bba890c5f3bfb2b5d99bed5e87cd48ca3400ba00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f00050005010000000044cd000500030268320000000e000c0000096c6f63616c686f737400230000ff01000100002d000201010010000e000c02683208687474702f312e3100170000002b0007064a4a03040303000d001a00180a0a090409050906040308040401050308050501080606011a1a000100",
            "extensionOrder": [
              "GREASE",
              27,
              65037,
              11,
              10,
              18,
              51,
              51764,
              5,
              17613,
              0,
              35,
              65281,
              45,
              16,
              23,
              43,
              13,
              "GREASE"
            ]
          }
        },
        {
          "hello": {
            "recordVersion": 769,
            "recordCount": 1,
            "legacyVersion": 771,
            "sessionIdLength": 32,
            "cipherSuites": [
              "GREASE",
              4865,
              4866,
              4867,
              49195,
              49199,
              49196,
              49200,
              52393,
              52392,
              49171,
              49172,
              156,
              157,
              47,
              53
            ],
            "compressionMethods": [
              0
            ],
            "extensionTypes": [
              0,
              5,
              10,
              11,
              13,
              16,
              18,
              23,
              27,
              35,
              41,
              43,
              45,
              51,
              17613,
              51764,
              65037,
              65281
            ],
            "greaseExtensions": [
              "",
              "00"
            ],
            "extensions": {
              "0": [
                "localhost"
              ],
              "5": "0100000000",
              "10": [
                "GREASE",
                4588,
                29,
                23,
                24
              ],
              "11": [
                0
              ],
              "13": [
                "GREASE",
                2308,
                2309,
                2310,
                1027,
                2052,
                1025,
                1283,
                2053,
                1281,
                2054,
                1537
              ],
              "16": [
                "h2",
                "http/1.1"
              ],
              "18": "",
              "23": "",
              "27": [
                2
              ],
              "35": "",
              "41": {
                "identities": [
                  192
                ],
                "binders": [
                  32
                ]
              },
              "43": [
                "GREASE",
                772,
                771
              ],
              "45": [
                1
              ],
              "51": [
                [
                  "GREASE",
                  1
                ],
                [
                  4588,
                  1216
                ],
                [
                  29,
                  32
                ]
              ],
              "17613": [
                "h2"
              ],
              "51764":
                "00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f",
              "65037": {
                "kind": 0,
                "kdf": 1,
                "aead": 1,
                "encLength": 32
              },
              "65281": "00"
            }
          },
          "from": "harness",
          "evidence": {
            "records":
              "16030108c7010008c303035609cf72c2d9d6f488d78f682d881ceb0d6f9c013dd4e28f65e45c20cb0e7f5f2095a2f9327920d00b13ddc59284d72c4654c93d658a564ffc92ad49e2a7b90a2600209a9a130113021303c02bc02fc02cc030cca9cca8c013c014009c009d002f00350100085afafa0000000500050100000000fe0d011a0000010001d9002041a05e9dcc3ee1b7d1959ff57108388eb31d06a62c907f80293d0d94c2c7c66f00f08d622ab6dd54e944b56c9616e56bfe0cc97147eb3f515da26920262a8616f556f114dfafc805621b515170f1a62b02fdbb5037372ff8ab5654b1cfd611c4a12542f0797183cc01e0212979dd3f1f936bfdfe572413e58285591874318dcb7d5addfba24d7b48c485e729276cfd06a7db259001edbb2150fd391650d09f64161bade827fe8c69ffd3ca7c0e833129633bb445a39b63e5a6c35dd5866bbeee884eee9fde9c2aedcde257703a355cda7f06cb6e3d7c765cadee555017f05210bf8fa1595273b4d7f8a61e143de5824aa491bd4ed363164448dab3397784e3256a36ea16ca9ca02f641e11281994c5a53514001200000010000e000c02683208687474702f312e3144cd000500030268320000000e000c0000096c6f63616c686f7374002d00020101000d001a00186a6a09040905090604030804040105030805050108060601000a000c000a3a3a11ec001d00170018001b0003020002003304ef04ed3a3a00010011ec04c01d92747b929bc9d8329b2a0f1c3b6244c63f4d5a610d9a836a446c65b03dcf955c4cb71b4315292d684e4c64264fb5b26cd3411868ab5980cf9183022e8a93d863c4855546073599cc5b78f76153894c2d35886349e487be16a4a190a81643b6ac2898b36c53e726a66e38448f100ca6501ff5991fb667b6513b05bbf7686f5163c8d85ed7f98c85032ad116600a5c3040a73f1c94139b4581b321be01d37f7a76ba08c6209419c92ffa2063e2a0dbca4bada20f8020090d7221ebd9773463524df0ca06801d0d51c547c934d52a19c9926f01b9af453273e18999220313415c4ab1a10ae875631300c88c76c8a332257ed75e59699f5ceb6817ba39b9bb3e55111d0e290364ac85b3763b8ec037d304246f051260e81267a8cd5de77facba55d3a768bcf94951199a42db73129049002c860d636c6cc80b13587e05ba29db9ac211eb1935d96b54f61bd7c63f5ba31991a12f11e46658e15813c7a991babe7198772328577b310158b7b175b22be252904d9ba5c5b04381ba5ba3c3226d7b0554b7119822014e734dbf22c0983155965252a8f2277d19a303464d2e669fc3c811c0bcc242bacbc91291a7eb374ea55570ca4548a9b5806c869e3cbf3a83940f6a8e55a22fb6ab532c1a3dfbe149c339033bcca75d674ee2e6667a29cb8c57348042394c465b43fb186dd2105831c805eb182a5b41c7b16149a09f5e168d643a1c4ea8ad7d5635191ca28da3268cc4a803b0bcb55483c3a4cce5079709a9bd0b412f233a2ac5984ea8f49acc082888fc3345a5642ce42b1e1c267b5b591fb15932699f8c813b23d91059a649fbda40f01a73e01bb05006ca5267197f4a9292b5ca44516512994cfa12b84fcbb209d948a1c95ce904312903d0416987f0f04c46fb838bf866420c4eff4ca359fc76588705693639cf9231a38266cf54cd6d99a94fcab8224a87a82c0be1200a54db93fbea4d936bbde683a23d932b7e3710f9b521c845b51f44bdc8d39ab8848fe108d05b2b8806292039bc82908635a24197fa84b2d0f0ae85f727abf297a158ad48b335bea473e7a111affc6be8e395902559f09451a26cb6890acc6278afa4489aa716101a825251abca7362a7e93b6e819964f06a6327eac63049c6a060bf36550cd9601fa438c5bbf306b2735b899166ed2a01ea87c570f54ab9ba9cd77861c9355e37f8914a56515b33445cf61cb717603b12495d1a3e80d5c4abe760887532e8b6333887509417191c2b0c0aea6b7ca31613925bd1e19697d6a35ee1b654dc9e1a7418b8ea4a5d6944e945bdf147608f568657964f65f01f8a724fc760a918c262fa15414a8775b56a94c03cb22f39593eb5ae576b49c0f0c493ca2d9eb86f197183c83c2bd2b7c344598c15a10556aa4128926275d73255d836fe36309d9136c16886bee84fed1852b0459d5d61b717d26a4d40016443aedc0776028bb901680fe3770478b5ab8a16960f1946f3a79520d57886174733419f1651308131612c26c742631d7a7788736609af4664a25a74ffe3540a1634086a07ea7ca2818a4e48b3a381baa81d99061a14aa14731a12e87cd59220d7e9cb12b919e21048ebf2a57f38301cea4fbfa78f28b05d1592cb1415524be4718444d1751f7c4a4c79d82b9865bcc7169b97ec878d9b47788e048e698a6a79990487b806f47d928aa4003817f37f886afc068c5fc6c90a089012001d0020b0deea4fd4c25c4ec7a24dd93f7881387b73c248786daaefe5e2bb87085a9c61002b000706baba03040303ca3400ba00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090fff0100010000170000000b00020100002300002a2a000100002900eb00c600c0bfe325cafd3eb1a4fd8464570b61d684388e8b925bedd8a69035e260391e149abb9b13dd3eb482eb674e0a1a54d5c2146f6b8945a093eb84e9120d593d7bcc49311e0002a1f81d5dce309460b3daaad15b28e5cfeda11ab2b88197c89a915f896b8a80a0b409d62ad91a17620af1a18ae2422f6222eecfe9390633a195d1833d2c29b3608a2b9859e72e3b27727b3524654912000ef016c84b9612c4fc1c7fcc051fb33d53ea824a27acbc5fce95450d88ff5710834ad1d74bc91831b29a99a15311124100212062249c90fb40e03e4bc7de6b7d88854a42b0c2be3a20725d1da816059e339bba",
            "extensionOrder": [
              "GREASE",
              5,
              65037,
              18,
              16,
              17613,
              0,
              45,
              13,
              10,
              27,
              51,
              43,
              51764,
              65281,
              23,
              11,
              35,
              "GREASE",
              41
            ]
          }
        }
      ],
      "http2": [
        {
          "start": {
            "frames": [
              {
                "type": "SETTINGS",
                "stream": 0,
                "ack": false,
                "settings": [
                  [
                    1,
                    65536
                  ],
                  [
                    2,
                    0
                  ],
                  [
                    4,
                    6291456
                  ],
                  [
                    6,
                    262144
                  ]
                ]
              },
              {
                "type": "WINDOW_UPDATE",
                "stream": 0,
                "increment": 15663105
              },
              {
                "type": "HEADERS",
                "stream": 1,
                "flags": 37,
                "priority": [
                  true,
                  0,
                  256
                ]
              }
            ],
            "requested": true
          },
          "from": "harness"
        }
      ],
      "abandoned": [
        "after its TLS handshake, before HTTP/2"
      ]
    }
  },
  "headful": {
    "network": {
      "hellos": [
        {
          "hello": {
            "recordVersion": 769,
            "recordCount": 1,
            "legacyVersion": 771,
            "sessionIdLength": 32,
            "cipherSuites": [
              "GREASE",
              4865,
              4866,
              4867,
              49195,
              49199,
              49196,
              49200,
              52393,
              52392,
              49171,
              49172,
              156,
              157,
              47,
              53
            ],
            "compressionMethods": [
              0
            ],
            "extensionTypes": [
              0,
              5,
              10,
              11,
              13,
              16,
              18,
              23,
              27,
              35,
              43,
              45,
              51,
              17613,
              51764,
              65037,
              65281
            ],
            "greaseExtensions": [
              "",
              "00"
            ],
            "extensions": {
              "0": [
                "localhost"
              ],
              "5": "0100000000",
              "10": [
                "GREASE",
                4588,
                29,
                23,
                24
              ],
              "11": [
                0
              ],
              "13": [
                "GREASE",
                2308,
                2309,
                2310,
                1027,
                2052,
                1025,
                1283,
                2053,
                1281,
                2054,
                1537
              ],
              "16": [
                "h2",
                "http/1.1"
              ],
              "18": "",
              "23": "",
              "27": [
                2
              ],
              "35": "",
              "43": [
                "GREASE",
                772,
                771
              ],
              "45": [
                1
              ],
              "51": [
                [
                  "GREASE",
                  1
                ],
                [
                  4588,
                  1216
                ],
                [
                  29,
                  32
                ]
              ],
              "17613": [
                "h2"
              ],
              "51764":
                "00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f",
              "65037": {
                "kind": 0,
                "kdf": 1,
                "aead": 1,
                "encLength": 32
              },
              "65281": "00"
            }
          },
          "from": "browser",
          "evidence": {
            "records":
              "16030107b8010007b4030397626095e46a4cf16742f9bf5f6f016286c0e2ddd2e4149d1521890f7063ec9c20089c3556a960275e884faa1a0360f30b1067f4d63340d776e1603324c253a7de00207a7a130113021303c02bc02fc02cc030cca9cca8c013c014009c009d002f00350100074b5a5a0000002b000706aaaa0304030300170000000b000201000010000e000c02683208687474702f312e3100120000003304ef04edcaca00010011ec04c077997214b9b95dc838a721bbf6807bb961b946793580e35b15e684f22b8bf597c02ac19e112b5f9af847e6dc2c723125dbc8267be6bfda71684a992426314f0f1875fac02ddf4871eab405ea042606252d29acad4561cad4c8823f8ac06b74b25170380e858eff110c64c6b967212ba1c7375e0b651f836d321876c1d50f1d4976755991d299b53f12491c386027eb619c88108dd0aaef2b9150ba75b28143b1cbbf5a4c34ebe79331168b457294813b7a92898460b2a91c630c7bdb78a33b2b3779305b9ac1fb5a196c030ee26375abd392bdb0151670431a2c39a9b05ecfe34f4225c4f57064f26066b2477df4249ccb14885ab0c3cd9ac18e9604c1c09fddc88c84c8b9236176a83232a1e15e49b79c05a86c4864b06acbbb9150b5a98448c1a44808150c079b7069e69b935566c2fc63dc381998abc4c039820ca035e448968606207af3c4d05074a4974854289cca788dd20cb753d14dec4c9016b9c1c42b1c03dc56285971b68a59389236fe504ccf956dc5ca0075355cfd5c71fba770e7e0cc36f65268f5b3af470b0058c28930846864417e663f67a2049169cc3feb1e5c889dbc0b6880d3109ba215226a7d605a6801554004b0b1f9344771189f02a4223b92cb6251bfedb548a1a60cb8eb0799cc1b2c724b7f931a268700df973e91d0c23ff393b2c31148c11d6193c73dc484401671d2f92df80850d0364c189c2d30100eb712a5e9051c369637a38c72428726605a131aebc4e3ca5cd16bb71a5829a64c034d3c4c62f9bdd8834c26b262d2833e9215bb3b7a5d1ed6a98ea231a07c591df55d0332c0a947b930bb1d49453928670154a222c22441abb7b5de9a5e053669c0e221e8014118743ce4b87433bbbf80dc486a032ffc42808c8c4d4ed6c39bf418d4c6c30331389f57b4ea88539868b9cc2674cbf926afd52165b41448f92b1c50094e406cdc893a5a86678fe3a9f4fcabe8e6496181ae20a3badb7235532189c919a5c48492c68613f52405303a564db395c5ec54b3ccce75a245607370f217beb49947f3c9806e77729f022eb749440dbc6c6f1a3302e014ba9909a80367ee067a23100574acad89031283ba4a46f3256dc870d692b683e203b7bcbdd082847db82e19a42cc707cafcf13edd15282fa910a88438387c86a8834c5080bad7448ef102d0dcec7b79a52eceda70f524113f46347e4570f2843702f10dd05874c1c632bb64429a6aba12bca8d8264f2f43402f498e1089850d09d09623b2600631898c7c8e23367831c87764624df1ab2b5876ee57483a110fe1a86808c398b073a0ba3144b7da8e93252fa3c46c1101a3564a98e222ca2d2c2ba5e50f5ba5be97920163c7b44e7637e3d7abe99462a78125f725ca1f96bb86d1391176897f461f2cda38fefb708828173f4617d5b559abbc7a23d04942b9aa19ca95c0569523685550e30b6398bfaf057bf987b08afac397372ed2a3126542720fe92671f43c2d854a24056f7e6b05f4536ae1f0030c01816bb23e0433b9fc409905f51e5d8251a95582b7d86201975de154134815895b461066d8156e083da32bc05e1b8664745429a41e9d257cac971312959af606af0953c6f6c74711ec4616b44e9bbcd79bc3c985ffe52757ef113a53214ecb8514cd2987a63d5f404685970b104150fed84679e99ac4d5d4d2235d8e2b701cb9ee60a0f7acb2a59ae9d8c1fd35001d002047b59aa7c4f79bee0b049165f62224ed33aae7ede0aaeca68e164b5fbaf6ee08ff01000100000500050100000000001b0003020002ca3400ba00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f00230000000d001a0018eaea09040905090604030804040105030805050108060601fe0d00fa0000010001720020c294c80524fac511b51fb9c8c1a0abd39fcf964d36ee3bfc8b2993d2341a257100d0c25a4ddf18b2f97179be30241c6f8319b95fcdf47d897062f9f25c5a420659ae3d915a99b29fc143f5a3a1710226236e24ccc4ae1f743b57d446294cd404996b3ba1c5a360ba6e853f0f429aedaa4800cbf9f703e6e837928cb81917436d71b9ca29a9b3fcf583c7a255d622eaed54c27aee921bd240c82443a625fadf0591fe2fa9727e2379644302cf2c4ebd315a9c4aa89408f4227ab5febde19ce983505a603fdc8c9da5b192b5a8e686225ac40ee61e6406910086da166e96b57cd435a2f374f8796dce8ca1b605b0bc0105c91444cd00050003026832002d000201010000000e000c0000096c6f63616c686f7374000a000c000acaca11ec001d00170018aaaa000100",
            "extensionOrder": [
              "GREASE",
              43,
              23,
              11,
              16,
              18,
              51,
              65281,
              5,
              27,
              51764,
              35,
              13,
              65037,
              17613,
              45,
              0,
              10,
              "GREASE"
            ]
          }
        },
        {
          "hello": {
            "recordVersion": 769,
            "recordCount": 1,
            "legacyVersion": 771,
            "sessionIdLength": 32,
            "cipherSuites": [
              "GREASE",
              4865,
              4866,
              4867,
              49195,
              49199,
              49196,
              49200,
              52393,
              52392,
              49171,
              49172,
              156,
              157,
              47,
              53
            ],
            "compressionMethods": [
              0
            ],
            "extensionTypes": [
              0,
              5,
              10,
              11,
              13,
              16,
              18,
              23,
              27,
              35,
              43,
              45,
              51,
              17613,
              51764,
              65037,
              65281
            ],
            "greaseExtensions": [
              "",
              "00"
            ],
            "extensions": {
              "0": [
                "localhost"
              ],
              "5": "0100000000",
              "10": [
                "GREASE",
                4588,
                29,
                23,
                24
              ],
              "11": [
                0
              ],
              "13": [
                "GREASE",
                2308,
                2309,
                2310,
                1027,
                2052,
                1025,
                1283,
                2053,
                1281,
                2054,
                1537
              ],
              "16": [
                "h2",
                "http/1.1"
              ],
              "18": "",
              "23": "",
              "27": [
                2
              ],
              "35": "",
              "43": [
                "GREASE",
                772,
                771
              ],
              "45": [
                1
              ],
              "51": [
                [
                  "GREASE",
                  1
                ],
                [
                  4588,
                  1216
                ],
                [
                  29,
                  32
                ]
              ],
              "17613": [
                "h2"
              ],
              "51764":
                "00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f",
              "65037": {
                "kind": 0,
                "kdf": 1,
                "aead": 1,
                "encLength": 32
              },
              "65281": "00"
            }
          },
          "from": "browser",
          "evidence": {
            "records":
              "160301079801000794030303da69a3e32a3aa283f76acc526e4aaf4cb61d32c20de4aba357d92ebf0273be202e4a473e69e425af638569fe41c1efd026c92b3761037f287dae0e1a0e08f7580020caca130113021303c02bc02fc02cc030cca9cca8c013c014009c009d002f00350100072beaea0000003304ef04eddada00010011ec04c03f574f7de84f55420963e02c6b5aae441853cf51a8a8a321b92a22cf60368b73c14720a2f110cfc1e17e2ef45f30e39e28660539d1583a8317ad32af5d4807626c1596112ce6345b004567d044114a98c4075a92c63072773acf5f105a57da487996be5bb918a9c3972772560250b839b95cb6673ec6a886b0fb33d9449531e35f1be07b6a22ac9272b126c4303ef69a43c01677234511340bc7fbbc4e48b8f6180abad0829962907adb70d7f0c1f3e430bbfa95298a6627a929b429be73817658a8ac56f81be00a901f237dc1f9714b693c50532e06d04b768233f32a31658b68bd41c921cb165369025db515dbd421510636ef20cd1815bb5ae0c46875b6f41879ecc51cd6c84795939c6647ba21f925063a113ffa7fb101219bd88386cccec07cb6ce34a673a843dc6c6acef6b3f3461acc060e563163c4e49e3a90c31e6b21c4046c22e2b67265ba032231f1e77824e9a8af42950c5a7f7d81ad2ad3bfd4e59086ca749bca31b4e5854c53199a4540092a3c1e55712382a1cdf4c63d1905567a07bfb31c62308423db47cf716f2bd11716456e2dd7c48d4083fd04b165f970d59cbe417a4a00a0a5627c3d09097df907435f54092ea37b7d006b8368bd5160b6d41104b71353f5cb1b8a1c45dc9b3232a93cf4787f459a8b4cfc6435226eed2a1379fb47832698de586d3e3252db215ead0189dff4bab3db1a76e32d690238aee8beb60339a4986c6628a427a59378d182afc35824f42b3f72874532bbc0f5bd3dd4c2476a394d23186e090df11711ed4ca50196cf40fc9ca1fc468f232edb658b156b2db4419c208612739a190880100b9c4dc5bab322a57293905163f897b1c14cc20bcaacc19a81234a8d2b022a953d42a07bd283116ac21025b1226828c64fa09362ab05253b5878d88b35f647d82baab8065b02e70886b80c28c942631735663456cef50651c0b4f9e6cbd223ca0ddc57ba2b0f1b2519525ca8c52a96d406c1aa646dc0d7c1debb33fae0560e505ceb8b0e8dd729dd502e3ae7204a2280d7471d95c0b1a77b7ddfcb4def472a9b2554bcb37ecc504dbeba4c475c2c15d21bf0139523b6334ba720fa82864c1684f7663a6043a057d63904038996a795ce8173bf2acd97b42502cb4b86a1b2d94a1b5b7963c53929c2aca33516062903cf40d660afc32d5645c35cd094d82c05e6e567a47c268629a13c097656d0208ddb9f3e676230f17984a06e028ca8d481851fcc96b94bcd1d7abf1694372df40139a9a6b57c5ea78102b33633955bbfbad561d543c82159430b639376c4279e699d62c297ed6bb50a31447774933ee991004221ae3445a7ac7df5c262b75413a9d0694c318f0f81abf58b51f49726d31bb12a3c413d969c0f294e7531508754572e0642e6b1841121a517c7095bf4897023bc84384cb7d179109aa3bd2315e359ab5699270043702830622e58733473813c0ab91b696bb665aa8dc77f2687b4afc684a541971b3a819259889ba4934f548804c0909f86715c82c9f9b46018740deb745e8d1bbc13d68158712c658a4b6d034cd55255b0a7a9db391c84667a3683586877601f07645637c2a7808fcf82525cf803391c368710b385f082933166338355a0c8cc50f601b5253755809af8952e472b926f05d204044614469f246be7b03d592d07b8c389f7f3ed45bebc1cbbac04832598efc919400769da039170001d002059961de6d94db744cdcd45a3d89f255bada125a94244c100e8a1a9827f5e4b40ca3400ba00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f00120000fe0d00da00000100016500202d8631730d13604dcfda2d6fa89994bd842184e07566e10b77f9690a358c365300b0b880025759c2efa28aaccf6421aeb58e4c66db2745240331351dbcedbf46d36e1b7f146590ccda4097667b60e2f8e12ad18e8261def36edd06f7ae64e454f888dcbd2a043b4ccea97862b513c78cf1da532adbf5835ce14aa72d62b80eadab02e263a2961682043fe12fa749c2e5ac99cc9c85befe616b5e774eff80d1af87d1917d1476cc3e1d7535e1896304f4eb2dd1d35385493d2985a238707a44556616333e3e0145fe6e3541117d1b4e06dd3c000d001a0018eaea0904090509060403080404010503080505010806060100230000002b000706caca03040303000b000201000000000e000c0000096c6f63616c686f737444cd00050003026832002d000201010010000e000c02683208687474702f312e31000500050100000000000a000c000adada11ec001d0017001800170000ff01000100001b00030200024a4a000100",
            "extensionOrder": [
              "GREASE",
              51,
              51764,
              18,
              65037,
              13,
              35,
              43,
              11,
              0,
              17613,
              45,
              16,
              5,
              10,
              23,
              65281,
              27,
              "GREASE"
            ]
          }
        }
      ],
      "http2": [
        {
          "start": {
            "frames": [
              {
                "type": "SETTINGS",
                "stream": 0,
                "ack": false,
                "settings": [
                  [
                    1,
                    65536
                  ],
                  [
                    2,
                    0
                  ],
                  [
                    4,
                    6291456
                  ],
                  [
                    6,
                    262144
                  ]
                ]
              },
              {
                "type": "WINDOW_UPDATE",
                "stream": 0,
                "increment": 15663105
              },
              {
                "type": "HEADERS",
                "stream": 1,
                "flags": 37,
                "priority": [
                  true,
                  0,
                  256
                ]
              }
            ],
            "requested": true
          },
          "from": "browser"
        }
      ],
      "abandoned": [
        "after its TLS handshake, before HTTP/2"
      ]
    }
  }
}
