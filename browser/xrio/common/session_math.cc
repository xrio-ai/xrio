// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/common/session_math.h"

#include <atomic>
#include <cmath>

#include "xrio/common/windows_math.h"

namespace xrio {
namespace {

// Each calls the C library's overload for its type, as the call sites did
// before they asked the switchboard.
constexpr SessionMathFunctions kSystemFunctions = {
    .log = [](double x) { return std::log(x); },
    .log2 = [](double x) { return std::log2(x); },
    .exp = [](double x) { return std::exp(x); },
    .pow = [](double base,
              double exponent) { return std::pow(base, exponent); },
    .hypot = [](double x, double y) { return std::hypot(x, y); },
    .sin = [](double x) { return std::sin(x); },
    .cos = [](double x) { return std::cos(x); },
    .tan = [](double x) { return std::tan(x); },
    .asin = [](double x) { return std::asin(x); },
    .acos = [](double x) { return std::acos(x); },
    .atan = [](double x) { return std::atan(x); },
    .atan2 = [](double y, double x) { return std::atan2(y, x); },
    .log2f = [](float x) { return std::log2(x); },
    .exp2f = [](float x) { return std::exp2(x); },
    .powf = [](float base, float exponent) { return std::pow(base, exponent); },
    .hypotf = [](float x, float y) { return std::hypot(x, y); },
    .sinf = [](float x) { return std::sin(x); },
    .cosf = [](float x) { return std::cos(x); },
    .tanf = [](float x) { return std::tan(x); },
    .acosf = [](float x) { return std::acos(x); },
    .atan2f = [](float y, float x) { return std::atan2(y, x); },
};

constexpr SessionMathFunctions kWindowsFunctions = {
    .log = &WindowsLog,
    .log2 = &WindowsLog2,
    .exp = &WindowsExp,
    .pow = &WindowsPow,
    .hypot = &WindowsHypot,
    .sin = &WindowsSin,
    .cos = &WindowsCos,
    .tan = &WindowsTan,
    .asin = &WindowsAsin,
    .acos = &WindowsAcos,
    .atan = &WindowsAtan,
    .atan2 = &WindowsAtan2,
    .log2f = &WindowsLog2f,
    .exp2f = &WindowsExp2f,
    .powf = &WindowsPowf,
    .hypotf = &WindowsHypotf,
    .sinf = &WindowsSinf,
    .cosf = &WindowsCosf,
    .tanf = &WindowsTanf,
    .acosf = &WindowsAcosf,
    .atan2f = &WindowsAtan2f,
};

// Written once at start-up and read on every thread that computes for a page,
// the audio thread's every sample among them, so a relaxed atomic: it orders
// nothing else.
std::atomic<SessionMathLibrary> g_library{SessionMathLibrary::kSystem};

}  // namespace

void SetSessionMathLibrary(SessionMathLibrary library) {
  g_library.store(library, std::memory_order_relaxed);
}

SessionMathLibrary GetSessionMathLibrary() {
  return g_library.load(std::memory_order_relaxed);
}

const SessionMathFunctions& SessionMathFunctionsOf(SessionMathLibrary library) {
  return library == SessionMathLibrary::kWindows ? kWindowsFunctions
                                                 : kSystemFunctions;
}

const SessionMathFunctions& CurrentSessionMathFunctions() {
  return SessionMathFunctionsOf(GetSessionMathLibrary());
}

double SessionLog(double x) {
  return CurrentSessionMathFunctions().log(x);
}

double SessionLog2(double x) {
  return CurrentSessionMathFunctions().log2(x);
}

double SessionExp(double x) {
  return CurrentSessionMathFunctions().exp(x);
}

double SessionPow(double base, double exponent) {
  return CurrentSessionMathFunctions().pow(base, exponent);
}

double SessionHypot(double x, double y) {
  return CurrentSessionMathFunctions().hypot(x, y);
}

double SessionSin(double x) {
  return CurrentSessionMathFunctions().sin(x);
}

double SessionCos(double x) {
  return CurrentSessionMathFunctions().cos(x);
}

double SessionTan(double x) {
  return CurrentSessionMathFunctions().tan(x);
}

double SessionAsin(double x) {
  return CurrentSessionMathFunctions().asin(x);
}

double SessionAcos(double x) {
  return CurrentSessionMathFunctions().acos(x);
}

double SessionAtan(double x) {
  return CurrentSessionMathFunctions().atan(x);
}

double SessionAtan2(double y, double x) {
  return CurrentSessionMathFunctions().atan2(y, x);
}

float SessionLog2f(float x) {
  return CurrentSessionMathFunctions().log2f(x);
}

float SessionExp2f(float x) {
  return CurrentSessionMathFunctions().exp2f(x);
}

float SessionPowf(float base, float exponent) {
  return CurrentSessionMathFunctions().powf(base, exponent);
}

float SessionHypotf(float x, float y) {
  return CurrentSessionMathFunctions().hypotf(x, y);
}

float SessionSinf(float x) {
  return CurrentSessionMathFunctions().sinf(x);
}

float SessionCosf(float x) {
  return CurrentSessionMathFunctions().cosf(x);
}

float SessionTanf(float x) {
  return CurrentSessionMathFunctions().tanf(x);
}

float SessionAcosf(float x) {
  return CurrentSessionMathFunctions().acosf(x);
}

float SessionAtan2f(float y, float x) {
  return CurrentSessionMathFunctions().atan2f(y, x);
}

}  // namespace xrio
