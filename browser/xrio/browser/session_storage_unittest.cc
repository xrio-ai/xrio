// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. A Session's BrowserContext is off the record,
// as an incognito one is, but keeps its storage on disk, in a directory of its
// own that goes with it. Chrome turns code caching on and keeps a Session's
// cache in that directory; content's own test client leaves it off, so these
// tests turn it on the same way and write to disk through it.
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_dir.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/memory/scoped_refptr.h"
#include "base/test/task_environment.h"
#include "base/test/test_future.h"
#include "base/time/time.h"
#include "build/build_config.h"
#if BUILDFLAG(IS_WIN)
#include "base/test/file_path_reparse_point_win.h"
#endif
#include "content/browser/blob_storage/chrome_blob_storage_context.h"
#include "content/browser/code_cache/generated_code_cache.h"
#include "content/browser/code_cache/generated_code_cache_context.h"
#include "content/browser/storage_partition_impl.h"
#include "content/public/browser/browser_task_traits.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/generated_code_cache_settings.h"
#include "content/public/browser/storage_partition_config.h"
#include "content/public/test/browser_task_environment.h"
#include "content/public/test/test_browser_context.h"
#include "content/public/test/test_content_browser_client.h"
#include "content/public/test/test_utils.h"
#include "mojo/public/cpp/base/big_buffer.h"
#include "net/base/network_isolation_key.h"
#include "storage/browser/blob/blob_memory_controller.h"
#include "storage/browser/blob/blob_storage_context.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"
#include "xrio/browser/session_context.h"

namespace content {
namespace {

constexpr char kScript[] = "https://site.test/script.js";
constexpr char kOriginLock[] = "https://site.test/";

// Chrome's settings: caching on, in the directory the context's storage goes
// in.
class CodeCachingBrowserClient final : public TestContentBrowserClient {
 public:
  GeneratedCodeCacheSettings GetGeneratedCodeCacheSettings(
      BrowserContext* context) override {
    return GeneratedCodeCacheSettings(true, 0,
                                      xrio::StorageDirectory(*context));
  }
};

class SessionStorageTest : public testing::Test {
 protected:
  void SetUp() override {
    ASSERT_TRUE(user_data_directory_.CreateUniqueTempDir());
  }

  // An off-the-record BrowserContext, marked as a Session's when `session`
  // is, before its storage partition exists, as Chrome marks one.
  std::unique_ptr<TestBrowserContext> MakeContext(bool session) {
    auto context = std::make_unique<TestBrowserContext>();
    context->set_is_off_the_record(true);
    if (session) {
      xrio::MarkSessionContext(*context, user_data_directory_.GetPath());
    }
    return context;
  }

  // Where a Session's storage is expected: its own directory, named by its
  // BrowserContext's id, in the user data directory.
  base::FilePath SessionDirectory(const BrowserContext& context) const {
    return user_data_directory_.GetPath()
        .AppendASCII("Xrio Sessions")
        .AppendASCII(context.UniqueId());
  }

  static StoragePartitionImpl* PartitionOf(BrowserContext& context) {
    return static_cast<StoragePartitionImpl*>(
        context.GetDefaultStoragePartition());
  }

