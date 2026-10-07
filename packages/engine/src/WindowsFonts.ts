// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The font families Windows 10 installs, by the names CSS matches, from
 * Microsoft's list: https://learn.microsoft.com/en-us/typography/fonts/windows_10_font_list
 * DirectWrite makes a family of each name in a font file that CSS can match on
 * its own, such as "Yu Gothic UI" or Sitka's optical sizes.
 */
export const windows10Families: ReadonlyArray<string> = [
  "Arial",
  "Arial Black",
  "Bahnschrift",
  "Calibri",
  "Cambria",
  "Cambria Math",
  "Candara",
  "Comic Sans MS",
  "Consolas",
  "Constantia",
  "Corbel",
  "Courier New",
  "Ebrima",
  "Franklin Gothic Medium",
  "Gabriola",
  "Gadugi",
  "Georgia",
  "HoloLens MDL2 Assets",
  "Impact",
  "Ink Free",
  "Javanese Text",
  "Leelawadee UI",
  "Lucida Console",
  "Lucida Sans Unicode",
  "Malgun Gothic",
  "Marlett",
  "Microsoft Himalaya",
  "Microsoft JhengHei",
  "Microsoft JhengHei UI",
  "Microsoft New Tai Lue",
  "Microsoft PhagsPa",
  "Microsoft Sans Serif",
  "Microsoft Tai Le",
  "Microsoft YaHei",
  "Microsoft YaHei UI",
  "Microsoft Yi Baiti",
  "MingLiU-ExtB",
  "MingLiU_HKSCS-ExtB",
  "Mongolian Baiti",
  "MS Gothic",
  "MS PGothic",
  "MS UI Gothic",
  "MV Boli",
  "Myanmar Text",
  "Nirmala UI",
  "NSimSun",
  "Palatino Linotype",
  "PMingLiU-ExtB",
  "Segoe MDL2 Assets",
  "Segoe Print",
  "Segoe Script",
  "Segoe UI",
  "Segoe UI Emoji",
  "Segoe UI Historic",
  "Segoe UI Symbol",
  "SimSun",
  "SimSun-ExtB",
  "Sitka Banner",
  "Sitka Display",
  "Sitka Heading",
  "Sitka Small",
  "Sitka Subheading",
  "Sitka Text",
  "Sylfaen",
  "Symbol",
  "Tahoma",
  "Times New Roman",
  "Trebuchet MS",
  "Verdana",
  "Webdings",
  "Wingdings",
  "Yu Gothic",
  "Yu Gothic UI"
]

/**
 * The font families Windows 11 installs: Windows 10's and four more, from
 * Microsoft's list: https://learn.microsoft.com/en-us/typography/fonts/windows_11_font_list
 * CSS reaches Segoe UI Variable only by its three optical sizes. HoloLens MDL2
 * Assets is on Microsoft's list but was missing from a Windows 11 measured
 * with Chrome 154, so it is not counted as one Windows 11 always has.
 */
export const windows11Families: ReadonlyArray<string> = [
  ...windows10Families.filter((family) => family !== "HoloLens MDL2 Assets"),
  "Cascadia Code",
  "Cascadia Mono",
  "Segoe Fluent Icons",
  "Segoe UI Variable Display",
  "Segoe UI Variable Small",
  "Segoe UI Variable Text"
]

/**
 * The font families of Windows' supplemental font packs, which Windows adds
 * with a language, and Pan-European, which only a user adds, from Microsoft's
 * list: https://learn.microsoft.com/en-us/typography/fonts/windows_10_font_list
 */
export const packFamilies: ReadonlyArray<string> = [
  // Arabic
  "Aldhabi",
  "Andalus",
  "Arabic Typesetting",
  "Microsoft Uighur",
  "Sakkal Majalla",
  "Simplified Arabic",
  "Simplified Arabic Fixed",
  "Traditional Arabic",
  "Urdu Typesetting",
  // Bangla
  "Shonar Bangla",
  "Vrinda",
  // Canadian Aboriginal
  "Euphemia",
  // Cherokee
  "Plantagenet Cherokee",
  // Chinese Simplified
  "DengXian",
  "FangSong",
  "KaiTi",
  "SimHei",
  // Chinese Traditional
  "DFKai-SB",
  "MingLiU",
  "MingLiU_HKSCS",
  "PMingLiU",
  // Devanagari
  "Aparajita",
  "Kokila",
  "Mangal",
  "Sanskrit Text",
  "Utsaah",
  // Ethiopic
  "Nyala",
  // Gujarati
  "Shruti",
  // Gurmukhi
  "Raavi",
  // Hebrew
  "Aharoni",
  "Aharoni Bold",
  "David",
  "FrankRuehl",
  "Gisha",
  "Levenim MT",
  "Miriam",
  "Miriam Fixed",
  "Narkisim",
  "Rod",
  // Japanese
  "BIZ UDGothic",
  "BIZ UDMincho Medium",
  "BIZ UDPGothic",
  "BIZ UDPMincho Medium",
  "Meiryo",
  "Meiryo UI",
  "MS Mincho",
  "MS PMincho",
  "UD Digi Kyokasho N-B",
  "UD Digi Kyokasho N-R",
  "UD Digi Kyokasho NK-B",
  "UD Digi Kyokasho NK-R",
  "UD Digi Kyokasho NP-B",
  "UD Digi Kyokasho NP-R",
  "Yu Mincho",
  // Kannada
  "Tunga",
  // Khmer
  "DaunPenh",
  "Khmer UI",
  "MoolBoran",
  // Korean
  "Batang",
  "BatangChe",
  "Dotum",
  "DotumChe",
  "Gulim",
  "GulimChe",
  "Gungsuh",
  "GungsuhChe",
  // Lao
  "DokChampa",
  "Lao UI",
  // Malayalam
  "Kartika",
  // Odia
  "Kalinga",
  // Pan-European
  "Arial Nova",
  "Georgia Pro",
  "Gill Sans Nova",
  "Neue Haas Grotesk Text Pro",
  "Rockwell Nova",
  "Verdana Pro",
  // Sinhala
  "Iskoola Pota",
  // Syriac
  "Estrangelo Edessa",
  // Tamil
  "Latha",
  "Vijaya",
  // Telugu
  "Gautami",
  "Vani",
  // Thai
  "Angsana New",
  "AngsanaUPC",
  "Browallia New",
  "BrowalliaUPC",
  "Cordia New",
  "CordiaUPC",
  "DilleniaUPC",
  "EucrosiaUPC",
  "FreesiaUPC",
  "IrisUPC",
  "JasmineUPC",
  "KodchiangUPC",
  "Leelawadee",
  "LilyUPC"
]
