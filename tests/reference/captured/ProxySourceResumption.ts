// SPDX-License-Identifier: AGPL-3.0-only
import type { Reading } from "../Browsers.ts"

/**
 * The Proxy Source pass of a CI run in which the headful reference opened a
 * second connection to the TLS site after its first: Chrome's preconnect to
 * a page's origin, which a regular profile makes and an off-the-record one
 * does not, nor did a Session's then. That connection resumed the first
 * one's session and closed after its handshake. Each browser's network as
 * the fixture recorded it, and the upstream proxy's tunnels to the TLS site.
 */
export const proxySourceResumption: Readonly<
  Record<"xrio" | "headful" | "withoutInfobar", Pick<Reading, "network" | "proxied">>
> = {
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
          "from": "proxy",
          "evidence": {
            "records":
              "16030107780100077403033ea6feb22f0134d5d7e8710834b4436e1e452ce4de492ecd844c5f0bedbd1863204f431e5459e62e7c6f80e54b63740464adc81b6a00c05f74557c803a21ed948b0020baba130113021303c02bc02fc02cc030cca9cca8c013c014009c009d002f00350100070bcaca0000001b0003020002003304ef04edeaea00010011ec04c0eaf0a504292291880bf98a2a00567def13b693271bca07a7f4eb7ad85c28f6e97f2dd71ad02181df064d1c6b34dc72646fb2cfb0e2540a280490c4389401b58dec788b480e2f49c4c8ea1bcb9a856ac4127b10b5cf338bea0c59785162c6a9509084b548a8b64b01bbf187c95520183c133b6dbc9c6d659567516dfc044e9f727de7755aa8929094162c81585692e786aa49a187d5b807649793e26f2b45c4eda76347f09a1c7c3540d55b41f94995b31a0d972ef2796dfd4a9a50f40c6b13912870b508fb3b29bb141508718a064ae9832dc5e98853883afeb00890c8137b579ec72a61032712d0e394e5e59b1ad179eb3bcb57e611f0c3cf22c4b43865a98389592e1259a8744ddeb58e1ba7981c353ce3513205a575a3dc42dedc688145050d1b4a181788964a5e950a923614bc2b00a0f868c353dcc2d2a82d57553e91b954e247a1d81c59a3a864b5d10496634b6cf3c832e1a1beb76d7654ce28e42d1122a2f01915218128a0868dcb494ce452922a050212039d27415402526f4cf257b56451a7347371a0af9c3a8cb9f234f9d7a3e38ca5d931062ac012c1116c4f05cddb1a7e854b978ba682508b4702622a4286c3323ca709bb3b00ebbd1b027c71cc3951a37920603be27b570d533ff52abf69562451185ef0724c64f76751e6050433a0730b89d05c1553b07bd732c5480ab506c8465af37961b4336b54cdf006b465e8014d2a7a74aca49e1155a344b9efe2207a142e7e6053007d74006b2229141840b8545a888a45738169324c5db3bccc388446b2c16466834f5107b70a7c84c6596a510c25fc4d75dc035b6545dd5405e642c877c037e5392d3f725d2216149d5067a0d4bea58703e313b6ad096ec5c0baa534871ef73908abb3e882cd5f8279732062d8039efaf8a617a54bd835377d22cbf03c7062bac678c79e7cc4c776f994fd7615189165270bafec18bb0de2a01938c70e570ae838536375b50ff71b73381873650e1773b451e5437f096feca27014bb7040c899cec4795b840687f56e07748e9908509c252e191c74c2d3a7135ba42e78293d96b643eb730b45a5a769b0eb0102eca078087488dea027c3a4011d965a96cbb0405c0f084b68f33b03add34f4ec49c46db8f3db80a84f231dd9b4b93b96a3c2650692a224d2aa29330c83d74be47f09acd3c68497c07e6d00cac733d1b540be2e87892c5c1afb9c6a5c2820ea261638bab3d6a6a1ac68c9b089d6d6650a29a34937a8ddd374f7c2c68da1a55a19896ff8c4e8f01a239a1ac45469133f24d9487a448433b8e5142243933a326a838897da058488e2731dc58bb17a522befb8d187811038201b18b3587999e6ce7517f2a69c139a4a052830129ad55c9860d25c40219904bda120b6c32e4c9c54d4c791b331661d94005d48e657090dac52d1ab564bf052b92d811cf12770b95762d2325c2a3c602408466664e5d477989f46a9c11598102a0562a58fa168a5a3bae21892ac723b26344be7b529d3a75544c5c3b66b7995ca94798f14c2a955e2ee38498d422c09ac127f27c14d60ef55ac168c0a725005b4b47c44e49885a55c23a39119f6810636b372d491894a72a6e6b822c282af380421de3c9b0076935b431384ced29a069344c9c3fb63625fc131d12fe9dd5c11d2c9328567c0b2857a03cb51912689f8628370e187165dd0f3ff2679d2f36cd1ba694df50001d0020921eca35f45c8de48a8af0ab48de76255adadee845c5c941f4eb4ac32b7c84540000000e000c0000096c6f63616c686f7374ca3400ba00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f000d001a00188a8a090409050906040308040401050308050501080606010012000000170000002300000010000e000c02683208687474702f312e31002d00020101000b00020100000a000c000aeaea11ec001d00170018fe0d00ba00000100010300200362df841aa00c8043227ae2298c92b9ef23c0830787b7f58a8cc3c27d63d4340090048216b34558cc6b5390b4a1aaf3e6ffb550c57063554b576ef23819dbae9b9caaaf18217927d95009e61364eb7008d77d9e16e3b6d563fc4482161bdbe041040be1161ba65a305b1a63aa930df7b97afafeeb4fb5c3c53e145d3f820702194ca4fc4e04894a49098726f7b0b04f04b9f4a1a9455eae61199968c3aef79456a9a8ab9896dd7ac635267b1bc6f18e33dc002b0007063a3a0304030344cd00050003026832ff01000100000500050100000000baba000100",
            "extensionOrder": [
              "GREASE",
              27,
              51,
              0,
              51764,
              13,
              18,
              23,
              35,
              16,
              45,
              11,
              10,
              65037,
              43,
              17613,
              65281,
              5,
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
          "from": "proxy"
        }
      ],
      "abandoned": []
    },
    "proxied": [
      {
        "method": "CONNECT",
        "target": "tls-site",
        "headers": [
          [
            "Host",
            "tls-site"
          ],
          [
            "Proxy-Connection",
            "keep-alive"
          ],
          [
            "User-Agent",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36"
          ]
        ],
        "from": "harness",
        "credentials": true
      }
    ]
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
          "from": "proxy",
          "evidence": {
            "records":
              "1603010778010007740303198b864a67036b822a3237f37fbc902ab4b1c5a202ce92620d257f2baf55bf4f2004e7f259e70e9ce3b7e838aee844257668a8f0938356abd52e4be7b8a1fd7c6f00208a8a130113021303c02bc02fc02cc030cca9cca8c013c014009c009d002f00350100070b3a3a0000ff01000100ca3400ba00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f0010000e000c02683208687474702f312e31000a000c000a0a0a11ec001d0017001800050005010000000000170000000d001a0018aaaa090409050906040308040401050308050501080606010000000e000c0000096c6f63616c686f7374003304ef04ed0a0a00010011ec04c0e098aad4666db417611cd76672223a108ab5d2c42cb10abea6a47a52554472545611672a6766ba019c31f53277726b13e635c16f4709a84757a37b6947b5335368064c4b60b25025af510067549ea7776ae139a9f6704db9e5a15303069e93a55e1ac6b874cab6714bc7e8734016bc4707cf376613cefc84c4d8886ac740cad9324d8500ba73c9d3c8bbf594c6ca1c504af4a74436bb946c3338641c9ad85c39571541ab478c783c02413da2611dfde868d762af2da3a48f3b52c1e67df50761d71074bc446d2eb0583465474c984fae131d38153cbf9ab0f3470e8b0b3506a61012a8368d28394951b600892fd24805fac26d3538ce618633d35176d2ec0ad42c2f77c48a5a99b66ff95be3b60758e75c6e2870c5776b943a7f1f7580dff5555e0ba66f53640b10a53980be54977e07aa4f11e89ff4c0699e585b2c3376f66a89273b2710123026c62732c1cec9b6591b394763d397735645a31757bc669758797f9f75902a02b74cc57e92aa11c225023e628e56e1bc947648a179bbadb9a428f84724793ee753120f07cc6ae53aada834b5910f6bc42f11e4135fd428e9363351489785496083cc8061e00704f3b1f1f744ea856c51764638ab6baf72226bf0397ea49c8f263a2423bc09c319d3dbb1c9c51b4b265ec6e75a65f3a59164727fd9afa554caf562462ff746702a6ecd136b2dd16b07696415f6aa37a7517a08686ad35a80221971109275c978d62230c1c4a69a7c60f6d703968a69f2639ada79652a6019bb72b9a8f93426735364a5a09e859494a0bf56b5064dd5c08ca04aac4430daa98490509a713b9e4dc8019b5bbb2ed17a36c552f2161f08ea037067a4dda3524d92b4be64ca13c36af2a9701872c8a43487d1a66e572a2b474c1e36703a4c3282ffe4cf097b3c0832556e435eff7721900abbb6099088978d3d5147b2559711f9268b506958c2366046b46122cadec785d149a10cc0620dd0a2c932930f80a3dbf7940b68c3b1766b28ac2d51a08496547a7b381e3fc24a13382365eb0a1610c716b246c2900236fbc0f433588181b0e6206ff4b860b5539956d85f4c27890223353166416ccc802417b69d509dc4b688259c5f64327bd3f82a86212da46074ee4293271b7f1476b735b52e7ed878f7abb7edb4c12751acbbd61b64b27359547265a36d8d0cbf8969ca4c11a3d5daa8e9fbb55002148d45a8b7189793f80302d4a11df14ec53866210239210aba5f9b1187474420c31f2916a3bd155153381127ac0a1b152a553b2fc5a9037e13275ab02d8c444a21581ab363b48592bdeceba3fcfb513e87382ea325020bc26eb4c4f298b567817a4ea49a4dd8130ed87680a4361ebb13e4b99bda290b65c22fba2b41ac0197bfc4b8455171ade35dd216c67ce8818de47b0029ca16143c8fa60701a45aa260b3d858abe4e83a89a84fe8c851ded55812a7944079c7efc74953296177fa6d90040355eb260b256ef96626b8e45d9c21037f53c165fc3495e56fc781babc7187ebc0cf1631a2ed0b54f0d21c861c6e14336c1c2b291c309448340954964409f65d1989801fa94b0e746a608009c8423e23250893e780e109971c594f7a49b6d5f486b0ea9b67324e589a2da67a150c4e49a468b9ceff4b2c1b63f2de6fca917268825596db3ffc97e47db32c7717261345d0279aa12dcd47ece910a330b8fe82d8d78e289d07cc7c001d002045469aecc9ae7572c35973f587d3f9ce5ceae4101fe7ebb739f0342114cc321a00120000fe0d00ba00000100013c002016c54f953eee84c5cc092d1c7c10f8b1438e4a26f5811b3ebd0947b2d8dd577a009022312bbc6aa58451595bca5207396e2f702ed0914f4d0157de18f6b9c845b57571e55e9458cefdce40382c01988c54687d9109b5700e02d5bb82f29f1129b3a44f942825cf1425861aa996763c00f2e71f02b98c67c9e56c5358856250461c857950f51409897e16d02a075c66353d3cb74a67f12444426d67ca3fe6b5900df15eda2a362c0c54057d1d83dc9f5129c6001b00030200020023000044cd00050003026832002d00020101002b0007066a6a03040303000b000201005a5a000100",
            "extensionOrder": [
              "GREASE",
              65281,
              51764,
              16,
              10,
              5,
              23,
              13,
              0,
              51,
              18,
              65037,
              27,
              35,
              17613,
              45,
              43,
              11,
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
              "41":
                "00c600c032c0f39aadebf82422c36dba4911028c40256d5735908255f46c009ffa5ed8efeb7c3be3d81d9e714d60b1e80ca817db9562f6bd7bd95dc3dcdf69b4e17679d09e8599ecc5ff205d291e0ed1a5adba4f2b2b5dddb9cbc62252ea5a8006d4867a5b59dc39b4452c9a8f984105ef9e0a8176386df57afe422cabc5ace35bde46ce3c210bc282f13a5d1326e6e871c84925792debcfe9b3277ad681dcef276f4afa1ede94748464b7cfd43ce172cbb10392ccad9aaad947748517c3cfb89b52175d492778330021207c77bc23e427152ec806821b9246ffa0089912fb8d2f997efa68b8c6d74c2db7",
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
          "from": "proxy",
          "evidence": {
            "records":
              "16030108c7010008c30303812cab5dcc85f89d2ea24b5ac742b06691ee95bbffa7ccf142c7e661ffb81b02205e94a1448694ba83e8796886d42f172ff8269c940b57485f8b3816ebd45e2cc100209a9a130113021303c02bc02fc02cc030cca9cca8c013c014009c009d002f00350100085aaaaa0000002d0002010144cd000500030268320000000e000c0000096c6f63616c686f7374001700000010000e000c02683208687474702f312e31001b000302000200120000000500050100000000fe0d011a00000100018600200c479aa5a727a9a4374d9e779a401b85df15ba18f84b926d32abb104c0bafc3700f03a6a2cb220b018ed477a1201e860b60f0d8e8b3a7cd34ae98e358d3274114d6ba80e1580f5f1cde8ffb05d2273a415e0644343551217939bde0fd8fe987eab2dd1945c8eade7941f51a522886d834ccc9da6987704bbb438b347002d3872d80beba6ff5d146c7656a5c911036714de3207eda5d74f5f8d127ac48bead834cbd730a7bc68beff360f9bf253614445e084494b5beddab80e983aee7b0b7f6138ccb149441d86aebfaf54005d0b5ce9ea3038c5272bbe25808198a60447bb5ebb6845a3b9d0d9ca5e40ee47790ba6374878fcc975f15e044797d6a2585851bdb5796653844bdaa8e2beb5ccd4ac2896bec8000b00020100002b0007067a7a03040303003304ef04ed8a8a00010011ec04c0a74a19cfaa8b76b0a5dba2a7acc801418a2b66995fa7192faa092dd8680d224236d6003b51c9cdefebccaacac1d87b7cc2623f5746b99df985bcca2299546a76cb9c3620287c943f422065d141189e905dfbf99b74503f4867576c747ddd44aba1f0cb608ca3d0c16e9f45361d546af1f982f9fb06025124d088a9681b75af7313099bbfde39b3772aa06fbb65022a6137277fa26335d2d11c589c9d8168a451639abbe899cffc3c3b10af59025b97e7286b7a89dee34b51a3af24f100afd189b82906890c5ce7a1ba8778bc854442a03446d3dabe8911372d73a9eb71afcf3953d746bb075ab187eb068890aeda46cb3e222e56ac2ecdd316fc41aa0d12b271c773e7259c940c1877ba54a873c611cc9282a79e42904ba8bc2eeeb8886497284dbaafa060a5b292ceb4a296c988266a7ba679d387a7e94ecdd13aaef17300125f06991de9a09434566be5d110dab770ac19a8d5570ab3c69a05d10a3024b9c20a4ef65505de49c8d8975f22cc6b80d16cd93bc83dec5eee96510559a163671d0731c00d885fc9397689d2ccb3014eeec5b6ea0411e0412cf706d0ffb7431a905cd539043bb3c5eaecbf5fa934e0533913716d50816d25ca310f1b8cd7f34fbba50d72643549970d2ea26c8d35a9cf2c93bec85541a72edeca5ea269a2756aa41208cdda447290517151cc302c96a518f16f8c4a2de2dc945f548334a8974fd9250203182df38846b2778045c169b8a2fee5857cd932c0e05c4d3386802362ae836a89986799b83f9b231c3800cc358a5590f19949869dd00abf80612693bcba2dc94af337ce43a2aecfe8b2f14211c3e6b5b5442618a4bcb29a9ede4c7073b85b39d747c66a560044aa79cb934b4750705121778301601814f454c4485774204a2fe4273f9ae40b437718ffca77d4060b7891afa9167c38d31accf73a443c019d3bce7bb116e962ba0725a6e533c161971b97d9b307b2cdf4551b6f46718e189826232de2cc74f0f2900f727004402bed940108423fe2e84cc0aaab3658420886b27e2674f9f61f28004af38586a522671563978592266618407a03cb3ed466eaab35333a544e538f5df18e8fc6b963fc9cdefba63a9788e75717a3b9565324a3782816a0f3823e3908363c321197533a066c6a974fcc4acdf46cb76af843e7a34251acc72a42301769888e5b76cfd3c16e0b4ed6da6f6400a07044b24b506f4b96a91a369cb8d024caa14c41f321ffb5adec4c7bf6c762326071fb9008bb5734c6f73ca0305562468b45c5299016a1633c81ac105c5d561b2475990e6b5f61a55902c1590a733481d8949111c65c44b9637b8346312d0f913f64569ae8f63b8f8ca46050bc621492efb745f4011dda21cc108890282ac1ad2a6887094132729bdbe426cbb09e79f685a096604dc5119406615a540b710cc82fc68ca3636c9ae0ba6e09ae3667b2bd641155ea528bc0607d150f6e56cc09d0604125158ac349abd08da904591ad570c070ab239935af932b9ca376867706ec60c07a2437e763332353bac7b8b068e98a4e60875d106e4f2c728a0c1f96fb1947409ae7d68ea9f626a4a732d1a850f79bba01d31cbd0506f93bb732daab19c5bd5302b52bf1c9098e911607748c9215c56f13f75b602c25306582de808b1457c4d32ece936462b730db2248383cb51e827434c5fcf6638f889169221d5f76cb770899f50f5f76001d002098ec924f4b836ca6c77dfe360d01e80abd248518defcd9fbcc0323af124d1e4a000d001a00186a6a0904090509060403080404010503080505010806060100230000000a000c000a8a8a11ec001d00170018ff01000100ca3400ba00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f5a5a000100002900eb00c600c032c0f39aadebf82422c36dba4911028c40256d5735908255f46c009ffa5ed8efeb7c3be3d81d9e714d60b1e80ca817db9562f6bd7bd95dc3dcdf69b4e17679d09e8599ecc5ff205d291e0ed1a5adba4f2b2b5dddb9cbc62252ea5a8006d4867a5b59dc39b4452c9a8f984105ef9e0a8176386df57afe422cabc5ace35bde46ce3c210bc282f13a5d1326e6e871c84925792debcfe9b3277ad681dcef276f4afa1ede94748464b7cfd43ce172cbb10392ccad9aaad947748517c3cfb89b52175d492778330021207c77bc23e427152ec806821b9246ffa0089912fb8d2f997efa68b8c6d74c2db7",
            "extensionOrder": [
              "GREASE",
              45,
              17613,
              0,
              23,
              16,
              27,
              18,
              5,
              65037,
              11,
              43,
              51,
              13,
              35,
              10,
              65281,
              51764,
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
          "from": "proxy"
        }
      ],
      "abandoned": [
        "after its TLS handshake, before HTTP/2"
      ]
    },
    "proxied": [
      {
        "method": "CONNECT",
        "target": "tls-site",
        "headers": [
          [
            "Host",
            "tls-site"
          ],
          [
            "Proxy-Connection",
            "keep-alive"
          ],
          [
            "User-Agent",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36"
          ]
        ],
        "from": "browser",
        "credentials": false
      },
      {
        "method": "CONNECT",
        "target": "tls-site",
        "headers": [
          [
            "Host",
            "tls-site"
          ],
          [
            "Proxy-Connection",
            "keep-alive"
          ],
          [
            "User-Agent",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36"
          ]
        ],
        "from": "browser",
        "credentials": false
      }
    ]
  },
  "withoutInfobar": {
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
          "from": "proxy",
          "evidence": {
            "records":
              "16030107b8010007b40303c254d9f66b54be973c4c1604d3b4dfcbf8e08e35455d615f3971241fe5c3329e20768cfc55404bf14cf2aa0b0782db69a4b672010ceec4543e8cb66a654b51a75500204a4a130113021303c02bc02fc02cc030cca9cca8c013c014009c009d002f00350100074b4a4a00000010000e000c02683208687474702f312e31002d000201010000000e000c0000096c6f63616c686f7374fe0d00fa0000010001090020e62659f7ac55eefabd60da5345bd4451d5fa47da873f474b6428851fa791635000d00d96652a744a5f3e59aa102c902e09eef0790f34e9f6f6ee452fdeb43023b98356bb3be2f24d8481acb40d28f9f09cc21cffc8cf21fcfa483adc3661a2e323424a10c47e11b25e4b0246b4847d228a180e8a141186e9ae5c676973ddc6fae36fd2cd719a59be9a3ab8a38f28dde105c3ab2d30ae3560f8130d3f0a25eb48f43b576649cacbc086e23c5be14d55dec711ff1f9833d771a180061ac63f027131bc969cbf3d5d14ff6fba530dbf064f93c09eca8ba1704268ba46c9af2ee65d827ecee34c8cba8ed0c0fee43cdee6b595960017000044cd00050003026832000500050100000000000a000c000a7a7a11ec001d0017001800120000003304ef04ed7a7a00010011ec04c0b2612f51f1257b62a074f0ca59b89514a835aec077b6800fd1a678701abfb51b181f38585d9c39b35c530651a3707952588a71931b3905b9c32ef11b9c1834f770218b649159cbb95f3995db157130761c84291ef9528423341f837372a8484abe59b866dac9c195ae802a24bf219648f107e40c69a4db94741bbdad1b2723a291c6940e7448b5e395616a66a431dcc8f71a00113342d806588afac636eb57fca3245a903f1d62297b509a72b73b8d417d6db0a8ff066166f3aa1741563700cba7c0afade56aa47a3ba5e039846c16fdcc13c7cc9574cccc3ed6bcac5ca9a87703197776b564cbd8e81d67c10b816071b3b792f5b5a658389186d60dee553e5f8126af68054561ab14a539417556a580719f5a22a00b98670c5b9ea969a26055e5a936241a7fdf1c0747ba8b1db965090180f6b98229a41c430a9cc17b69396ab8791448639b89d95b8e1d634e152307b219c6feb788b8c43f2fb42245547480a801afbca1889b51f7fb72b82772bb070f58a49088f83d57997d7eb64e8914263d7a509dc767be7a00b1b904475b546687b922d9753504c432613f72e7a875db0d290533e9f6b0d8d3181c8574a8c801c149868713c57dc5b9d39628d3b03b314572b0a69c4a434c10d3b2a2b930c1f6b7d310c0dd5a2910378823ec184fb810809a0f76e077e4c43ce6695c78510529f17db2f05a4259314a4a18b21719fbf3a7de76305dbaccbfb38a442070f4c8a2e5e166b5b7add05bad65b4b12d703853c535050c3f5dc61926f19c8290644fdab6e27278eba06e45759f15e475f258ba2aa9ab21d54a87e858a3fc8dd78409ffe0b23f3ca3c1aac96d666d9e08383a60487504b6f4805203236c3cbb2426901590e94ef14626a963ae745a95a85995bb801537941c802632630694f30816a570ca5ab6017a96caa423085d3a08b3834f08739aca10cd8dbc8848c80f41ac1b88d0bf64a752af62505935224d6c653f40a6d9b86b716a395589ce808a6b76017e95d290de6449ccfc20dfbb25f82cadc3c7cc58926352286e8e889be0031670e2a7bbc8490bab5bf2b01f11b1b6698736fca274f00c2217c000346c41b2048e2adc3ad05ab7e5208b9b2473879a858cb79c9ab64e8fc93ab5049e2fa28b5f7183968a3ac982a60357a8976a0518fcb71708c377ea8a6506582c9364fc3cb45de0a61abcc6d1123d16ea33925792a7fc91c5ea7fd6621daf01489d25610c85575ba938bd3a012ea93660c6b686a41bc78b9eceb0c8577caf7b453f6d6318af998e30f875fabab60839ce1027042eabbade68c226cb929ff04731424f4a28675eb701e79539de9c7d3feaa54f3b1de2e7cb113006d0c22f30e46029348a0c756f6ad4643b37883fa5890ec53286459984f467bae23829a7757b8c12df0aa5497686c86b3daa638c4804c3687620870200b3e73a52108e5985b927439a63816772878e4eb45b8bb7862f08a9d3c2a2227734cac93cdfb32364543250e2c127db501a276520a815a0daac5d5a7860033ffc64322dba2129c485f2e42af581882f1474f0a859d46583cd014caed070429b7c3528138df95955d32e10b7bac84122582c3d758a30d3165935a56084da17b1625a172dc0dcaaae302e64aa88ebec6fab819efca1583c632a1b2e5a66d8ba70294d4f42c2cadbedc2d1b90132c59df3bc9e5975d219c1a81b13a05fe3b5dc049220001d002079177f3257c7ccef6629d17bb8ccb8473105e6ea655fe70a4b7890e3ab81780dff01000100002b0007063a3a03040303000d001a00180a0a0904090509060403080404010503080505010806060100230000ca3400ba00b80582df1302010582df1302060582df13020d0582df13020e0582df13020f0582df1302120582df1302130582df13021408839a648c9b2d010708839a648c9b2d010808839a648c9b2d010908839a648c9b2d010a08839a648c9b2d010b08839a648c9b2d010c08839a648c9b2d010d08839a648c9b2d011208839a648c9b2d011304d679090104d679090404d679090504d679090604d679090704d679090804d679090a04d679090b04d679090c04d679090d04d679090f000b00020100001b00030200026a6a000100",
            "extensionOrder": [
              "GREASE",
              16,
              45,
              0,
              65037,
              23,
              17613,
              5,
              10,
              18,
              51,
              65281,
              43,
              13,
              35,
              51764,
              11,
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
          "from": "proxy"
        }
      ],
      "abandoned": []
    },
    "proxied": [
      {
        "method": "CONNECT",
        "target": "tls-site",
        "headers": [
          [
            "Host",
            "tls-site"
          ],
          [
            "Proxy-Connection",
            "keep-alive"
          ],
          [
            "User-Agent",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/154.0.0.0 Safari/537.36"
          ]
        ],
        "from": "browser",
        "credentials": false
      }
    ]
  }
}