  // Writes `code` for the script to the context's JavaScript cache, and
  // reads it back once the write is done, so the cache's files exist.
  static std::string WriteAndFetch(BrowserContext& context,
                                   const std::string& code) {
    scoped_refptr<GeneratedCodeCacheContext> code_cache =
        PartitionOf(context)->GetGeneratedCodeCacheContext();
    if (!code_cache) {
      return "no code cache";
    }
    if (!code.empty()) {
      GeneratedCodeCacheContext::RunOrPostTask(
          code_cache, FROM_HERE,
          base::BindOnce(
              [](scoped_refptr<GeneratedCodeCacheContext> code_cache,
                 std::string code) {
                code_cache->generated_js_code_cache()->WriteEntry(
                    GURL(kScript), GURL(kOriginLock),
                    net::NetworkIsolationKey(), base::Time::Now(),
                    mojo_base::BigBuffer(base::as_byte_span(code)));
              },
              code_cache, code));
    }
    base::test::TestFuture<std::string> fetched;
    GeneratedCodeCacheContext::RunOrPostTask(
        code_cache, FROM_HERE,
        base::BindOnce(
            [](scoped_refptr<GeneratedCodeCacheContext> code_cache,
               base::OnceCallback<void(std::string)> done) {
              code_cache->generated_js_code_cache()->FetchEntry(
                  GURL(kScript), GURL(kOriginLock), net::NetworkIsolationKey(),
                  base::BindOnce(
                      [](base::OnceCallback<void(std::string)> done,
                         const base::Time&, mojo_base::BigBuffer data) {
                        std::move(done).Run(std::string(
                            base::as_string_view(data.byte_span())));
                      },
                      std::move(done)));
            },
            code_cache, fetched.GetSequenceBoundCallback()));
    return fetched.Take();
  }

  // Whether the context's blob storage pages blobs out to disk once their
  // memory runs short, which only storage on disk does.
  static bool PagesBlobsToDisk(BrowserContext& context) {
    scoped_refptr<ChromeBlobStorageContext> blobs =
        ChromeBlobStorageContext::GetFor(&context);
    base::test::TestFuture<bool> paging;
    GetIOThreadTaskRunner({})->PostTask(
        FROM_HERE,
        base::BindOnce(
            [](scoped_refptr<ChromeBlobStorageContext> blobs,
               base::OnceCallback<void(bool)> done) {
              std::move(done).Run(
                  blobs->context()->memory_controller().file_paging_enabled());
            },
            blobs, paging.GetSequenceBoundCallback()));
    return paging.Get();
  }

