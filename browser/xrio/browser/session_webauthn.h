// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_WEBAUTHN_H_
#define XRIO_BROWSER_SESSION_WEBAUTHN_H_

#include <algorithm>
#include <optional>
#include <utility>

#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/location.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "content/common/content_export.h"

namespace content {
class BrowserContext;
}

namespace xrio {

// WebAuthn's client capabilities as Chrome on the Session's operating system
// answers them, whatever the host has, and when. A BrowserContext without
// Session settings keeps the host's answers, at once.
//
// A Windows Session has what Chrome on a Windows device with Windows Hello and
// Bluetooth reports: a user-verifying platform authenticator and the hybrid
// transport. Chrome there answered its first getClientCapabilities() in 0.4
// to 2.2 seconds on the device measured, and later ones at once, where its
// isUserVerifyingPlatformAuthenticatorAvailable() took 4 to 132 ms; by
// Chromium's source, the capabilities wait on the Bluetooth adapter, for the
// hybrid transport. A Session takes 2.2 seconds, the longest, counted from its
// first call. A Linux Session has neither, as Chrome on Linux without an
// adapter, and Chrome on a Linux desktop whose Bluetooth service never starts
// answers only once that service's start times out, 25 seconds after the
// browser starts; a Session answers once it is that old.

// How long the first getClientCapabilities() of a Windows Session waits, and
// those asked while it does.
inline constexpr base::TimeDelta kWindowsCapabilitiesDelay =
    base::Milliseconds(2200);
// How old a Linux Session is when it answers getClientCapabilities().
inline constexpr base::TimeDelta kLinuxCapabilitiesAge = base::Seconds(25);

// Whether a user-verifying platform authenticator is available, for
// isUserVerifyingPlatformAuthenticatorAvailable() and getClientCapabilities();
// nullopt keeps Chromium's answer.
CONTENT_EXPORT std::optional<bool> SessionPlatformAuthenticatorAvailable(
    const content::BrowserContext& context);

// Whether the hybrid transport is supported; nullopt keeps Chromium's answer.
CONTENT_EXPORT std::optional<bool> SessionHybridTransportSupported(
    const content::BrowserContext& context);

// How long a getClientCapabilities() asked now waits before it answers: zero
// for a BrowserContext without Session settings. A Windows Session's first
// call is recorded here, so each Session waits once.
CONTENT_EXPORT base::TimeDelta SessionCapabilitiesWait(
    content::BrowserContext& context);

// Gives `answer` its arguments once SessionCapabilitiesWait(), counted from
// this call, has passed, in a task posted to the sequence that gives
// Chromium's answer, with no further delay if the wait has passed by then.
// The held answer keeps no reference to the context: a frame or Session that
// goes while it waits leaves an answer its pipe drops.
template <typename... Args>
base::OnceCallback<void(Args...)> HoldSessionCapabilities(
    content::BrowserContext& context,
    base::OnceCallback<void(Args...)> answer) {
  const base::TimeDelta wait = SessionCapabilitiesWait(context);
  if (!wait.is_positive()) {
    return answer;
  }
  return base::BindOnce(
      [](base::TimeTicks due, base::OnceCallback<void(Args...)> answer,
         Args... args) {
        base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
            FROM_HERE, base::BindOnce(std::move(answer), std::move(args)...),
            std::max(due - base::TimeTicks::Now(), base::TimeDelta()));
      },
      base::TimeTicks::Now() + wait, std::move(answer));
}

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_WEBAUTHN_H_
