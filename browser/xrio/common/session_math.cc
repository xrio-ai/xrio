// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/common/session_math.h"

#include <atomic>
#include <cmath>

#include "xrio/common/windows_math.h"

namespace xrio {
namespace {

// Written once at start-up and read on every thread that computes for a page,
// the audio thread's every sample among them, so a relaxed atomic: it orders
// nothing else.
std::atomic<SessionMathLibrary> g_library{SessionMathLibrary::kSystem};

bool Windows() {
  return g_library.load(std::memory_order_relaxed) ==
         SessionMathLibrary::kWindows;
}

}  // namespace

void SetSessionMathLibrary(SessionMathLibrary library) {
  g_library.store(library, std::memory_order_relaxed);
}

SessionMathLibrary GetSessionMathLibrary() {
  return g_library.load(std::memory_order_relaxed);
}

double SessionLog(double x) {
  return Windows() ? WindowsLog(x) : std::log(x);
}

double SessionLog2(double x) {
  return Windows() ? WindowsLog2(x) : std::log2(x);
}

double SessionExp(double x) {
  return Windows() ? WindowsExp(x) : std::exp(x);
}

double SessionPow(double base, double exponent) {
  return Windows() ? WindowsPow(base, exponent) : std::pow(base, exponent);
}

double SessionHypot(double x, double y) {
  return Windows() ? WindowsHypot(x, y) : std::hypot(x, y);
}

double SessionSin(double x) {
  return Windows() ? WindowsSin(x) : std::sin(x);
}

double SessionCos(double x) {
  return Windows() ? WindowsCos(x) : std::cos(x);
}

double SessionTan(double x) {
  return Windows() ? WindowsTan(x) : std::tan(x);
}

double SessionAsin(double x) {
  return Windows() ? WindowsAsin(x) : std::asin(x);
}

double SessionAcos(double x) {
  return Windows() ? WindowsAcos(x) : std::acos(x);
}

double SessionAtan(double x) {
  return Windows() ? WindowsAtan(x) : std::atan(x);
}

double SessionAtan2(double y, double x) {
  return Windows() ? WindowsAtan2(y, x) : std::atan2(y, x);
}

float SessionLog2f(float x) {
  return Windows() ? WindowsLog2f(x) : std::log2(x);
}

float SessionExp2f(float x) {
  return Windows() ? WindowsExp2f(x) : std::exp2(x);
}

float SessionPowf(float base, float exponent) {
  return Windows() ? WindowsPowf(base, exponent) : std::pow(base, exponent);
}

float SessionHypotf(float x, float y) {
  return Windows() ? WindowsHypotf(x, y) : std::hypot(x, y);
}

float SessionSinf(float x) {
  return Windows() ? WindowsSinf(x) : std::sin(x);
}

float SessionCosf(float x) {
  return Windows() ? WindowsCosf(x) : std::cos(x);
}

float SessionTanf(float x) {
  return Windows() ? WindowsTanf(x) : std::tan(x);
}

float SessionAcosf(float x) {
  return Windows() ? WindowsAcosf(x) : std::acos(x);
}

float SessionAtan2f(float y, float x) {
  return Windows() ? WindowsAtan2f(y, x) : std::atan2(y, x);
}

}  // namespace xrio
