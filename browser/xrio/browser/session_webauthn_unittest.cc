// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. A Session's WebAuthn capability answers wait
// as Chrome on its system's do; these tests hold answers on a mock clock, as
// the browser holds getClientCapabilities(), and read when each arrives.
#include "xrio/browser/session_webauthn.h"

#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/test/task_environment.h"
#include "base/time/time.h"
#include "content/public/test/browser_task_environment.h"
#include "content/public/test/test_browser_context.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/persona.h"

namespace content {
namespace {

// A context holding a Session's settings for `persona`, attached before any
// frame exists in it, as Xrio.createSessionContext attaches them.
std::unique_ptr<TestBrowserContext> AttachPersona(xrio::Persona persona) {
  auto context = std::make_unique<TestBrowserContext>();
  xrio::SessionSettings::Attach(
      *context, std::make_unique<xrio::SessionSettings>(
                    xrio::AdmittedPersona{std::move(persona),
                                          xrio::SessionWindowGeometry()},
                    std::nullopt, std::nullopt));
  return context;
}

std::unique_ptr<TestBrowserContext> CreateWindowsSession() {
  xrio::Persona persona;
  persona.operating_system.name = "windows";
  return AttachPersona(std::move(persona));
}

std::unique_ptr<TestBrowserContext> CreateLinuxSession() {
  xrio::Persona persona;
  persona.operating_system.name = "linux";
  persona.linux_desktop = xrio::PersonaLinuxDesktop{
      .display_server = "wayland",
      .font_set = "ubuntu-26.04",
      .system_ui_family = "Ubuntu Sans",
      .frame = {.width = 24, .height = 112},
      .selection = {.background = "#f9ccbc", .foreground = "#000000"},
      .keyboard_layout = "us"};
  return AttachPersona(std::move(persona));
}

// The answer's arguments stand in for getClientCapabilities()'s, a vector the
// held answer moves, as it moves the browser's.
using Answer = base::OnceCallback<void(std::vector<std::string>)>;

// One held call: whether its answer has arrived, and what it carried.
struct Call {
  bool answered = false;
  std::vector<std::string> capabilities;
};

class SessionWebAuthnTest : public testing::Test {
 protected:
  // Asks for the capabilities in `context`, as the browser does when a page
  // calls getClientCapabilities(), and answers at once, as Chromium's own
  // checks do in a Session; the hold then decides when the page hears it.
  void Ask(BrowserContext& context, Call& call) {
    Answer answer = base::BindOnce(
        [](Call* call, std::vector<std::string> capabilities) {
          call->answered = true;
          call->capabilities = std::move(capabilities);
        },
        &call);
    xrio::HoldSessionCapabilities(context, std::move(answer))
        .Run({"hybridTransport"});
  }

  void Advance(base::TimeDelta delta) {
    task_environment_.FastForwardBy(delta);
  }

