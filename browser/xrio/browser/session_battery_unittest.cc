// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. Pages read the battery through their frame's
// binder, so these tests bind it as a frame does and feed the device service a
// fake host battery in place of the host's own.
#include <limits>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "base/run_loop.h"
#include "base/test/test_future.h"
#include "content/browser/browser_interface_binders.h"
#include "content/browser/renderer_host/render_frame_host_impl.h"
#include "content/public/browser/site_instance.h"
#include "content/public/test/navigation_simulator.h"
#include "content/public/test/test_browser_context.h"
#include "content/test/test_render_view_host.h"
#include "content/test/test_web_contents.h"
#include "mojo/public/cpp/bindings/binder_map.h"
#include "mojo/public/cpp/bindings/generic_pending_receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
// The device service's battery target is visible only to the service, but
// its test hook is the one place a fake can replace the host's battery.
#include "services/device/battery/battery_status_manager.h"  // nogncheck
#include "services/device/battery/battery_status_service.h"  // nogncheck
#include "services/device/public/mojom/battery_monitor.mojom.h"
#include "services/device/public/mojom/battery_status.mojom.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/persona.h"

namespace content {
namespace {

using device::mojom::BatteryMonitor;
using device::mojom::BatteryStatus;
using device::mojom::BatteryStatusPtr;

constexpr double kInfinity = std::numeric_limits<double>::infinity();

// Stands in for the host's battery, which Linux reads from UPower. The device
// service hears of a change through the same callback a real manager calls.
class FakeHostBattery final : public device::BatteryStatusManager {
 public:
  explicit FakeHostBattery(BatteryStatus status) : status_(status) {}

  static void Change(const BatteryStatus& status) {
    device::BatteryStatusService::GetInstance()
        ->GetUpdateCallbackForTesting()
        .Run(status);
  }

  bool StartListeningBatteryChange() override {
    Change(status_);
    return true;
  }
  void StopListeningBatteryChange() override {}

