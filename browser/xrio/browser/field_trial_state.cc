// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/field_trial_state.h"

#include <utility>

#include "base/feature_list.h"
#include "base/metrics/field_trial.h"
#include "base/metrics/field_trial_params.h"
#include "components/payments/core/features.h"
#include "services/network/p2p/socket.h"
#include "services/network/public/cpp/features.h"
#include "third_party/blink/public/common/features.h"

namespace xrio {
namespace {

// The one group of each feature's trial.
constexpr char kGroup[] = "Stable";

// The hosts on which every user's Chrome denies `unload` handlers by default.
constexpr char kUnloadHosts[] =
    "a.com,b.com,c.com,d.com,e.com,f.com,"
    "web-platform.test,www1.web-platform.test,127.0.0.1,example.test,"
    "www.google.com,www.youtube.com,www.facebook.com,www.pornhub.com,"
    "www.xvideos.com,twitter.com,www.wikipedia.org,www.instagram.com,"
    "www.reddit.com,www.amazon.com,duckduckgo.com,www.yahoo.com,"
    "www.xnxx.com,www.tiktok.com,www.bing.com,www.yahoo.co.jp,weather.com,"
    "www.whatsapp.com,dzen.ru,xhamster.com,openai.com,outlook.live.com,"
    "www.microsoft.com,microsoftonline.com,www.microsoftonline.com,"
    "www.linkedin.com,www.quora.com,www.twitch.tv,www.naver.com,netflix.com,"
    "www.netflix.com,www.office.com,vk.com,www.vk.com,www.globo.com,"
    "www.aliexpress.com,www.cnn.com,zoom.us,www.zoom.us,www.imdb.com,x.com,"
    "www.nytimes.com,onlyfans.com,www.espn.com,www.amazon.co.jp,"
    "www.pinterest.com,www.uol.com.br,www.ebay.com,www.marca.com,"
    "www.canva.com,www.spotify.com,www.bbc.com,www.paypal.com,www.apple.com";

// The origins whose service workers may start a Background Fetch.
constexpr char kBackgroundFetchOrigins[] =
    "https://cuutruyen.net,https://www.mon.emg-u.com,"
    "https://eki.ecuakaraoke.com.ec,https://hetcuutruyen.net,"
    "https://illusorium.aquarium.app,https://intranet.vzo.ch,"
    "https://my.duaux.com,https://nxg-prod-cvag.innotix.com,"
    "https://nxg-prod-heagmobilo.innotix.com,https://nxg-prod-rlg.innotix.com,"
    "https://whatpwacando.today,https://www.apkz.com,https://k-bibel.de,"
    "https://connect.cmcv.ac.in,https://filmtor.com,https://mozaic.fm,"
    "https://www.haeuserlexikon.de,https://www.youthconnektburkina.bf";

// Registers `feature` in `state` through a field trial of its own, which
// carries its parameters to the child processes. Two features' parameters
// are both named `allowlist`, which one trial could not carry, and a trial a
// switch forced into another group costs only its own feature.
void Register(base::FeatureList& feature_list,
              const base::Feature& feature,
              base::FeatureList::OverrideState state,
              base::FieldTrialParams params = {}) {
  if (feature_list.IsFeatureOverridden(feature.name)) {
    return;
  }
  // A trial of the same name with another group, as a switch can force, keeps
  // its place, and so do parameters a switch forced for this one.
  auto* trial = base::FieldTrialList::CreateFieldTrial(feature.name, kGroup);
  if (!trial) {
    return;
  }
  if (!params.empty()) {
    base::AssociateFieldTrialParams(feature.name, kGroup, std::move(params));
  }
  feature_list.RegisterFieldTrialOverride(feature.name, state, trial);
}

}  // namespace

void RegisterFieldTrialState(base::FeatureList& feature_list) {
  // No warning banner in XSLT results.
  Register(feature_list, blink::features::kGenerateXSLTWarningBanner,
           base::FeatureList::OVERRIDE_DISABLE_FEATURE);
  // WebRTC may reach the ports Chromium restricts for STUN.
  Register(feature_list, network::kEnforceP2PSocketPortRestrictions,
           base::FeatureList::OVERRIDE_DISABLE_FEATURE);
  // Payment Request refuses a window too small for its dialog.
  Register(feature_list,
           payments::features::kPaymentRequestRejectTooSmallWindows,
           base::FeatureList::OVERRIDE_ENABLE_FEATURE);
  Register(
      feature_list, blink::features::kRestrictBackgroundFetchFromServiceWorker,
      base::FeatureList::OVERRIDE_ENABLE_FEATURE,
      {{blink::features::kBackgroundFetchFromServiceWorkerAllowListStr.name,
        kBackgroundFetchOrigins}});
  // `unload` handlers are denied on the listed hosts, and on a share of the
  // others that depends on Chrome's installation, which each Session takes
  // from its Persona. Without one, the parameters' defaults deny them on every
  // host, as for one Chrome installation in ten.
  Register(feature_list, network::features::kDeprecateUnload,
           base::FeatureList::OVERRIDE_ENABLE_FEATURE);
  Register(feature_list, network::features::kDeprecateUnloadByAllowList,
           base::FeatureList::OVERRIDE_ENABLE_FEATURE,
           {{network::features::kDeprecateUnloadAllowlist.name, kUnloadHosts}});
  Register(feature_list, network::features::kDeprecateUnloadByBucket,
           base::FeatureList::OVERRIDE_ENABLE_FEATURE);
}

}  // namespace xrio
