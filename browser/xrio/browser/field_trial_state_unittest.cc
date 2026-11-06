// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests, which links every feature the state names.
#include "xrio/browser/field_trial_state.h"

#include <memory>
#include <string>
#include <string_view>

#include "base/feature_list.h"
#include "base/metrics/field_trial.h"
#include "base/strings/string_split.h"
#include "base/test/scoped_feature_list.h"
#include "components/attribution_reporting/features.h"
#include "services/network/public/cpp/features.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "third_party/blink/public/common/features.h"

namespace xrio {
namespace {

size_t Entries(const std::string& list) {
  return base::SplitString(list, ",", base::TRIM_WHITESPACE,
                           base::SPLIT_WANT_NONEMPTY)
      .size();
}

// Starts from empty feature and field-trial lists, applies the launch's
// feature switches as Chrome does first, then registers the state. The tests
// read parameters without FeatureParam's cache, which keeps the first value it
// reads for the rest of the process, past each test's feature list.
class FieldTrialStateTest : public testing::Test {
 protected:
  void SetUp() override { empty_.InitWithEmptyFeatureAndFieldTrialLists(); }

  void Present(std::string_view enabled = "", std::string_view disabled = "") {
    auto feature_list = std::make_unique<base::FeatureList>();
    feature_list->InitFromCommandLine(std::string(enabled),
                                      std::string(disabled));
    RegisterFieldTrialState(*feature_list);
    presented_.InitWithFeatureList(std::move(feature_list));
  }

 private:
  base::test::ScopedFeatureList empty_;
  base::test::ScopedFeatureList presented_;
};

TEST_F(FieldTrialStateTest, PresentsChromeStableState) {
  Present();
  EXPECT_FALSE(
      base::FeatureList::IsEnabled(blink::features::kAdInterestGroupAPI));
  EXPECT_FALSE(base::FeatureList::IsEnabled(blink::features::kFledge));
  EXPECT_FALSE(base::FeatureList::IsEnabled(network::features::kBrowsingTopics));
  EXPECT_FALSE(base::FeatureList::IsEnabled(
      attribution_reporting::features::kConversionMeasurement));
  EXPECT_FALSE(
      base::FeatureList::IsEnabled(blink::features::kXMLRustForNonXslt));
  EXPECT_TRUE(base::FeatureList::IsEnabled(
      blink::features::kRestrictBackgroundFetchFromServiceWorker));
  EXPECT_EQ(
      Entries(blink::features::kBackgroundFetchFromServiceWorkerAllowListStr
                  .GetWithoutCache()),
      18u);
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(network::features::kDeprecateUnload));
  EXPECT_TRUE(base::FeatureList::IsEnabled(
      network::features::kDeprecateUnloadByAllowList));
  EXPECT_EQ(
      Entries(network::features::kDeprecateUnloadAllowlist.GetWithoutCache()),
      64u);
  EXPECT_TRUE(base::FeatureList::IsEnabled(
      network::features::kDeprecateUnloadByBucket));
  // Without a Persona, the rollout's defaults deny every other host.
  EXPECT_EQ(network::features::kDeprecateUnloadPercent.GetWithoutCache(), 100);
}

TEST_F(FieldTrialStateTest, LaunchSwitchesKeepPrecedence) {
  Present("XMLRustForNonXslt", "DeprecateUnload");
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(blink::features::kXMLRustForNonXslt));
  EXPECT_FALSE(
      base::FeatureList::IsEnabled(network::features::kDeprecateUnload));
  EXPECT_FALSE(base::FeatureList::IsEnabled(blink::features::kFledge));
  EXPECT_EQ(
      Entries(network::features::kDeprecateUnloadAllowlist.GetWithoutCache()),
      64u);
}

TEST_F(FieldTrialStateTest, ATrialForcedFirstKeepsItsGroup) {
  // As --force-fieldtrials would, before Chrome's client-side trials.
  ASSERT_TRUE(base::FieldTrialList::CreateFieldTrial(
      network::features::kDeprecateUnloadByAllowList.name, "Forced"));
  Present();
  EXPECT_FALSE(base::FeatureList::IsEnabled(
      network::features::kDeprecateUnloadByAllowList));
  EXPECT_EQ(network::features::kDeprecateUnloadAllowlist.GetWithoutCache(), "");
  EXPECT_TRUE(
      base::FeatureList::IsEnabled(network::features::kDeprecateUnload));
}

}  // namespace
}  // namespace xrio
