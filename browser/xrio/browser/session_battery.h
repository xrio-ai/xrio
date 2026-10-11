// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_BATTERY_H_
#define XRIO_BROWSER_SESSION_BATTERY_H_

#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "services/device/public/mojom/battery_monitor.mojom-forward.h"

namespace xrio {

// Serves a Session's battery without reading the host's. A Session starts on
// mains power with a full battery, which is also what Chrome on Windows
// computes for a desktop without one (ComputeWebBatteryStatus keeps the
// defaults), so the status is the same for every Persona and never changes.
void BindSessionBatteryMonitor(
    mojo::PendingReceiver<device::mojom::BatteryMonitor> receiver);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_BATTERY_H_
