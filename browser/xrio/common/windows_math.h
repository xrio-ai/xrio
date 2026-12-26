// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_WINDOWS_MATH_H_
#define XRIO_COMMON_WINDOWS_MATH_H_

namespace xrio {

// The C runtime math functions a Session that presents Windows computes with.
// Each is defined in a file of its own, windows_<name>.cc, which holds either
// code that gives the results of the UCRT that Chrome on Windows x64 links,
// on its FMA3 path, the one a processor with FMA3 takes, on every system Xrio
// Browser builds for, or, until that code lands, a stub that returns the
// system's own result. Arguments are in the C library's order.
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
