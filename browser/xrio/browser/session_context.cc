// SPDX-License-Identifier: AGPL-3.0-only
#include "xrio/browser/session_context.h"

#include <algorithm>
#include <memory>
#include <set>
#include <utility>
#include <vector>

#include "base/files/file.h"
#include "base/files/file_enumerator.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
#include "base/supports_user_data.h"
#include "base/synchronization/lock.h"
#include "base/task/thread_pool.h"
#include "base/thread_annotations.h"
#include "base/time/time.h"
#include "content/browser/renderer_host/frame_tree_node.h"
#include "content/browser/renderer_host/navigation_request.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/reload_type.h"
#include "content/public/browser/web_contents.h"
#include "net/url_request/redirect_info.h"
#include "ui/base/page_transition_types.h"
#include "url/gurl.h"

namespace xrio {

namespace {

// Its address is the key of the mark among the BrowserContext's user data.
constexpr char kSessionContextKey[] = "xrio::SessionContext";

// The key of the mark that a BrowserContext's navigations ignore Early Hints.
constexpr char kIgnoresEarlyHintsKey[] = "xrio::IgnoresEarlyHints";

// Its presence is the setting; it holds nothing.
class IgnoresEarlyHintsMark final : public base::SupportsUserData::Data {};

// The key of the redirect a navigation sent through a page is answered with:
// on the WebContents while it starts, then on the navigation.
constexpr char kAnsweredRedirectKey[] = "xrio::AnsweredRedirect";

// The redirect, as user data.
class AnsweredRedirectData final : public base::SupportsUserData::Data {
 public:
  explicit AnsweredRedirectData(AnsweredRedirect redirect)
      : redirect_(std::move(redirect)) {}

  const AnsweredRedirect& redirect() const { return redirect_; }