  // Declared first, so that it outlives the task environment, which runs a
  // Session's deletion as it goes.
  base::ScopedTempDir user_data_directory_;
  BrowserTaskEnvironment task_environment_;
  CodeCachingBrowserClient client_;
  ScopedContentBrowserClientSetting client_setting_{&client_};
};

TEST_F(SessionStorageTest, SessionKeepsItsStorageOnDisk) {
  auto context = MakeContext(/*session=*/true);
  const base::FilePath directory = SessionDirectory(*context);
  StoragePartitionImpl* partition = PartitionOf(*context);
  EXPECT_FALSE(partition->GetConfig().in_memory());
  // A partition of its own, asked for on disk, is on disk too.
  EXPECT_FALSE(StoragePartitionConfig::Create(context.get(), "site.test", "",
                                              /*in_memory=*/false)
                   .in_memory());
  EXPECT_EQ(partition->GetPath(), directory);
  // DOM storage asks for the partition's path this way.
  EXPECT_EQ(partition->GetStoragePartitionPath(), directory);
  EXPECT_EQ(WriteAndFetch(*context, "script"), "script");
  EXPECT_TRUE(base::DirectoryExists(directory.AppendASCII("Code Cache")));
  // Nothing goes where an off-the-record profile's regular one keeps its own.
  EXPECT_TRUE(base::IsDirectoryEmpty(context->GetPath()));
}

TEST_F(SessionStorageTest, IncognitoKeepsItsStorageInMemory) {
  auto context = MakeContext(/*session=*/false);
  EXPECT_TRUE(PartitionOf(*context)->GetConfig().in_memory());
  EXPECT_TRUE(StoragePartitionConfig::Create(context.get(), "site.test", "",
                                             /*in_memory=*/false)
                  .in_memory());
  EXPECT_EQ(WriteAndFetch(*context, ""), "no code cache");
  EXPECT_TRUE(base::IsDirectoryEmpty(context->GetPath()));
}

TEST_F(SessionStorageTest, SessionsKeepTheirStorageApart) {
  auto first = MakeContext(/*session=*/true);
  auto second = MakeContext(/*session=*/true);
  EXPECT_NE(PartitionOf(*first)->GetPath(), PartitionOf(*second)->GetPath());
  EXPECT_EQ(WriteAndFetch(*first, "first"), "first");
  EXPECT_EQ(WriteAndFetch(*second, ""), "");
}

TEST_F(SessionStorageTest, SessionPagesBlobsToDisk) {
  auto context = MakeContext(/*session=*/true);
  EXPECT_TRUE(PagesBlobsToDisk(*context));
}

TEST_F(SessionStorageTest, IncognitoKeepsBlobsInMemory) {
  auto context = MakeContext(/*session=*/false);
  EXPECT_FALSE(PagesBlobsToDisk(*context));
}

// What a Session leaves at its directory's path once it ends: an empty file,
// under which a writer still closing can create nothing.
void ExpectEnded(const base::FilePath& directory) {
  EXPECT_FALSE(base::DirectoryExists(directory));
  std::optional<int64_t> size = base::GetFileSize(directory);
  EXPECT_EQ(size, 0);
  EXPECT_FALSE(base::CreateDirectory(directory.AppendASCII("Cache")));
  EXPECT_FALSE(base::WriteFile(directory.AppendASCII("Cookies"), "cookie"));
  // Nor is anything left where the directory was moved to be deleted.
  EXPECT_FALSE(base::PathExists(directory.AddExtensionASCII("0")));
}

TEST_F(SessionStorageTest, DeletesItsDirectoryWithTheSession) {
  auto context = MakeContext(/*session=*/true);
  const base::FilePath directory = SessionDirectory(*context);
  EXPECT_EQ(WriteAndFetch(*context, "script"), "script");
  ASSERT_TRUE(base::DirectoryExists(directory));
  // The code cache writes its index as it closes, after the Session ends.
  context.reset();
  task_environment_.RunUntilIdle();
  ExpectEnded(directory);
}

TEST_F(SessionStorageTest, BlocksItsDirectoryWhenTheSessionStoredNothing) {
  auto context = MakeContext(/*session=*/true);
  const base::FilePath directory = SessionDirectory(*context);
  context.reset();
  task_environment_.RunUntilIdle();
  ExpectEnded(directory);
}

// A Session's end and the deletion of what earlier runs left, on a clock the
// test moves and with the thread pool's tasks run only when it asks, so that
// each step happens when the test says.
class SessionStorageDeletionTest : public testing::Test {
 protected:
  void SetUp() override {
    ASSERT_TRUE(user_data_directory_.CreateUniqueTempDir());
  }

  std::unique_ptr<TestBrowserContext> MakeSession() {
    auto context = std::make_unique<TestBrowserContext>();
    context->set_is_off_the_record(true);
    xrio::MarkSessionContext(*context, user_data_directory_.GetPath());
    return context;
  }

  base::FilePath Sessions() const {
    return user_data_directory_.GetPath().AppendASCII("Xrio Sessions");
  }

  base::FilePath SessionDirectory(const BrowserContext& context) const {
    return Sessions().AppendASCII(context.UniqueId());
  }

  // A Session's directory as a page's storage leaves it: a database in a
  // folder of its own.
  void Store(const BrowserContext& context) {
    ASSERT_TRUE(base::CreateDirectory(
        SessionDirectory(context).AppendASCII("Network")));
    ASSERT_TRUE(base::WriteFile(
        SessionDirectory(context).AppendASCII("Network").AppendASCII("Cookies"),
        "cookie"));
  }

