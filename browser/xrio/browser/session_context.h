// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_CONTEXT_H_
#define XRIO_BROWSER_SESSION_CONTEXT_H_

#include <optional>

#include "base/files/file_path.h"
#include "content/common/content_export.h"
#include "url/gurl.h"

namespace content {
class BrowserContext;
class WebContents;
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

// Whether a BrowserContext is a Session's. It is off the record and keeps
// nothing once the Session ends, as incognito does, but must look like a
// regular profile to its pages, so the incognito branches a page can observe
// check it to answer as a regular profile does. It reads only the
// BrowserContext, so content and the components below Chrome's profiles can
// ask too.
CONTENT_EXPORT bool IsSessionContext(const content::BrowserContext& context);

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

// Marks the next navigation of `web_contents` that DevTools starts, when it
// is to `url`, as one the client answers itself before it is sent: the
// Xrio.markAnsweredNavigation command, which the Engine sends right before it
// navigates to its arrival's page. A later mark replaces it.
CONTENT_EXPORT void MarkAnsweredNavigation(content::WebContents& web_contents,
                                           const GURL& url);

// The URL of the navigation the client's mark is for, or none.
CONTENT_EXPORT std::optional<GURL> AnsweredNavigationMark(
    const content::WebContents& web_contents);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_CONTEXT_H_