 private:
  const BatteryStatus status_;
};

// A Session's settings are attached to its context before any frame exists
// in it; the battery reads nothing from the Persona or its window.
std::unique_ptr<TestBrowserContext> CreateSessionContext(std::string id) {
  xrio::Persona persona;
  persona.id = std::move(id);
  auto context = std::make_unique<TestBrowserContext>();
  xrio::SessionSettings::Attach(
      *context, std::make_unique<xrio::SessionSettings>(
                    xrio::AdmittedPersona{std::move(persona),
                                          xrio::SessionWindowGeometry()},
                    std::nullopt, std::nullopt));
  return context;
}

// Binds the battery through the frame's own binders, as its document does.
mojo::Remote<BatteryMonitor> BindBatteryMonitor(RenderFrameHost* frame) {
  auto* host = static_cast<RenderFrameHostImpl*>(frame);
  mojo::BinderMapWithContext<RenderFrameHost*> binders;
  internal::PopulateBinderMapWithContext(host, &binders);
  mojo::Remote<BatteryMonitor> monitor;
  mojo::GenericPendingReceiver receiver(monitor.BindNewPipeAndPassReceiver());
  EXPECT_TRUE(binders.TryBind(internal::GetContextForHost(host), &receiver));
  return monitor;
}

BatteryStatusPtr QueryNextStatus(mojo::Remote<BatteryMonitor>& monitor) {
  base::test::TestFuture<BatteryStatusPtr> status;
  monitor->QueryNextStatus(status.GetCallback());
  return status.Take();
}

class SessionBatteryTest : public RenderViewHostImplTestHarness {
 protected:
  void TearDown() override;
};

void SessionBatteryTest::TearDown() {
  // The service is a process-wide singleton: let the closed monitors
  // unsubscribe, then give it back its host manager for later tests.
  base::RunLoop().RunUntilIdle();
  device::BatteryStatusService::GetInstance()->SetBatteryManagerForTesting(
      nullptr);
  RenderViewHostImplTestHarness::TearDown();
}

TEST_F(SessionBatteryTest, SessionsKeepAFullBatteryOnMainsPower) {
  const BatteryStatus full_on_mains;
  const BatteryStatus discharging(/*charging=*/false,
                                  /*charging_time=*/kInfinity,
                                  /*discharging_time=*/5400, /*level=*/0.42);
  const BatteryStatus charging(/*charging=*/true, /*charging_time=*/1200,
                               /*discharging_time=*/kInfinity, /*level=*/0.61);
  device::BatteryStatusService::GetInstance()->SetBatteryManagerForTesting(
      std::make_unique<FakeHostBattery>(discharging));

  NavigateAndCommit(GURL("https://regular.test/"));
  auto regular_monitor = BindBatteryMonitor(main_test_rfh());
  // The fake reaches pages outside Sessions, so it stands for the host here.
  EXPECT_EQ(*QueryNextStatus(regular_monitor), discharging);

  std::vector<std::unique_ptr<TestBrowserContext>> session_contexts;
  std::vector<std::unique_ptr<TestWebContents>> pages;
  std::vector<mojo::Remote<BatteryMonitor>> session_monitors;
  for (const char* id : {"session-a", "session-b"}) {
    auto& context = session_contexts.emplace_back(CreateSessionContext(id));
    auto& page = pages.emplace_back(TestWebContents::Create(
        context.get(), SiteInstance::Create(context.get())));
    NavigationSimulator::NavigateAndCommitFromBrowser(
        page.get(), GURL("https://session.test/"));
    session_monitors.push_back(BindBatteryMonitor(page->GetPrimaryMainFrame()));
    EXPECT_EQ(*QueryNextStatus(session_monitors.back()), full_on_mains) << id;
  }

  base::test::TestFuture<BatteryStatusPtr> regular_change;
  regular_monitor->QueryNextStatus(regular_change.GetCallback());
  std::vector<base::test::TestFuture<BatteryStatusPtr>> session_changes(
      session_monitors.size());
  for (size_t i = 0; i < session_monitors.size(); ++i) {
    session_monitors[i]->QueryNextStatus(session_changes[i].GetCallback());
  }
  FakeHostBattery::Change(charging);
  EXPECT_EQ(*regular_change.Take(), charging);
  base::RunLoop().RunUntilIdle();
  for (const auto& change : session_changes) {
    EXPECT_FALSE(change.IsReady());
  }

  // A page that asks after the host's change still sees the Session's battery.
  for (const auto& page : pages) {
    auto monitor = BindBatteryMonitor(page->GetPrimaryMainFrame());
    EXPECT_EQ(*QueryNextStatus(monitor), full_on_mains);
  }
}

// A Session without a Persona presents the machine, so its pages read the
// host's battery, as Chrome's pages there do.
TEST_F(SessionBatteryTest, ASessionWithoutAPersonaReadsTheHostBattery) {
  const BatteryStatus discharging(/*charging=*/false,
                                  /*charging_time=*/kInfinity,
                                  /*discharging_time=*/5400, /*level=*/0.42);
  device::BatteryStatusService::GetInstance()->SetBatteryManagerForTesting(
      std::make_unique<FakeHostBattery>(discharging));
  TestBrowserContext context;
  xrio::SessionSettings::Attach(context,
                                std::make_unique<xrio::SessionSettings>(
                                    std::nullopt, std::nullopt, std::nullopt));
  auto page = TestWebContents::Create(&context, SiteInstance::Create(&context));
  NavigationSimulator::NavigateAndCommitFromBrowser(
      page.get(), GURL("https://session.test/"));
  auto monitor = BindBatteryMonitor(page->GetPrimaryMainFrame());
  EXPECT_EQ(*QueryNextStatus(monitor), discharging);
}

TEST_F(SessionBatteryTest, OverlappingQueriesCloseTheConnection) {
  auto context = CreateSessionContext("session");
  auto page = TestWebContents::Create(context.get(),
                                      SiteInstance::Create(context.get()));
  NavigationSimulator::NavigateAndCommitFromBrowser(
      page.get(), GURL("https://session.test/"));
  auto monitor = BindBatteryMonitor(page->GetPrimaryMainFrame());
  EXPECT_EQ(*QueryNextStatus(monitor), BatteryStatus());

  // The device service treats a query sent while another waits as a
  // connection error; a Session's monitor must too, rather than drop the
  // waiting callback on an open connection.
  base::test::TestFuture<BatteryStatusPtr> waiting;
  base::test::TestFuture<BatteryStatusPtr> overlapping;
  monitor->QueryNextStatus(waiting.GetCallback());
  monitor->QueryNextStatus(overlapping.GetCallback());
  monitor.FlushForTesting();
  EXPECT_FALSE(monitor.is_connected());
  EXPECT_FALSE(waiting.IsReady());
  EXPECT_FALSE(overlapping.IsReady());
}

}  // namespace
}  // namespace content
