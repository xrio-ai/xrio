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
  // Chrome on Windows' library, from the functions in windows_math.h.
  kWindows,
};

// One library's functions, each named for its C library namesake, in a fixed
// table for each library.
struct SessionMathFunctions {
  double (*log)(double);
  double (*log2)(double);
  double (*exp)(double);
  double (*pow)(double, double);
  double (*hypot)(double, double);
  double (*sin)(double);
  double (*cos)(double);
  double (*tan)(double);
  double (*asin)(double);
  double (*acos)(double);
  double (*atan)(double);
  double (*atan2)(double, double);
  float (*log2f)(float);
  float (*exp2f)(float);
  float (*powf)(float, float);
  float (*hypotf)(float, float);
  float (*sinf)(float);
  float (*cosf)(float);
  float (*tanf)(float);
  float (*acosf)(float);
  float (*atan2f)(float, float);
};

// The table of `library`'s functions.
const SessionMathFunctions& SessionMathFunctionsOf(SessionMathLibrary library);

// The functions this process computes with, as `SessionMath().log(x)`: the
// system's library's. They depend on nothing but the C++ standard library,
// so that V8 can call them as well as Blink and ui/gfx.
const SessionMathFunctions& SessionMath();

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_MATH_H_
