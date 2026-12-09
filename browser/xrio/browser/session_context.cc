// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_context.h"

#include <memory>
#include <utility>
#include <vector>

#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/strings/string_number_conversions.h"
#include "base/supports_user_data.h"
#include "base/task/thread_pool.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/web_contents.h"

namespace xrio {

namespace {

// Its address is the key of the mark among the BrowserContext's user data.
constexpr char kSessionContextKey[] = "xrio::SessionContext";

// The key of the mark that a BrowserContext's navigations ignore Early Hints.
constexpr char kIgnoresEarlyHintsKey[] = "xrio::IgnoresEarlyHints";

// The key of the client's mark of a page's next navigation from DevTools.
constexpr char kAnsweredNavigationKey[] = "xrio::AnsweredNavigation";

// The URL of the navigation it marks.
class PendingNavigationMark final : public base::SupportsUserData::Data {
 public:
  explicit PendingNavigationMark(GURL url) : url_(std::move(url)) {}

  const GURL& url() const { return url_; }

 private:
  const GURL url_;
};

// Its presence is the setting; it holds nothing.
class IgnoresEarlyHintsMark final : public base::SupportsUserData::Data {};

// Beside the profiles in the user data directory: one directory in it per
// Session, named by its BrowserContext's id.
constexpr base::FilePath::CharType kSessionsDirectory[] =
    FILE_PATH_LITERAL("Xrio Sessions");

// Deletes a Session's storage directory and leaves an empty file in its
// place. Writers that finish after the BrowserContext is gone, such as the
// network service saving its state or a cache writing its index, create the
// directories of the file they write, and would put the directory back with
// some of the Session's data in it. Under a file, nothing can be created. The
// file holds nothing, and goes with the user data directory.
void DeleteSessionStorage(const base::FilePath& directory) {
  base::CreateDirectory(directory.DirName());
  const auto put_file = [&directory] {
    return base::File(directory,
                      base::File::FLAG_CREATE | base::File::FLAG_WRITE)
        .IsValid();
  };
  // The directory is moved aside first, so the file is in place however long
  // the deletion takes. A writer can create the directory again before the
  // file is created, so moving repeats until it is. Moving is a rename, never
  // a copy; a directory that cannot be renamed is deleted where it is, once.
  std::vector<base::FilePath> moved;
  while (!put_file()) {
    const base::FilePath aside =
        directory.AddExtensionASCII(base::NumberToString(moved.size()));
    if (!base::ReplaceFile(directory, aside, nullptr)) {
      base::DeletePathRecursively(directory);
      put_file();
      break;
    }
    moved.push_back(aside);
  }
  for (const base::FilePath& path : moved) {
    base::DeletePathRecursively(path);
  }
}

// The mark, which owns the Session's storage directory. A BrowserContext's
// user data is destroyed after its storage partitions, so the directory is
// deleted once the Session can no longer open anything in it. A closing
// browser waits for the deletion, so a Session still open then is deleted
// too.
class SessionMark final : public base::SupportsUserData::Data {
 public:
  explicit SessionMark(base::FilePath storage_directory)
      : storage_directory_(std::move(storage_directory)) {}

  ~SessionMark() override {
    base::ThreadPool::PostTask(
        FROM_HERE,
        {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
         base::TaskShutdownBehavior::BLOCK_SHUTDOWN},
        base::BindOnce(&DeleteSessionStorage, storage_directory_));
  }

  const base::FilePath& storage_directory() const { return storage_directory_; }

 private:
  const base::FilePath storage_directory_;
};

const SessionMark* GetMark(const content::BrowserContext& context) {
  return static_cast<const SessionMark*>(
      context.GetUserData(kSessionContextKey));
}

}  // namespace

void MarkSessionContext(content::BrowserContext& context,
                        const base::FilePath& user_data_directory) {
  context.SetUserData(kSessionContextKey,
                      std::make_unique<SessionMark>(
                          user_data_directory.Append(kSessionsDirectory)
                              .AppendASCII(context.UniqueId())));
}

bool IsSessionContext(const content::BrowserContext& context) {
  return GetMark(context) != nullptr;
}

bool KeepsStorageInMemory(content::BrowserContext& context) {
  return context.IsOffTheRecord() && !IsSessionContext(context);
}

base::FilePath StorageDirectory(const content::BrowserContext& context) {
  const SessionMark* mark = GetMark(context);
  return mark ? mark->storage_directory() : context.GetPath();
}

void SetIgnoresEarlyHints(content::BrowserContext& context, bool ignored) {
  if (ignored) {
    context.SetUserData(kIgnoresEarlyHintsKey,
                        std::make_unique<IgnoresEarlyHintsMark>());
  } else {
    context.RemoveUserData(kIgnoresEarlyHintsKey);
  }
}

bool IgnoresEarlyHints(const content::BrowserContext& context) {
  return context.GetUserData(kIgnoresEarlyHintsKey) != nullptr;
}

void MarkAnsweredNavigation(content::WebContents& web_contents,
                            const GURL& url) {
  web_contents.SetUserData(kAnsweredNavigationKey,
                           std::make_unique<PendingNavigationMark>(url));
}

std::optional<GURL> AnsweredNavigationMark(
    const content::WebContents& web_contents) {
  const auto* mark = static_cast<const PendingNavigationMark*>(
      web_contents.GetUserData(kAnsweredNavigationKey));
  return mark ? std::optional<GURL>(mark->url()) : std::nullopt;
}

}  // namespace xrio
