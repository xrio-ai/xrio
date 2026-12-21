// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/field_trial_state.h"

#include <utility>

#include "base/feature_list.h"
#include "base/metrics/field_trial.h"
#include "base/metrics/field_trial_params.h"
#include "content/public/common/content_features.h"
#include "services/network/public/cpp/features.h"
#include "third_party/blink/public/common/features.h"

namespace xrio {
namespace {

// The one group of each feature's trial.
constexpr char kGroup[] = "Stable";

// The hosts on which Chrome denied `unload` handlers before it denied them on
// every host. A Persona whose rollout share is smaller still denies them here.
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

// Registers `feature` in `state` through a field trial of its own, which
// carries its parameters to the child processes. A trial a switch forced into
// another group then costs only its own feature.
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

void RegisterFeatureState(base::FeatureList& feature_list,
                          const base::Feature& feature,
                          base::FeatureList::OverrideState state) {
  Register(feature_list, feature, state);
}

void RegisterFieldTrialState(base::FeatureList& feature_list) {
  // Fenced frames are gone from pages: `HTMLFencedFrameElement`,
  // `FencedFrameConfig` and `window.fence`.
  Register(feature_list, blink::features::kFencedFrames,
           base::FeatureList::OVERRIDE_DISABLE_FEATURE);
  // Pages can read `navigator.globalPrivacyControl`, false until a user turns
  // the setting on.
  Register(feature_list, blink::features::kGlobalPrivacyControlApi,
           base::FeatureList::OVERRIDE_ENABLE_FEATURE);
  // `unload` handlers are denied on the listed hosts, and on the rollout's
  // share of the others, which each Session takes from its Persona. Without
  // one, the parameters' defaults deny them on every host, as Chrome does for
  // every installation. At that share the list adds no host, so the state
  // keeps it for the Personas that set a smaller one.
  Register(feature_list, network::features::kDeprecateUnload,
           base::FeatureList::OVERRIDE_ENABLE_FEATURE);
  Register(feature_list, network::features::kDeprecateUnloadByAllowList,
           base::FeatureList::OVERRIDE_ENABLE_FEATURE,
           {{network::features::kDeprecateUnloadAllowlist.name, kUnloadHosts}});
  Register(feature_list, network::features::kDeprecateUnloadByBucket,
           base::FeatureList::OVERRIDE_ENABLE_FEATURE);
  // A file picker opens in a window of any size: in one smaller than 400x300,
  // `<input type=file>` and `showOpenFilePicker` and its siblings show it as
  // in any other, with no console warning that the browser suppressed it.
  Register(feature_list, features::kFileChooserMinWindowSize,
           base::FeatureList::OVERRIDE_DISABLE_FEATURE);
}

}  // namespace xrio
