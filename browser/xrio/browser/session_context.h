// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_CONTEXT_H_
#define XRIO_BROWSER_SESSION_CONTEXT_H_

#include <cstddef>

#include "base/files/file_path.h"
#include "base/memory/weak_ptr.h"
#include "content/common/content_export.h"
#include "content/public/browser/frame_tree_node_id.h"
#include "url/gurl.h"

namespace content {
class BrowserContext;
class NavigationHandle;
class WebContents;
}

namespace net {
struct RedirectInfo;
}

namespace xrio {

// Marks a BrowserContext as a Session's while Chrome constructs it, before
// anything that reads the mark exists: the off-the-record profile Chrome
// creates for DevTools, which is how Target.createBrowserContext and
// Xrio.createSessionContext both make a Session's. The Session keeps its
// storage in a directory of its own under `user_data_directory`, which is
// deleted with the BrowserContext.
CONTENT_EXPORT void MarkSessionContext(
    content::BrowserContext& context,
    const base::FilePath& user_data_directory);

// Deletes what earlier runs of the browser left of their Sessions' storage
// in `user_data_directory`: the directories of Sessions still open when a
// browser crashed or was killed, and, on Windows, of those open when it
// closed, which it could not delete while its own processes held their
// files; and the empty files ended Sessions leave. Called once as the browser
// starts, before any Session exists. It deletes on a task of its own,
// queued now, and does so again for about a minute, so that what a process
// of the earlier run still holds on Windows, or writes again as it ends,
// goes too; it leaves the directories of the Sessions marked meanwhile.
// Through a Sessions' directory that is a link, or a junction on Windows, it
// deletes nothing, but for a link put in place between a deletion's check and
// the deletion itself, a stated limit (DeleteEntry in session_context.cc).
CONTENT_EXPORT void DeleteStorageOfEarlierRuns(
    const base::FilePath& user_data_directory);

// Whether a BrowserContext is a Session's. It is off the record and keeps
// nothing once the Session ends, as incognito does, but must look like a
// regular profile to its pages, so the incognito branches a page can observe
// check it to answer as a regular profile does. It reads only the
// BrowserContext, so content and the components below Chrome's profiles can
// ask too.
CONTENT_EXPORT bool IsSessionContext(const content::BrowserContext& context);

// A navigation sent through a page that the browser answers itself
// (Xrio.navigateThrough): its request for `from`, the page it is sent
// through, is answered with a redirect to `to` before it is sent.
struct CONTENT_EXPORT AnsweredRedirect {
  GURL from;
  GURL to;
};

// Gives the navigation to `redirect.from` that starts in `web_contents` while
// it lives the redirect to answer. The navigation keeps it from its start
// (AnsweredRedirectOf), so it still has it when it goes on later, after the
// page's beforeunload.
class CONTENT_EXPORT ScopedAnsweredRedirect {
 public:
  ScopedAnsweredRedirect(content::WebContents& web_contents,
                         AnsweredRedirect redirect);
  ScopedAnsweredRedirect(const ScopedAnsweredRedirect&) = delete;
  ScopedAnsweredRedirect& operator=(const ScopedAnsweredRedirect&) = delete;
  ~ScopedAnsweredRedirect();

 private:
  const base::WeakPtr<content::WebContents> web_contents_;
};

// The redirect the browser answers for `navigation`, if it is a navigation
// sent through a page, or none. Asked first while it starts, in
// NavigationRequest's constructor, inside a ScopedAnsweredRedirect, it takes
// that redirect as its own when it is the primary main frame's navigation from
// DevTools to the redirect's `from`, neither a reload nor a history one, and
// keeps it. Its first request for `from` is answered by the network service,
// which its loader asks to (xrio::GiveAnsweredRedirect), and the preconnects
// Chrome starts with a navigation, which would open a connection to `from`'s
// origin, are skipped for it (in LoadingPredictorTabHelper and
// NavigationRequest). Every other navigation is Chrome's.
CONTENT_EXPORT const AnsweredRedirect* AnsweredRedirectOf(
    content::NavigationHandle& navigation);

// Whether the loader of the navigation in the frame `frame_tree_node_id` sends
// its request for `url` to the network service past the loader's own
// interceptors, as a service worker's, so that the network service answers
// it: the navigation is one sent through a page (AnsweredRedirectOf), `url` is
// that page, and the request is its chain's first (`chain_length` 1) or a
// Critical-CH restart's return to it, which its redirect, `last_redirect`,
// says. A site's own redirect back to that page goes through them as any
// redirect does. DevTools' interception, outside the loader, still sees it.
CONTENT_EXPORT bool SkipsInterceptors(content::FrameTreeNodeId frame_tree_node_id,
                                      const GURL& url,
                                      size_t chain_length,
                                      const net::RedirectInfo& last_redirect);

// Whether a BrowserContext keeps its storage in memory: an off-the-record one
// does, except a Session's. A page can measure where storage is, from what an
// HTTP cache keeps to how fast a file is written, so a Session's is on disk,
// as a regular profile's is. Where Chromium chooses memory for storage because
// a BrowserContext is off the record, it asks this instead.
CONTENT_EXPORT bool KeepsStorageInMemory(content::BrowserContext& context);

// The directory a BrowserContext's storage goes in: a Session's own, or the
// BrowserContext's path for any other, which an off-the-record profile shares
// with its regular one.
CONTENT_EXPORT base::FilePath StorageDirectory(
    const content::BrowserContext& context);

// Sets whether the navigations of a BrowserContext's pages act on Early
// Hints: the preloads and preconnects Chrome starts on a navigation's 103
// response, before its final response, outside DevTools, which can neither
// see nor stop them. The Engine sets it for a navigation it holds at its
// response, so that the site gets the document's request and no other.
// Read and set on the UI thread.
CONTENT_EXPORT void SetIgnoresEarlyHints(content::BrowserContext& context,
                                         bool ignored);

// Whether the navigations of a BrowserContext's pages ignore Early Hints. A
// BrowserContext acts on them, as Chrome's do, unless SetIgnoresEarlyHints
// says otherwise.
CONTENT_EXPORT bool IgnoresEarlyHints(const content::BrowserContext& context);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_CONTEXT_H_
