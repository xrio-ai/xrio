// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_battery.h"

#include <memory>
#include <utility>

#include "mojo/public/cpp/bindings/self_owned_receiver.h"
#include "services/device/public/mojom/battery_monitor.mojom.h"
#include "services/device/public/mojom/battery_status.mojom.h"

namespace xrio {
namespace {

class SessionBatteryMonitor final : public device::mojom::BatteryMonitor {
 public:
  void set_receiver(
      mojo::SelfOwnedReceiverRef<device::mojom::BatteryMonitor> receiver) {
    receiver_ = std::move(receiver);
  }

  // The first query is answered at once, as the device service answers it.
  // The status never changes, so a later query waits for the connection to
  // close, as it does in the device service while the host's battery holds.
  void QueryNextStatus(QueryNextStatusCallback callback) override {
    if (waiting_callback_) {
      // Overlapping queries are a connection error in the device service too.
      receiver_->Close();
      return;
    }
    if (reported_) {
      waiting_callback_ = std::move(callback);
      return;
    }
    reported_ = true;
    // The mojom defaults: charging, charged now, not discharging, and full.
    std::move(callback).Run(device::mojom::BatteryStatus::New());
  }

 private:
  mojo::SelfOwnedReceiverRef<device::mojom::BatteryMonitor> receiver_;
  bool reported_ = false;
  QueryNextStatusCallback waiting_callback_;
};

}  // namespace

void BindSessionBatteryMonitor(
    mojo::PendingReceiver<device::mojom::BatteryMonitor> receiver) {
  auto monitor = std::make_unique<SessionBatteryMonitor>();
  auto* raw_monitor = monitor.get();
  raw_monitor->set_receiver(
      mojo::MakeSelfOwnedReceiver(std::move(monitor), std::move(receiver)));
}

}  // namespace xrio
