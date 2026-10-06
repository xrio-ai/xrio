// SPDX-License-Identifier: AGPL-3.0-only

#include "xrio/browser/session_storage.h"

#include <map>

#include "base/check.h"
#include "base/no_destructor.h"
#include "base/synchronization/lock.h"
#include "base/thread_annotations.h"

namespace xrio {
namespace {

struct Registry {
  base::Lock lock;
  // Keys are only compared, never dereferenced.
  std::map<const content::BrowserContext*, base::FilePath> directories
      GUARDED_BY(lock);
};

Registry& GetRegistry() {
  static base::NoDestructor<Registry> registry;
  return *registry;
}

}  // namespace

void BindSessionStorageDirectory(const content::BrowserContext* context,
                                 const base::FilePath& directory) {
  CHECK(context);
  CHECK(!directory.empty());
  Registry& registry = GetRegistry();
  base::AutoLock lock(registry.lock);
  CHECK(registry.directories.emplace(context, directory).second);
}

base::FilePath GetSessionStorageDirectory(
    const content::BrowserContext* context) {
  Registry& registry = GetRegistry();
  base::AutoLock lock(registry.lock);
  const auto entry = registry.directories.find(context);
  return entry == registry.directories.end() ? base::FilePath() : entry->second;
}

void RetireSessionStorageDirectory(const content::BrowserContext* context) {
  Registry& registry = GetRegistry();
  base::AutoLock lock(registry.lock);
  registry.directories.erase(context);
}

}  // namespace xrio