 private:
  const AnsweredRedirect redirect_;
};

// Beside the profiles in the user data directory: one directory in it per
// Session, named by its BrowserContext's id.
constexpr base::FilePath::CharType kSessionsDirectory[] =
    FILE_PATH_LITERAL("Xrio Sessions");

// How long a deletion tries again for what it could not delete. Windows
// deletes no file, and renames no directory holding a file, that a process
// holds open without sharing its deletion, as SQLite and LevelDB open
// theirs, and the network service, the storage service and the browser's own
// storage close a Session's files a moment after its BrowserContext is gone:
// on a hosted Windows runner, none was held a second after the Session
// ended. So a deletion tries again, after delays it asks the thread pool
// for, which double from the first to the longest, for about a minute: the
// thread pool may run a try later than asked. A delayed task cannot block
// shutdown, so a browser that closes meanwhile leaves the rest to its next
// start (DeleteStorageOfEarlierRuns).
constexpr base::TimeDelta kFirstRetryDelay = base::Milliseconds(100);
constexpr base::TimeDelta kLongestRetryDelay = base::Seconds(2);
constexpr base::TimeDelta kRetriesFor = base::Minutes(1);

base::TimeDelta NextRetryDelay(base::TimeDelta delay) {
  return std::min(delay * 2, kLongestRetryDelay);
}

// Runs `task` after `delay` on a task of its own, if the browser is not
// closing by then.
void PostRetry(base::OnceClosure task, base::TimeDelta delay) {
  base::ThreadPool::PostDelayedTask(
      FROM_HERE,
      {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
       base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN},
      std::move(task), delay);
}

// Deletes `path`, an entry of the Sessions' directory, with all it holds,
// and says whether it is gone. It first checks that the Sessions' directory
// is not a link, or a junction on Windows, and deletes nothing when it is:
// such a directory leads somewhere that is not the browser's, and one can be
// put in the directory's place between two tries. For an entry that is
// itself a link, it tries to delete the link itself, since the deletion
// follows no link inside the entry. The check reads `path`'s directory and
// the deletion takes `path`: two calls, with nothing holding the directory
// between them, which the deletion resolves again. A stated limit: a
// process of the user's own that puts a link in place of `Xrio Sessions` can
// lead a deletion's empty file and rename into the link's target, and,
// between `DeleteEntry`'s check and its deletion, the deletion of the entry
// there with the name of the one being deleted: a Session's directory, one
// renamed aside, or an earlier run's entry.
bool DeleteEntry(const base::FilePath& path) {
  return !base::IsLink(path.DirName()) && base::DeletePathRecursively(path);
}

// Deletes each of `paths`, entries of the Sessions' directory, and tries
// again for those it could not, until `give_up`, after `delay`, which
// doubles each time. A try made before `give_up` can schedule one more, so
// the last is asked for up to kLongestRetryDelay after it.
void DeleteUntilGone(std::vector<base::FilePath> paths,
                     base::TimeTicks give_up,
                     base::TimeDelta delay) {
  std::erase_if(paths, &DeleteEntry);
  if (!paths.empty() && base::TimeTicks::Now() < give_up) {
    PostRetry(base::BindOnce(&DeleteUntilGone, std::move(paths), give_up,
                             NextRetryDelay(delay)),
              delay);
  }
}

// Puts an empty file at a Session's directory's path, which fails while the
// directory is there.
bool PutFile(const base::FilePath& directory) {
  return base::File(directory, base::File::FLAG_CREATE | base::File::FLAG_WRITE)
      .IsValid();
}

// A Session's deletion, from one try to the next.
struct SessionDeletion {
  base::FilePath directory;
  // Until when it tries again (kRetriesFor), and after how long.
  base::TimeTicks give_up;
  base::TimeDelta delay;
  // The number of the next name the directory is moved aside to, its own
  // name with the number as its extension. Each is used once, so no try
  // moves the directory to where an earlier one moved it.
  int next_aside = 0;
  // Where earlier tries moved it, which could not be deleted yet.
  std::vector<base::FilePath> moved_aside;
};

// Deletes a Session's storage directory and leaves an empty file in its
// place. Writers that finish after the BrowserContext is gone, such as the
// network service saving its state or a cache writing its index, create the
// directories of the file they write, and would put the directory back with
// some of the Session's data in it. Under a file, nothing can be created. The
// file holds nothing, and goes with the user data directory, or at the next
// start (DeleteStorageOfEarlierRuns).
//
// The directory is moved aside first, so the file is in place however long
// the deletion takes. A writer can create the directory again before the
// file is created, so moving repeats until it is. Moving is a rename, never a
// copy. A directory that cannot be moved is deleted where it is, as far as
// it can be, and the file put in its place once it is gone. What could not
// be deleted, the directory where it is or what was moved aside, is tried
// again (kRetriesFor).
void DeleteSessionStorage(SessionDeletion deletion) {
  const base::FilePath& directory = deletion.directory;
  base::CreateDirectory(directory.DirName());
  bool ended = true;
  while (!PutFile(directory)) {
    const base::FilePath aside = directory.AddExtensionASCII(
        base::NumberToString(deletion.next_aside++));
    if (base::ReplaceFile(directory, aside, nullptr)) {
      deletion.moved_aside.push_back(aside);
      continue;
    }
    DeleteEntry(directory);
    ended = PutFile(directory);
    break;
  }
  std::erase_if(deletion.moved_aside, &DeleteEntry);
  if (base::TimeTicks::Now() >= deletion.give_up) {
    return;
  }
  const base::TimeDelta delay = deletion.delay;
  deletion.delay = NextRetryDelay(delay);
  if (!ended) {
    PostRetry(base::BindOnce(&DeleteSessionStorage, std::move(deletion)),
              delay);
  } else if (!deletion.moved_aside.empty()) {
    PostRetry(base::BindOnce(&DeleteUntilGone, std::move(deletion.moved_aside),
                             deletion.give_up, deletion.delay),
              delay);
  }
}

// The names of the directories of the Sessions marked while the storage
// earlier runs left is deleted (DeleteStorageOfEarlierRuns), for about a
// minute after the browser starts, which that deletion leaves alone. A
// Session is marked before anything of its storage exists, so a directory of
// this browser's is named here before the deletion can find it. Nothing is
// kept outside that time, nor if the browser closes in it.
class SessionsMarkedWhileDeleting {
 public:
  static SessionsMarkedWhileDeleting& Get() {
    static base::NoDestructor<SessionsMarkedWhileDeleting> sessions;
    return *sessions;
  }

  void Start() {
    base::AutoLock lock(lock_);
    deleting_ = true;
  }

  void Add(const base::FilePath::StringType& name) {
    base::AutoLock lock(lock_);
    if (deleting_) {
      names_.insert(name);
    }
  }

  bool Contains(const base::FilePath::StringType& name) {
    base::AutoLock lock(lock_);
    return names_.contains(name);
  }

  void Stop() {
    base::AutoLock lock(lock_);
    deleting_ = false;
    names_.clear();
  }

 private:
  base::Lock lock_;
  bool deleting_ GUARDED_BY(lock_) = false;
  std::set<base::FilePath::StringType> names_ GUARDED_BY(lock_);
};

// Deletes every entry in `sessions` but the directories of this browser's
// Sessions, and those moved aside to be deleted (DeleteSessionStorage), which
// are named by their Session with an extension. It does so again after
// `delay`, which doubles each time, until `give_up` (kRetriesFor): an entry
// that cannot be deleted yet, as one whose file a process of the earlier run
// still holds on Windows, goes once it is let go, and so does one such a
// process writes again, as the network service saving its state as it ends.
// The Sessions marked meanwhile stay named until then. Through a `sessions`
// that is a link, or a junction on Windows, when checked before it lists
// the directory, it deletes nothing, and each deletion checks again, with
// the window DeleteEntry's stated limit names.
void DeleteEntriesOfEarlierRuns(const base::FilePath& sessions,
                                base::TimeTicks give_up,
                                base::TimeDelta delay) {
  if (!base::IsLink(sessions)) {
    base::FileEnumerator entries(
        sessions, /*recursive=*/false,
        base::FileEnumerator::FILES | base::FileEnumerator::DIRECTORIES);
    for (base::FilePath entry = entries.Next(); !entry.empty();
         entry = entries.Next()) {
      if (!SessionsMarkedWhileDeleting::Get().Contains(
              entry.BaseName().RemoveFinalExtension().value())) {
        DeleteEntry(entry);
      }
    }
  }
  if (base::TimeTicks::Now() >= give_up) {
    SessionsMarkedWhileDeleting::Get().Stop();
    return;
  }
  PostRetry(base::BindOnce(&DeleteEntriesOfEarlierRuns, sessions, give_up,
                           NextRetryDelay(delay)),
            delay);
}

// The mark, which owns the Session's storage directory. A BrowserContext's
// user data is destroyed after its storage partitions, so the directory is
// deleted once the Session can no longer open anything in it. A closing
// browser waits for the deletion's first try, so a Session still open then
// is deleted too, but for what its processes still hold, which on Windows
// stays until the next start.
class SessionMark final : public base::SupportsUserData::Data {
 public:
  explicit SessionMark(base::FilePath storage_directory)
      : storage_directory_(std::move(storage_directory)) {}

