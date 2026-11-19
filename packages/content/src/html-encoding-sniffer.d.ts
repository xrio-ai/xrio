// SPDX-License-Identifier: AGPL-3.0-only
// The options of html-encoding-sniffer 7.0.0, which its own package does not
// type, and which @types/html-encoding-sniffer, written for 3.x, lacks.
declare module "html-encoding-sniffer" {
  interface Options {
    /** Sniffs as for XML, by the XML declaration, rather than as for HTML, by `<meta>`. */
    readonly xml?: boolean
    /** The encoding label the transport names, as a `Content-Type` charset does; it wins over all but a byte order mark. */
    readonly transportLayerEncodingLabel?: string | undefined
    /** The encoding when nothing names one. */
    readonly defaultEncoding?: string
    /** How many bytes the HTML `<meta>` prescan reads; never given with `xml`, which makes it throw. */
    readonly maxPrescanBytes?: number
  }

  /** The canonical name of the encoding the bytes are in, by the HTML standard's encoding sniffing. */
  function htmlEncodingSniffer(bytes: Uint8Array, options?: Options): string

  export = htmlEncodingSniffer
}
