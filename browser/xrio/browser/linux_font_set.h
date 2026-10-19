// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_LINUX_FONT_SET_H_
#define XRIO_BROWSER_LINUX_FONT_SET_H_

#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/files/file_path.h"
#include "base/memory/read_only_shared_memory_region.h"
#include "base/memory/ref_counted.h"
#include "base/sequence_checker.h"
#include "content/common/content_export.h"
#include "third_party/skia/include/core/SkRefCnt.h"
#include "ui/gfx/font_render_params.h"

typedef struct _FcConfig FcConfig;
class SkFontConfigInterface;

namespace xrio {

// A Linux distribution's default fonts and fontconfig configuration, bundled
// under xrio_fonts/<set>/ as the distribution lays them out
// (tools/linux-font-set.py). The browser's own fontconfig answers from it
// with that directory as its sysroot, so the configuration's paths hold, and
// a Session presenting the distribution finds its fonts as Chrome there does,
// less the fonts of any package the set's .packages file leaves out, whose
// characters a Session draws in another font or none.
//
// The configuration is built once and never changed. Everything but loading
// runs on the one sequence that serves every Session's fonts: fontconfig is
// safe with a configuration only one thread uses at a time.
class CONTENT_EXPORT LinuxFontSet final
    : public base::RefCountedThreadSafe<LinuxFontSet> {
 public:
  // A face fontconfig chose: its file, its index in the file, which holds a
  // named instance's index in its high 16 bits, and its family and style.
  struct Face {
    base::FilePath path;
    int ttc_index = 0;
    std::string family;
    bool bold = false;
    bool italic = false;
  };

  // Builds a set from its directory, or returns null when the directory does
  // not hold one or fontconfig cannot read its configuration. Blocks:
  // fontconfig reads every font's file. Writes nothing, as the set's
  // configuration names no cache directory. The faces' paths are below the
  // directory's real path.
  static scoped_refptr<LinuxFontSet> Load(const base::FilePath& path);

  LinuxFontSet(const LinuxFontSet&) = delete;
  LinuxFontSet& operator=(const LinuxFontSet&) = delete;

  // An interface over the set for Skia, which matches family names as Chrome
  // does on Linux, refusing a replacement that is not metric-compatible.
  sk_sp<SkFontConfigInterface> CreateInterface() const;

  // Whether that interface matches a family, as skia::MakeTypefaceFromName
  // does when Chrome on Linux makes the desktop's interface font.
  bool MatchesFamily(const std::string& family) const;

  // The face for a character that the requested font lacks, in the language
  // of the text, as gfx::GetFallbackFontForChar finds it: the first face of
  // fontconfig's sorted list for the language that has the character.
  std::optional<Face> FallbackFor(uint32_t character,
                                  const std::string& locale);

  // How text in a family is drawn, as gfx::GetFontRenderParams gives it:
  // the desktop's settings, then the set's fontconfig rules for the face.
  gfx::FontRenderParams RenderParams(
      const gfx::FontRenderParamsQuery& query,
      const gfx::FontRenderParams& desktop) const;

  // The face local() finds by its PostScript name, else by its full name, as
  // Chrome on Linux finds it: an SFNT font's alone.
  std::optional<Face> MatchLocal(std::string_view name) const;

  // An id for a font file, by which a renderer opens it through any of its
  // connections to the font service, as Chrome's one font service gives
  // every connection the same ids; and the file an id names, or an empty
  // path.
  uint32_t FileId(const base::FilePath& path);
  base::FilePath FileFor(uint32_t id) const;

  // The faces the Local Font Access API lists, as Chrome on Linux lists
  // fontconfig's: TrueType and CFF faces, each once, by PostScript name, in
  // the serialized table a renderer reads. Built the first time.
  base::ReadOnlySharedMemoryRegion FaceTable();

 private:
  friend class base::RefCountedThreadSafe<LinuxFontSet>;
  class SortedFaces;

  LinuxFontSet(base::FilePath root, FcConfig* config);
  ~LinuxFontSet();

  struct FcConfigDeleter {
    void operator()(FcConfig* config) const;
  };

  const base::FilePath root_;
  // Declared before the sorted lists, which hold its fonts, so that it
  // outlives them.
  const std::unique_ptr<FcConfig, FcConfigDeleter> config_;
  // The sorted list for each language a fallback lookup asked for.
  std::map<std::string, std::unique_ptr<SortedFaces>> sorted_by_locale_;
  base::ReadOnlySharedMemoryRegion face_table_;
  std::vector<base::FilePath> files_;
  SEQUENCE_CHECKER(sequence_checker_);
};

}  // namespace xrio

#endif  // XRIO_BROWSER_LINUX_FONT_SET_H_
