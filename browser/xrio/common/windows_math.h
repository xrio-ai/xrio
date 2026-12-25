// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_WINDOWS_MATH_H_
#define XRIO_COMMON_WINDOWS_MATH_H_

namespace xrio {

// The C runtime math functions as Chrome on Windows x64 computes them: the
// FMA3 code of the UCRT that Chrome links, which every processor Windows 11
// supports takes. Each is defined in a file of its own, windows_<name>.cc,
// and is a pure function of its arguments, the same on every system Xrio
// Browser builds for. Arguments are in the C library's order.
double WindowsLog(double x);
double WindowsLog2(double x);
double WindowsExp(double x);
double WindowsPow(double base, double exponent);
double WindowsHypot(double x, double y);
double WindowsSin(double x);
double WindowsCos(double x);
double WindowsTan(double x);
double WindowsAsin(double x);
double WindowsAcos(double x);
double WindowsAtan(double x);
double WindowsAtan2(double y, double x);
float WindowsLog2f(float x);
float WindowsExp2f(float x);
float WindowsPowf(float base, float exponent);
float WindowsHypotf(float x, float y);
float WindowsSinf(float x);
float WindowsCosf(float x);
float WindowsTanf(float x);
float WindowsAcosf(float x);
float WindowsAtan2f(float y, float x);

}  // namespace xrio

#endif  // XRIO_COMMON_WINDOWS_MATH_H_
