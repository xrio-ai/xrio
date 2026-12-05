// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. Media Capabilities answers whether decoding
// is smooth and power efficient from its BrowserContext's decode history. A
// Session's starts empty, whatever history the embedder gives other contexts.
#include <memory>
#include <optional>
#include <utility>

#include "base/run_loop.h"
#include "base/test/test_future.h"
#include "content/public/test/browser_task_environment.h"
#include "content/public/test/test_browser_context.h"
#include "media/capabilities/in_memory_video_decode_stats_db_impl.h"
#include "media/mojo/mojom/media_types.mojom.h"
#include "media/mojo/services/video_decode_perf_history.h"
#include "services/metrics/public/cpp/ukm_source_id.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "ui/gfx/geometry/size.h"
#include "xrio/browser/session_settings.h"
#include "xrio/common/persona.h"

namespace content {
namespace {

media::mojom::PredictionFeatures Features() {
  media::mojom::PredictionFeatures features;
  features.profile = media::VP9PROFILE_PROFILE0;
  features.video_size = gfx::Size(1920, 1080);
  features.frames_per_sec = 30;
  return features;
}

// Stands for Chrome's off-the-record profile, whose history starts from the
// regular profile's: there, this video dropped half its frames, none decoded
// in a power-efficient way.
class SeededContext final : public TestBrowserContext {
 public:
  std::unique_ptr<media::VideoDecodePerfHistory> CreateVideoDecodePerfHistory()
      override {
    auto history = std::make_unique<media::VideoDecodePerfHistory>(
        std::make_unique<media::InMemoryVideoDecodeStatsDBImpl>(
            /*seed_db_provider=*/nullptr));
    media::mojom::PredictionTargets targets;
    targets.frames_decoded = 1000;
    targets.frames_dropped = 500;
    targets.frames_power_efficient = 0;
    base::RunLoop saved;
    history->GetSaveCallback().Run(ukm::kInvalidSourceId,
                                   /*is_top_frame=*/true, Features(), targets,
                                   /*player_id=*/1, saved.QuitClosure());
    saved.Run();
    return history;
  }
};

// Whether the context's history finds the video smooth, and power efficient.
std::pair<bool, bool> PerfInfo(BrowserContext& context) {
  base::test::TestFuture<bool, bool> info;
  context.GetVideoDecodePerfHistory()->GetPerfInfo(Features().Clone(),
                                                   info.GetCallback());
  return info.Get();
}

class SessionDecodeHistoryTest : public testing::Test {
 private:
  BrowserTaskEnvironment task_environment_;
};

TEST_F(SessionDecodeHistoryTest, StartsEmptyWhateverTheEmbedderSeeds) {
  SeededContext ordinary;
  EXPECT_EQ(PerfInfo(ordinary), std::make_pair(false, false));

  // With no history, every supported video is smooth and power efficient.
  SeededContext session;
  xrio::SessionSettings::Attach(
      session, std::make_unique<xrio::SessionSettings>(
                   xrio::Persona(), xrio::SessionWindowGeometry(), std::nullopt,
                   std::nullopt));
  EXPECT_EQ(PerfInfo(session), std::make_pair(true, true));

  // So does that of a Session without a Persona: the history is the
  // Session's, not the Persona's.
  SeededContext machine;
  xrio::SessionSettings::Attach(
      machine, std::make_unique<xrio::SessionSettings>(
                   std::nullopt, std::nullopt, std::nullopt, std::nullopt));
  EXPECT_EQ(PerfInfo(machine), std::make_pair(true, true));
}

}  // namespace
}  // namespace content
