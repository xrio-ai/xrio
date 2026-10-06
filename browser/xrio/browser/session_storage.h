// SPDX-License-Identifier: AGPL-3.0-only

#ifndef XRIO_BROWSER_SESSION_STORAGE_H_
#define XRIO_BROWSER_SESSION_STORAGE_H_

#include "base/files/file_path.h"

namespace content {
class BrowserContext;
}

namespace xrio {

// Binds a directory admitted before profile construction. Call before starting
// profile services; a binding neither starts disk backends nor grants cleanup
// authority. Each BrowserContext has at most one binding.
void BindSessionStorageDirectory(const content::BrowserContext* context,
                                 const base::FilePath& directory);

// Returns the admitted directory, or an empty path when no binding exists.
// Keys are only compared, so storage sequences do not dereference the context.
base::FilePath GetSessionStorageDirectory(
    const content::BrowserContext* context);

// Retires the binding after storage partitions shut down. The profile lifetime
// owner retains the directory until it has verified that every writer stopped.
// This operation does not remove files or acknowledge cleanup completion.
void RetireSessionStorageDirectory(const content::BrowserContext* context);

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_STORAGE_H_
