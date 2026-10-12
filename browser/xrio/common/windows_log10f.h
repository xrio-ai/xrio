// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_WINDOWS_LOG10F_H_
#define XRIO_COMMON_WINDOWS_LOG10F_H_

namespace xrio {

// log10f as Chrome on Windows x64 computes it on a processor with FMA3: a port
// of AMD's FMA3 implementation (aocl-libm-ose, src/isa/avx2/gas/
// log10f_fma3.S), step for step, in windows_log10f.cc. Of the candidates
// tried, it alone reproduced Chrome on Windows' analyser frequency data,
// where one value lies very near a tie and the correctly rounded result and
// glibc's round it the other way.
float WindowsLog10f(float x);

}  // namespace xrio

#endif  // XRIO_COMMON_WINDOWS_LOG10F_H_
