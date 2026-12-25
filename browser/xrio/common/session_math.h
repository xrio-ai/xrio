// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_COMMON_SESSION_MATH_H_
#define XRIO_COMMON_SESSION_MATH_H_

namespace xrio {

// Whose math library gives the results a page can read exactly: CSS math
// functions, matrices, SVG path geometry, Math.pow and Web Audio's rendered
// samples. Libraries differ in the last bit of some results, and a page can
// read that bit, so a Session computes them as the system it presents does.
enum class SessionMathLibrary {
  // The library of the system Xrio Browser runs on.
  kSystem,
  // Chrome on Windows' library, from the ports in windows_math.h.
  kWindows,
};

// Chooses the library for this process. Called once, before any page code
// runs; every process that never calls it computes with kSystem.
void SetSessionMathLibrary(SessionMathLibrary library);

// The library this process computes with: kSystem until chosen otherwise.
SessionMathLibrary GetSessionMathLibrary();

// Each computes its C library namesake with the process's library. They
// depend on nothing but the C++ standard library, so that V8 can call them
// as well as Blink and ui/gfx.
double SessionLog(double x);
double SessionLog2(double x);
double SessionExp(double x);
double SessionPow(double base, double exponent);
double SessionHypot(double x, double y);
double SessionSin(double x);
double SessionCos(double x);
double SessionTan(double x);
double SessionAsin(double x);
double SessionAcos(double x);
double SessionAtan(double x);
double SessionAtan2(double y, double x);
float SessionLog2f(float x);
float SessionExp2f(float x);
float SessionPowf(float base, float exponent);
float SessionHypotf(float x, float y);
float SessionSinf(float x);
float SessionCosf(float x);
float SessionTanf(float x);
float SessionAcosf(float x);
float SessionAtan2f(float y, float x);

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_MATH_H_
