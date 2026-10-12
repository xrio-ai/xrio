// SPDX-License-Identifier: AGPL-3.0-only
// Built into content_unittests. A Session's storage partition is in memory, as
// an incognito one is, and keeps the code V8 generates in memory too, from its
// first script to its end. Chrome turns code caching on; content's own test
// client leaves it off, so these tests turn it on the same way.
#include <memory>
#include <string>
#include <utility>

#include "base/containers/span.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/memory/scoped_refptr.h"
#include "base/task/sequenced_task_runner.h"
#include "base/test/test_future.h"
#include "base/time/time.h"
#include "content/browser/code_cache/generated_code_cache.h"
#include "content/browser/code_cache/generated_code_cache_context.h"
#include "content/browser/storage_partition_impl.h"
#include "content/public/browser/generated_code_cache_settings.h"
#include "content/public/test/browser_task_environment.h"
#include "content/public/test/test_browser_context.h"
#include "content/public/test/test_content_browser_client.h"
#include "content/public/test/test_utils.h"
#include "mojo/public/cpp/base/big_buffer.h"
#include "net/base/network_isolation_key.h"
#include "testing/gtest/include/gtest/gtest.h"
#include "url/gurl.h"
#include "xrio/browser/session_context.h"

namespace content {
namespace {

constexpr char kScript[] = "https://site.test/script.js";
constexpr char kOriginLock[] = "https://site.test/";

// Chrome's settings: caching on, under the profile's own path.
class CodeCachingBrowserClient final : public TestContentBrowserClient {
 public:
  GeneratedCodeCacheSettings GetGeneratedCodeCacheSettings(
      BrowserContext* context) override {
    return GeneratedCodeCacheSettings(true, 0, context->GetPath());
  }
};

class SessionCodeCacheTest : public testing::Test {
 protected:
  // An off-the-record BrowserContext, marked as a Session's when `session`
  // is, before its storage partition exists, as Chrome marks one.
  static std::unique_ptr<TestBrowserContext> MakeContext(bool session) {
    auto context = std::make_unique<TestBrowserContext>();
    context->set_is_off_the_record(true);
    if (session) {
      xrio::MarkSessionContext(*context);
    }
    return context;
  }

  static scoped_refptr<GeneratedCodeCacheContext> CodeCacheOf(
      BrowserContext& context) {
    return static_cast<StoragePartitionImpl*>(
               context.GetDefaultStoragePartition())
        ->GetGeneratedCodeCacheContext();
  }

  // Selects one of the context's caches: JavaScript or WebAssembly.
  using CacheAccessor =
      GeneratedCodeCache* (GeneratedCodeCacheContext::*)() const;

  // Writes `code` for the script to a cache, on the cache's sequence.
  static void Write(scoped_refptr<GeneratedCodeCacheContext> code_cache,
                    CacheAccessor cache,
                    const std::string& code) {
    GeneratedCodeCacheContext::RunOrPostTask(
        code_cache, FROM_HERE,
        base::BindOnce(
            [](scoped_refptr<GeneratedCodeCacheContext> code_cache,
               CacheAccessor cache, std::string code) {
              (code_cache.get()->*cache)()->WriteEntry(
                  GURL(kScript), GURL(kOriginLock), net::NetworkIsolationKey(),
                  base::Time::Now(),
                  mojo_base::BigBuffer(base::as_byte_span(code)));
            },
            code_cache, cache, code));
  }

  // Reads the script's code from a cache, after every task queued before it
  // on the cache's sequence; empty when the cache has none.
  static std::string Fetch(scoped_refptr<GeneratedCodeCacheContext> code_cache,
                           CacheAccessor cache) {
    base::test::TestFuture<std::string> fetched;
    GeneratedCodeCacheContext::RunOrPostTask(
        code_cache, FROM_HERE,
        base::BindOnce(
            [](scoped_refptr<GeneratedCodeCacheContext> code_cache,
               CacheAccessor cache,
               base::OnceCallback<void(std::string)> done) {
              (code_cache.get()->*cache)()->FetchEntry(
                  GURL(kScript), GURL(kOriginLock), net::NetworkIsolationKey(),
                  base::BindOnce(
                      [](base::OnceCallback<void(std::string)> done,
                         const base::Time&, mojo_base::BigBuffer data) {
                        std::move(done).Run(
                            std::string(base::as_string_view(data.byte_span())));
                      },
                      std::move(done)));
            },
            code_cache, cache, fetched.GetSequenceBoundCallback()));
    return fetched.Take();
  }

