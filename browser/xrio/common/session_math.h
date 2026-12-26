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

// Chooses the library for this process. Called once, before any page code
// runs; every process that never calls it computes with kSystem.
void SetSessionMathLibrary(SessionMathLibrary library);

// The library this process computes with: kSystem until chosen otherwise.
SessionMathLibrary GetSessionMathLibrary();

// One library's functions, each named for its C library namesake. There is
// one fixed table for each library, and the choice above selects between
// them, so that nothing but the choice can be written.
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

// The functions this process computes with, those of its chosen library, as
// `SessionMath().log(x)`. They depend on nothing but the C++ standard
// library, so that V8 can call them as well as Blink and ui/gfx.
const SessionMathFunctions& SessionMath();

}  // namespace xrio

#endif  // XRIO_COMMON_SESSION_MATH_H_