 private:
  BrowserTaskEnvironment task_environment_{
      base::test::TaskEnvironment::TimeSource::MOCK_TIME};
};

TEST_F(SessionWebAuthnTest, SessionsAnswerAsTheirSystemsChrome) {
  auto windows = CreateWindowsSession();
  auto linux_session = CreateLinuxSession();
  TestBrowserContext plain;
  EXPECT_EQ(xrio::SessionPlatformAuthenticatorAvailable(*windows), true);
  EXPECT_EQ(xrio::SessionHybridTransportSupported(*windows), true);
  EXPECT_EQ(xrio::SessionPlatformAuthenticatorAvailable(*linux_session), false);
  EXPECT_EQ(xrio::SessionHybridTransportSupported(*linux_session), false);
  EXPECT_EQ(xrio::SessionPlatformAuthenticatorAvailable(plain), std::nullopt);
  EXPECT_EQ(xrio::SessionHybridTransportSupported(plain), std::nullopt);
}

TEST_F(SessionWebAuthnTest, AWindowsSessionsFirstCallWaitsAndLaterOnesDoNot) {
  auto windows = CreateWindowsSession();
  Call first;
  Ask(*windows, first);
  Advance(base::Seconds(1));
  // A call while the first waits answers with it.
  Call during;
  Ask(*windows, during);
  Advance(xrio::kWindowsCapabilitiesDelay - base::Seconds(1) -
          base::Milliseconds(1));
  EXPECT_FALSE(first.answered);
  EXPECT_FALSE(during.answered);
  Advance(base::Milliseconds(1));
  EXPECT_TRUE(first.answered);
  EXPECT_TRUE(during.answered);
  EXPECT_EQ(first.capabilities, std::vector<std::string>{"hybridTransport"});
  // A call after the first's answer answers at once.
  Call later;
  Ask(*windows, later);
  EXPECT_TRUE(later.answered);
}

TEST_F(SessionWebAuthnTest, EachWindowsSessionWaitsOnItsOwnFirstCall) {
  auto first_session = CreateWindowsSession();
  Call first;
  Ask(*first_session, first);
  Advance(xrio::kWindowsCapabilitiesDelay);
  ASSERT_TRUE(first.answered);
  // Another Session's first call waits, though the first Session's did.
  auto second_session = CreateWindowsSession();
  Call second;
  Ask(*second_session, second);
  EXPECT_FALSE(second.answered);
  Advance(xrio::kWindowsCapabilitiesDelay);
  EXPECT_TRUE(second.answered);
}

TEST_F(SessionWebAuthnTest, ALinuxSessionAnswersOnceItIsOldEnough) {
  auto linux_session = CreateLinuxSession();
  Advance(base::Seconds(5));
  Call early;
  Ask(*linux_session, early);
  Advance(xrio::kLinuxCapabilitiesAge - base::Seconds(5) -
          base::Milliseconds(1));
  EXPECT_FALSE(early.answered);
  Advance(base::Milliseconds(1));
  EXPECT_TRUE(early.answered);
  // Once the Session is that old, a call answers at once.
  Call later;
  Ask(*linux_session, later);
  EXPECT_TRUE(later.answered);
  // A Linux Session made later waits from its own start.
  auto newer = CreateLinuxSession();
  Call newer_call;
  Ask(*newer, newer_call);
  EXPECT_FALSE(newer_call.answered);
  Advance(xrio::kLinuxCapabilitiesAge);
  EXPECT_TRUE(newer_call.answered);
}

// A Linux Session's wait counts from before the browser derives its
// Persona's values, so the time they take is part of the wait. No clock is
// read while they are derived, so the order shows only in the settings
// themselves: members are built in the order they are declared, and members
// of the same access lie at rising addresses in that order.
TEST_F(SessionWebAuthnTest, ALinuxSessionsWaitStartsBeforeItsPersonaIsDerived) {
  const xrio::SessionSettings settings(
      xrio::AdmittedPersona{xrio::Persona(), xrio::SessionWindowGeometry()},
      std::nullopt, std::nullopt);
  EXPECT_LT(reinterpret_cast<uintptr_t>(&settings.created),
            reinterpret_cast<uintptr_t>(&settings.presented));
}

TEST_F(SessionWebAuthnTest, AContextWithoutAPersonaAnswersAtOnce) {
  TestBrowserContext plain;
  Call call;
  Ask(plain, call);
  EXPECT_TRUE(call.answered);
}

// A Session without a Persona presents the machine, so it answers as Chrome
// there does, at once.
TEST_F(SessionWebAuthnTest, ASessionWithoutAPersonaAnswersAtOnce) {
  TestBrowserContext machine;
  xrio::SessionSettings::Attach(machine,
                                std::make_unique<xrio::SessionSettings>(
                                    std::nullopt, std::nullopt, std::nullopt));
  Call call;
  Ask(machine, call);
  EXPECT_TRUE(call.answered);
  EXPECT_FALSE(xrio::SessionPlatformAuthenticatorAvailable(machine));
  EXPECT_FALSE(xrio::SessionHybridTransportSupported(machine));
}

TEST_F(SessionWebAuthnTest, AnAnswerOutlivesTheSessionThatHeldIt) {
  // The held answer keeps nothing of its context, so a Session that goes
  // while it waits leaves an answer that still runs, which a page's closed
  // pipe would drop.
  auto windows = CreateWindowsSession();
  auto linux_session = CreateLinuxSession();
  Call windows_call;
  Call linux_call;
  Ask(*windows, windows_call);
  Ask(*linux_session, linux_call);
  windows.reset();
  linux_session.reset();
  Advance(xrio::kLinuxCapabilitiesAge);
  EXPECT_TRUE(windows_call.answered);
  EXPECT_TRUE(linux_call.answered);
}

}  // namespace
}  // namespace content