  ~SessionMark() override {
    base::ThreadPool::PostTask(
        FROM_HERE,
        {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
         base::TaskShutdownBehavior::BLOCK_SHUTDOWN},
        base::BindOnce(&DeleteSessionStorage,
                       SessionDeletion{
                           .directory = storage_directory_,
                           .give_up = base::TimeTicks::Now() + kRetriesFor,
                           .delay = kFirstRetryDelay,
                       }));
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
  const base::FilePath directory =
      user_data_directory.Append(kSessionsDirectory)
          .AppendASCII(context.UniqueId());
  SessionsMarkedWhileDeleting::Get().Add(directory.BaseName().value());
  context.SetUserData(kSessionContextKey,
                      std::make_unique<SessionMark>(directory));
}

void DeleteStorageOfEarlierRuns(const base::FilePath& user_data_directory) {
  SessionsMarkedWhileDeleting::Get().Start();
  base::ThreadPool::PostTask(
      FROM_HERE,
      {base::MayBlock(), base::TaskPriority::USER_VISIBLE,
       base::TaskShutdownBehavior::SKIP_ON_SHUTDOWN},
      base::BindOnce(&DeleteEntriesOfEarlierRuns,
                     user_data_directory.Append(kSessionsDirectory),
                     base::TimeTicks::Now() + kRetriesFor, kFirstRetryDelay));
}

bool IsSessionContext(const content::BrowserContext& context) {
  return GetMark(context) != nullptr;
}

ScopedAnsweredRedirect::ScopedAnsweredRedirect(
    content::WebContents& web_contents,
    AnsweredRedirect redirect)
    : web_contents_(web_contents.GetWeakPtr()) {
  web_contents.SetUserData(
      kAnsweredRedirectKey,
      std::make_unique<AnsweredRedirectData>(std::move(redirect)));
}

ScopedAnsweredRedirect::~ScopedAnsweredRedirect() {
  if (web_contents_) {
    web_contents_->RemoveUserData(kAnsweredRedirectKey);
  }
}

const AnsweredRedirect* AnsweredRedirectOf(
    content::NavigationHandle& navigation) {
  if (const auto* kept = static_cast<const AnsweredRedirectData*>(
          navigation.GetUserData(kAnsweredRedirectKey))) {
    return &kept->redirect();
  }
  content::WebContents* web_contents = navigation.GetWebContents();
  const auto* given =
      web_contents ? static_cast<const AnsweredRedirectData*>(
                         web_contents->GetUserData(kAnsweredRedirectKey))
                   : nullptr;
  if (!given || !navigation.IsInPrimaryMainFrame() ||
      navigation.IsRendererInitiated() ||
      !(navigation.GetPageTransition() & ui::PAGE_TRANSITION_FROM_API) ||
      navigation.GetReloadType() != content::ReloadType::NONE ||
      navigation.IsHistory() || navigation.GetURL() != given->redirect().from) {
    return nullptr;
  }
  navigation.SetUserData(kAnsweredRedirectKey,
                         std::make_unique<AnsweredRedirectData>(
                             given->redirect()));
  return &static_cast<const AnsweredRedirectData*>(
              navigation.GetUserData(kAnsweredRedirectKey))
              ->redirect();
}

bool SkipsInterceptors(content::FrameTreeNodeId frame_tree_node_id,
                       const GURL& url,
                       size_t chain_length,
                       const net::RedirectInfo& last_redirect) {
  content::FrameTreeNode* frame =
      content::FrameTreeNode::GloballyFindByID(frame_tree_node_id);
  if (!frame || !frame->navigation_request()) {
    return false;
  }
  const AnsweredRedirect* redirect =
      AnsweredRedirectOf(*frame->navigation_request());
  return redirect && url == redirect->from &&
         (chain_length <= 1 || !last_redirect.critical_ch_restart_time.is_null());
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

}  // namespace xrio
