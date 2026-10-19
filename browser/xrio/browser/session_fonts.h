// SPDX-License-Identifier: AGPL-3.0-only
#ifndef XRIO_BROWSER_SESSION_FONTS_H_
#define XRIO_BROWSER_SESSION_FONTS_H_

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/containers/flat_map.h"
#include "base/files/file_path.h"
#include "base/memory/read_only_shared_memory_region.h"
#include "base/memory/ref_counted.h"
#include "content/common/content_export.h"
#include "xrio/browser/windows_fonts.h"
#include "xrio/common/persona.h"
#include "xrio/common/session_fonts.h"

namespace blink {
struct RendererPreferences;
namespace web_pref {
struct WebPreferences;
}
}  // namespace blink

namespace xrio {

// The fonts a Session's pages find, in place of the host's: its Persona's
// operating system's own, the font packs and other families the Persona
// holds, each drawn by a bundled open font whose file is never renamed or
// changed. Built once for a Session, then read by the services that answer
// its renderers, on any thread.
//
// A Linux Persona's fonts are its desktop's font set instead, which the
// Session's font services answer from (linux_font_service.h): it holds the
// set's name, and the settings Chrome on that desktop gives its pages.
// Another operating system's Persona finds only the packs and families it
// holds, and its text is drawn in a bundled font no name finds.
class CONTENT_EXPORT SessionFonts final
    : public base::RefCountedThreadSafe<SessionFonts> {
 public:
  // A face the Session presents, and the bundled face drawn for it.
  struct Face {
    Face();
    Face(const Face&);
    Face(Face&&);
    Face& operator=(const Face&);
    Face& operator=(Face&&);
    ~Face();

    // The family pages find it in, empty for a face of a bundled font that
    // only stands in for a missing character.
    std::string family;
    // Its weight, from 100 to 900, its width, from 1 for ultra-condensed to
    // 9 for ultra-expanded, and its slope, as pages ask for them.
    int weight = 400;
    int width = kNormalFontWidth;
    bool italic = false;
    // The names local() finds it by, and the name of its style. Empty for
    // a face of a bundled font.
    std::string full_name;
    std::string postscript_name;
    std::string style;
    // The bundled file drawn for it, as an index into files(), and the
    // face's index in that file's collection.
    size_t file = 0;
    int ttc_index = 0;
    // The bundled variable font's position for the face, on its weight and
    // width axes, where the font has them.
    std::optional<float> weight_axis;
    std::optional<float> width_axis;
    // How much wider the bundled face is drawn than its own design, so that
    // its advance is the presented face's.
    float scale = 1;
  };

  // `browser_locale` is the locale Chrome's interface would have on the
  // Persona's device, which chooses some of Chrome's default fonts.
  static scoped_refptr<const SessionFonts> Create(
      const Persona& persona,
      std::string_view browser_locale);

  SessionFonts(const SessionFonts&) = delete;
  SessionFonts& operator=(const SessionFonts&) = delete;

  // The directory of the bundled fonts, beside the browser's executable.
  static base::FilePath Directory();

  // The face a page finds by a family name and a style, or null. As Chrome
  // on Windows finds it: the family by its name in any language, ignoring
  // case, or by a bitmap font's name Chrome replaces; else, for a name
  // ending in a weight such as " Light" or a width such as " Condensed", the
  // family without it, in that weight or width; then the family's face
  // closest to the style, as CSS matches faces.
  const Face* MatchFamily(std::string_view family,
                          int weight,
                          int width,
                          bool italic) const;

  // The face local() finds by its PostScript name or its full name in any
  // language, ignoring case, or null.
  const Face* MatchLocal(std::string_view name) const;

  // The face drawn when a page names no family: on Windows, DirectWrite's
  // default, the system font of the browser locale; else a bundled
  // sans-serif face.
  Face Default(int weight, int width, bool italic) const;

  // The faces to try, in order, for a character the requested family lacks:
  // the families Chrome on Windows tries for its script, then bundled fonts
  // of every script. `locale` is the text's language, which picks the
  // writing of Han characters. Whether a face has the character is for the
  // caller to check in its file.
  std::vector<const Face*> FallbackFaces(uint32_t character,
                                         std::string_view locale) const;

  // Every family pages can find by name, as presented.
  std::vector<std::string> FamilyNames() const;

  // The faces the Local Font Access API lists, as Chrome lists a device's:
  // each face once, by its PostScript name, with its family, style and full
  // name, in the serialized table a renderer reads.
  base::ReadOnlySharedMemoryRegion FaceTable() const;

  // The bundled files the faces are drawn by, by name in Directory().
  const std::vector<std::string>& files() const { return files_; }

  // The font set of a Linux Persona's desktop, or empty for any other.
  const std::string& linux_font_set() const { return linux_font_set_; }
  // The family a Linux Persona's desktop names system-ui by.
  const std::string& system_ui_family() const { return system_ui_family_; }

  // Chrome's default fonts for the Persona's device and browser locale, in
  // place of the host's: the generic families for each script, the first
  // installed of a list where Chrome takes it, and the smallest font sizes.
  // Leaves the settings unchanged for an operating system whose fonts are
  // not presented.
  void ApplyWebPreferences(blink::web_pref::WebPreferences& preferences) const;

  // The system font, which `system-ui` sets text in, and text measured with
  // the fractional advances of Windows' natural layout.
  void ApplyRendererPreferences(blink::RendererPreferences& preferences) const;

  // The names a Session's renderers draw wider, and by how much, for their
  // switch (xrio/common/session_fonts.h); empty when no face is scaled.
  std::string ScaleSwitchValue() const;

 private:
  friend class base::RefCountedThreadSafe<SessionFonts>;

  SessionFonts();
  ~SessionFonts();

  // Adds a family, with its faces, and the names local() finds them by.
  void AddFamily(std::string_view name, std::vector<Face> faces);
  const std::vector<Face>* FindFamily(std::string_view name) const;
  // A bundled stand-in's face closest to a presented style.
  Face StandInFaceFor(StandIn stand_in,
                      int weight,
                      int width,
                      bool italic,
                      float scale);
  size_t FileIndex(std::string_view file);
  // The face table, as FaceTable() gives copies of it.
  base::ReadOnlySharedMemoryRegion BuildFaceTable() const;

  bool windows_ = false;
  std::string browser_locale_;
  // A Linux Persona's font set, the family its desktop sets system-ui in,
  // and its display's scale.
  std::string linux_font_set_;
  std::string system_ui_family_;
  float device_scale_factor_ = 1;
  std::vector<std::string> files_;
  // Families and local() names, by their case-folded names, and the English
  // name of each family that has a name in another language.
  base::flat_map<std::string, std::vector<Face>> families_;
  base::flat_map<std::string, std::string> family_aliases_;
  base::flat_map<std::string, Face> local_names_;
  // The bundled sans-serif faces for text in no named family.
  std::vector<Face> default_faces_;
  // Each stand-in's regular face, for characters no family has.
  base::flat_map<StandIn, Face> fallback_faces_;
  // The face table, built once, as the faces never change.
  base::ReadOnlySharedMemoryRegion face_table_;
};

}  // namespace xrio

#endif  // XRIO_BROWSER_SESSION_FONTS_H_