  base::ScopedTempDir user_data_directory_;
  BrowserTaskEnvironment task_environment_{
      base::test::TaskEnvironment::TimeSource::MOCK_TIME,
      base::test::TaskEnvironment::ThreadPoolExecutionMode::QUEUED};
};

// A directory that cannot be moved aside is deleted where it is at once, and
// the file put in its place, as a closing browser waits for this first try.
// A file of another's at the name it would be moved to keeps it from moving.
TEST_F(SessionStorageDeletionTest,
       DeletesItsDirectoryInPlaceWhenItCannotBeMoved) {
  auto context = MakeSession();
  const base::FilePath directory = SessionDirectory(*context);
  Store(*context);
  const base::FilePath aside = directory.AddExtensionASCII("0");
  ASSERT_TRUE(base::WriteFile(aside, "not the Session's"));
  context.reset();
  task_environment_.RunUntilIdle();
  EXPECT_FALSE(base::DirectoryExists(directory));
  EXPECT_EQ(base::GetFileSize(directory), 0);
  std::string kept;
  EXPECT_TRUE(base::ReadFileToString(aside, &kept));
  EXPECT_EQ(kept, "not the Session's");
}

#if BUILDFLAG(IS_WIN)
// Only Windows refuses to rename a directory in which a process holds a file
// open without sharing its deletion, or to delete that file, as the network
// service holds a Session's cookie database for a moment after the Session
// ends. The deletion takes what it can at once, and the rest once the file is
// let go.
TEST_F(SessionStorageDeletionTest, TriesAgainWhileAFileInItsDirectoryIsHeld) {
  auto context = MakeSession();
  const base::FilePath directory = SessionDirectory(*context);
  Store(*context);
  const base::FilePath cookies =
      directory.AppendASCII("Network").AppendASCII("Cookies");
  base::File held(cookies, base::File::FLAG_OPEN | base::File::FLAG_READ);
  ASSERT_TRUE(held.IsValid());
  context.reset();
  task_environment_.RunUntilIdle();
  EXPECT_TRUE(base::PathExists(cookies));
  held.Close();
  task_environment_.FastForwardBy(base::Seconds(1));
  ExpectEnded(directory);
}

// A file an earlier run left, which a process of that run still holds as
// the browser starts again, as its network service can a moment after the
// browser's exit, is deleted once it is let go.
TEST_F(SessionStorageDeletionTest, TriesAgainForAHeldFileEarlierRunsLeft) {
  const base::FilePath left = Sessions().AppendASCII("LEFT");
  const base::FilePath cookies =
      left.AppendASCII("Network").AppendASCII("Cookies");
  ASSERT_TRUE(base::CreateDirectory(cookies.DirName()));
  ASSERT_TRUE(base::WriteFile(cookies, "cookie"));
  base::File held(cookies, base::File::FLAG_OPEN | base::File::FLAG_READ);
  ASSERT_TRUE(held.IsValid());
  xrio::DeleteStorageOfEarlierRuns(user_data_directory_.GetPath());
  task_environment_.RunUntilIdle();
  EXPECT_TRUE(base::PathExists(cookies));
  held.Close();
  task_environment_.FastForwardBy(base::Seconds(1));
  EXPECT_FALSE(base::PathExists(left));
}

// A directory leading elsewhere, a junction, through which the deletion of
// what earlier runs left would reach what is not the browser's.
TEST_F(SessionStorageDeletionTest,
       DeletesNothingThroughALinkedSessionsDirectory) {
  base::ScopedTempDir elsewhere;
  ASSERT_TRUE(elsewhere.CreateUniqueTempDir());
  const base::FilePath kept = elsewhere.GetPath().AppendASCII("kept");
  ASSERT_TRUE(base::WriteFile(kept, "not the browser's"));
  ASSERT_TRUE(base::CreateDirectory(Sessions()));
  auto junction =
      base::test::FilePathReparsePoint::Create(Sessions(), elsewhere.GetPath());
  ASSERT_TRUE(junction.has_value());
  xrio::DeleteStorageOfEarlierRuns(user_data_directory_.GetPath());
  task_environment_.RunUntilIdle();
  EXPECT_TRUE(base::PathExists(kept));
}
#endif  // BUILDFLAG(IS_WIN)

#if BUILDFLAG(IS_POSIX)
// What a held file is on Windows, a folder whose entries cannot be removed
// is on POSIX: one without write permission, for a user who is not root, as
// the tests run. So these cases hold the deletion's retries on the systems
// that build the native list in CI.
class UnremovableEntries {
 public:
  explicit UnremovableEntries(base::FilePath folder)
      : folder_(std::move(folder)) {
    EXPECT_TRUE(base::SetPosixFilePermissions(folder_, 0555));
  }
  UnremovableEntries(const UnremovableEntries&) = delete;
  UnremovableEntries& operator=(const UnremovableEntries&) = delete;
  ~UnremovableEntries() { Release(); }