  BrowserTaskEnvironment task_environment_;
  CodeCachingBrowserClient client_;
  ScopedContentBrowserClientSetting client_setting_{&client_};
};

TEST_F(SessionCodeCacheTest, SessionKeepsGeneratedCodeInMemory) {
  auto context = MakeContext(/*session=*/true);
  scoped_refptr<GeneratedCodeCacheContext> code_cache = CodeCacheOf(*context);
  ASSERT_TRUE(code_cache);
  Write(code_cache, &GeneratedCodeCacheContext::generated_js_code_cache,
        "script");
  Write(code_cache, &GeneratedCodeCacheContext::generated_wasm_code_cache,
        "module");
  EXPECT_EQ(
      Fetch(code_cache, &GeneratedCodeCacheContext::generated_js_code_cache),
      "script");
  EXPECT_EQ(
      Fetch(code_cache, &GeneratedCodeCacheContext::generated_wasm_code_cache),
      "module");
  // A regular profile's cache would be here; a Session's writes nothing.
  EXPECT_FALSE(base::PathExists(context->GetPath().AppendASCII("Code Cache")));
}

TEST_F(SessionCodeCacheTest, SessionsKeepTheirOwn) {
  auto first = MakeContext(/*session=*/true);
  auto second = MakeContext(/*session=*/true);
  scoped_refptr<GeneratedCodeCacheContext> first_cache = CodeCacheOf(*first);
  scoped_refptr<GeneratedCodeCacheContext> second_cache = CodeCacheOf(*second);
  ASSERT_TRUE(first_cache);
  ASSERT_TRUE(second_cache);
  EXPECT_NE(first_cache, second_cache);
  Write(first_cache, &GeneratedCodeCacheContext::generated_js_code_cache,
        "first");
  EXPECT_EQ(
      Fetch(first_cache, &GeneratedCodeCacheContext::generated_js_code_cache),
      "first");
  EXPECT_EQ(
      Fetch(second_cache, &GeneratedCodeCacheContext::generated_js_code_cache),
      "");
}

TEST_F(SessionCodeCacheTest, IncognitoKeepsNone) {
  auto context = MakeContext(/*session=*/false);
  EXPECT_FALSE(CodeCacheOf(*context));
}

TEST_F(SessionCodeCacheTest, EndsWithItsSessionAfterAQueuedWrite) {
  auto context = MakeContext(/*session=*/true);
  scoped_refptr<GeneratedCodeCacheContext> code_cache = CodeCacheOf(*context);
  ASSERT_TRUE(code_cache);
  // Shutting down drops the context's own reference to its sequence.
  scoped_refptr<base::SequencedTaskRunner> sequence =
      GeneratedCodeCacheContext::GetTaskRunner(code_cache);
  Write(code_cache, &GeneratedCodeCacheContext::generated_js_code_cache, "x");
  // Ending the Session queues its code cache's shutdown behind the write,
  // which then releases both caches.
  context.reset();
  base::test::TestFuture<bool> released;
  sequence->PostTask(
      FROM_HERE,
      base::BindOnce(
          [](scoped_refptr<GeneratedCodeCacheContext> code_cache,
             base::OnceCallback<void(bool)> done) {
            std::move(done).Run(!code_cache->generated_js_code_cache() &&
                                !code_cache->generated_wasm_code_cache());
          },
          code_cache, released.GetSequenceBoundCallback()));
  EXPECT_TRUE(released.Get());
}

}  // namespace
}  // namespace content