  void Release() { base::SetPosixFilePermissions(folder_, 0755); }

  void MoveTo(base::FilePath folder) { folder_ = std::move(folder); }

 private:
  base::FilePath folder_;
};

// A directory that can neither be moved aside nor deleted where it is stays
// where it is, with what could not be deleted, and the deletion tries again
// until both are possible.
TEST_F(SessionStorageDeletionTest,
       TriesAgainWhileItsDirectoryCannotBeMovedOrDeleted) {
  auto context = MakeSession();
  const base::FilePath directory = SessionDirectory(*context);
  Store(*context);
  ASSERT_TRUE(base::WriteFile(directory.AddExtensionASCII("0"), ""));
  UnremovableEntries unremovable(directory.AppendASCII("Network"));
  context.reset();
  task_environment_.RunUntilIdle();
  EXPECT_TRUE(base::PathExists(
      directory.AppendASCII("Network").AppendASCII("Cookies")));
  unremovable.Release();
  task_environment_.FastForwardBy(base::Seconds(1));
  EXPECT_FALSE(base::DirectoryExists(directory));
  EXPECT_EQ(base::GetFileSize(directory), 0);
  // The next name it was moved to, now deleted.
  EXPECT_FALSE(base::PathExists(directory.AddExtensionASCII("1")));
}

// What was moved aside and could not be deleted yet, as a file a process
// opened after the move would keep on Windows, is deleted once it can be.
TEST_F(SessionStorageDeletionTest, TriesAgainToDeleteWhatItMovedAside) {
  auto context = MakeSession();
  const base::FilePath directory = SessionDirectory(*context);
  Store(*context);
  const base::FilePath aside = directory.AddExtensionASCII("0");
  UnremovableEntries unremovable(directory.AppendASCII("Network"));
  unremovable.MoveTo(aside.AppendASCII("Network"));
  context.reset();
  task_environment_.RunUntilIdle();
  EXPECT_EQ(base::GetFileSize(directory), 0);
  EXPECT_TRUE(
      base::PathExists(aside.AppendASCII("Network").AppendASCII("Cookies")));
  unremovable.Release();
  task_environment_.FastForwardBy(base::Seconds(1));
  EXPECT_FALSE(base::PathExists(aside));
}

// The deletion tries for a minute, and leaves what it still cannot delete
// to the next start. Its last try comes about a minute after the Session
// ended, by delays that double up to 2 s.
TEST_F(SessionStorageDeletionTest, StopsTryingAfterAMinute) {
  auto context = MakeSession();
  const base::FilePath directory = SessionDirectory(*context);
  Store(*context);
  const base::FilePath aside = directory.AddExtensionASCII("0");
  UnremovableEntries unremovable(directory.AppendASCII("Network"));
  unremovable.MoveTo(aside.AppendASCII("Network"));
  context.reset();
  task_environment_.FastForwardBy(base::Seconds(65));
  unremovable.Release();
  task_environment_.FastForwardBy(base::Minutes(1));
  EXPECT_TRUE(
      base::PathExists(aside.AppendASCII("Network").AppendASCII("Cookies")));
}

// What an earlier run left that cannot be deleted yet is deleted once it can
// be, as a file a process of that run held a moment after it ended would be
// on Windows.
TEST_F(SessionStorageDeletionTest, TriesAgainForWhatEarlierRunsLeft) {
  const base::FilePath left = Sessions().AppendASCII("LEFT");
  ASSERT_TRUE(base::CreateDirectory(left.AppendASCII("Network")));
  ASSERT_TRUE(base::WriteFile(
      left.AppendASCII("Network").AppendASCII("Cookies"), "cookie"));
  UnremovableEntries unremovable(left.AppendASCII("Network"));
  xrio::DeleteStorageOfEarlierRuns(user_data_directory_.GetPath());
  task_environment_.RunUntilIdle();
  EXPECT_TRUE(
      base::PathExists(left.AppendASCII("Network").AppendASCII("Cookies")));
  unremovable.Release();
  task_environment_.FastForwardBy(base::Seconds(1));
  EXPECT_FALSE(base::PathExists(left));
}

// The Sessions' directory replaced by a link between two sweeps, which the
// next sweep must not delete through: the entry it lists again there, by the
// same name as the one the first sweep could not delete, is in the link's
// target.
TEST_F(SessionStorageDeletionTest,
       DeletesNothingThroughASessionsDirectoryLinkedBetweenTries) {
  const base::FilePath left = Sessions().AppendASCII("LEFT");
  ASSERT_TRUE(base::CreateDirectory(left.AppendASCII("Network")));
  ASSERT_TRUE(base::WriteFile(
      left.AppendASCII("Network").AppendASCII("Cookies"), "cookie"));
  UnremovableEntries unremovable(left.AppendASCII("Network"));
  xrio::DeleteStorageOfEarlierRuns(user_data_directory_.GetPath());
  task_environment_.RunUntilIdle();
  ASSERT_TRUE(base::PathExists(left));

  base::ScopedTempDir elsewhere;
  ASSERT_TRUE(elsewhere.CreateUniqueTempDir());
  const base::FilePath kept =
      elsewhere.GetPath().AppendASCII("LEFT").AppendASCII("kept");
  ASSERT_TRUE(base::CreateDirectory(kept.DirName()));
  ASSERT_TRUE(base::WriteFile(kept, "not the browser's"));
  const base::FilePath moved =
      user_data_directory_.GetPath().AppendASCII("moved away");
  ASSERT_TRUE(base::Move(Sessions(), moved));
  unremovable.MoveTo(moved.AppendASCII("LEFT").AppendASCII("Network"));
  unremovable.Release();
  ASSERT_TRUE(base::CreateSymbolicLink(elsewhere.GetPath(), Sessions()));
  task_environment_.FastForwardBy(base::Seconds(5));
  EXPECT_TRUE(base::PathExists(kept));
}

// So too for a Session's directory moved aside, whose deletion is tried
// again by its path.
TEST_F(SessionStorageDeletionTest,
       DeletesNothingThroughASessionsDirectoryLinkedBeforeARetry) {
  auto context = MakeSession();
  const base::FilePath directory = SessionDirectory(*context);
  Store(*context);
  const base::FilePath aside = directory.AddExtensionASCII("0");
  UnremovableEntries unremovable(directory.AppendASCII("Network"));
  unremovable.MoveTo(aside.AppendASCII("Network"));
  context.reset();
  task_environment_.RunUntilIdle();
  ASSERT_TRUE(base::PathExists(aside));

  base::ScopedTempDir elsewhere;
  ASSERT_TRUE(elsewhere.CreateUniqueTempDir());
  const base::FilePath kept =
      elsewhere.GetPath().Append(aside.BaseName()).AppendASCII("kept");
  ASSERT_TRUE(base::CreateDirectory(kept.DirName()));
  ASSERT_TRUE(base::WriteFile(kept, "not the browser's"));
  const base::FilePath moved =
      user_data_directory_.GetPath().AppendASCII("moved away");
  ASSERT_TRUE(base::Move(Sessions(), moved));
  unremovable.MoveTo(moved.Append(aside.BaseName()).AppendASCII("Network"));
  unremovable.Release();
  ASSERT_TRUE(base::CreateSymbolicLink(elsewhere.GetPath(), Sessions()));
  task_environment_.FastForwardBy(base::Seconds(5));
  EXPECT_TRUE(base::PathExists(kept));
}

// A link leading elsewhere, through which the deletion of what earlier runs
// left would reach what is not the browser's.
TEST_F(SessionStorageDeletionTest,
       DeletesNothingThroughALinkedSessionsDirectory) {
  base::ScopedTempDir elsewhere;
  ASSERT_TRUE(elsewhere.CreateUniqueTempDir());
  const base::FilePath kept = elsewhere.GetPath().AppendASCII("kept");
  ASSERT_TRUE(base::WriteFile(kept, "not the browser's"));
  ASSERT_TRUE(base::CreateSymbolicLink(elsewhere.GetPath(), Sessions()));
  xrio::DeleteStorageOfEarlierRuns(user_data_directory_.GetPath());
  task_environment_.RunUntilIdle();
  EXPECT_TRUE(base::PathExists(kept));
}
#endif  // BUILDFLAG(IS_POSIX)

// What a process of an earlier run writes again after the start has deleted
// it, as its network service saving its state as it ends, goes too, while
// the Sessions made meanwhile keep theirs.
TEST_F(SessionStorageDeletionTest, DeletesWhatAnEarlierRunWritesAgain) {
  const base::FilePath left = Sessions().AppendASCII("LEFT");
  ASSERT_TRUE(base::CreateDirectory(left));
  xrio::DeleteStorageOfEarlierRuns(user_data_directory_.GetPath());
  task_environment_.RunUntilIdle();
  ASSERT_FALSE(base::PathExists(left));
  auto context = MakeSession();
  Store(*context);
  ASSERT_TRUE(base::CreateDirectory(left.AppendASCII("Network")));
  ASSERT_TRUE(base::WriteFile(
      left.AppendASCII("Network").AppendASCII("Network Persistent State"),
      "state"));
  task_environment_.FastForwardBy(base::Seconds(5));
  EXPECT_FALSE(base::PathExists(left));
  EXPECT_TRUE(base::PathExists(
      SessionDirectory(*context).AppendASCII("Network").AppendASCII(
          "Cookies")));
}

// The start's deletion stops a minute after it began: what an earlier run
// writes later stays until the next start, and Sessions are no longer named.
TEST_F(SessionStorageDeletionTest,
       StopsDeletingWhatEarlierRunsLeftAfterAMinute) {
  xrio::DeleteStorageOfEarlierRuns(user_data_directory_.GetPath());
  task_environment_.FastForwardBy(base::Seconds(65));
  const base::FilePath left = Sessions().AppendASCII("LEFT");
  ASSERT_TRUE(base::CreateDirectory(left));
  task_environment_.FastForwardBy(base::Minutes(1));
  EXPECT_TRUE(base::PathExists(left));
}

// What an earlier run left goes as the browser starts: an open Session's
// directory, one moved aside to be deleted, and an ended Session's file. A
// Session made meanwhile keeps its own.
TEST_F(SessionStorageDeletionTest, DeletesWhatEarlierRunsLeft) {
  const base::FilePath left = Sessions().AppendASCII("LEFT");
  ASSERT_TRUE(base::CreateDirectory(left.AppendASCII("Network")));
  ASSERT_TRUE(base::WriteFile(
      left.AppendASCII("Network").AppendASCII("Cookies"), "cookie"));
  ASSERT_TRUE(base::CreateDirectory(left.AddExtensionASCII("0")));
  const base::FilePath ended = Sessions().AppendASCII("ENDED");
  ASSERT_TRUE(base::WriteFile(ended, ""));

  xrio::DeleteStorageOfEarlierRuns(user_data_directory_.GetPath());
  // Made before the deletion runs, which the thread pool holds until the
  // test runs it.
  auto context = MakeSession();
  Store(*context);
  task_environment_.RunUntilIdle();

  EXPECT_FALSE(base::PathExists(left));
  EXPECT_FALSE(base::PathExists(left.AddExtensionASCII("0")));
  EXPECT_FALSE(base::PathExists(ended));
  EXPECT_TRUE(base::PathExists(
      SessionDirectory(*context).AppendASCII("Network").AppendASCII(
          "Cookies")));
}

}  // namespace
}  // namespace content
