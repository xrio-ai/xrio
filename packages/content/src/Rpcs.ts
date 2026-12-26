// SPDX-License-Identifier: AGPL-3.0-only
import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import { Transferable } from "effect/workers"
import { ResolvedMode } from "xrio-contract"
import { CheckedFormats, Completeness, MeasuredRead } from "./Completeness.ts"
import {
  CoverageAsked,
  CoverageRead,
  DocumentBody,
  DocumentInputsRead,
  LookInputsAsked,
  LookInputsRead,
  Mark,
  MarkInputsAsked,
  MarkInputsRead
} from "./CompleteReadText.ts"
import { ReadFailure, UnreadablePdf } from "./Errors.ts"
import { RenderedPage, RenderOptions, Source } from "./Reading.ts"
import { PageSignals } from "./Signals.ts"

/**
 * A page a worker holds parsed between its inspection and its render, named
 * by the caller, which numbers pages across all its workers, so that no two
 * hold the same number.
 */
const HeldPage = Schema.Int

/**
 * What a Content worker does: inspects a page and holds its parse under the
 * number given, renders a page from the parse it holds, if any, and lets a
 * held parse go; checks whether a page's Formats are complete; reads the
 * inputs of the complete reads' score from a page's text; and reads a PDF's
 * text as HTML.
 */
export class ContentRpcs extends RpcGroup.make(
  Rpc.make("Inspect", {
    payload: { page: HeldPage, source: Source, mode: ResolvedMode, scriptsRan: Schema.Boolean },
    // Whether the worker kept the page's parse for its render: it keeps none
    // for a page whose Formats' parse passed the depth's bound.
    success: Schema.Struct({ signals: PageSignals, held: Schema.Boolean }),
    error: ReadFailure
  }),
  Rpc.make("Render", {
    payload: { page: Schema.optionalKey(HeldPage), source: Source, options: RenderOptions },
    success: RenderedPage,
    error: ReadFailure
  }),
  Rpc.make("Release", { payload: { page: HeldPage } }),
  Rpc.make("CheckCompleteness", {
    payload: { source: Source, formats: CheckedFormats },
    success: Completeness,
    error: ReadFailure
  }),
  Rpc.make("MeasureRead", {
    payload: { source: Source, formats: CheckedFormats },
    success: MeasuredRead,
    error: ReadFailure
  }),
  Rpc.make("ReadDocumentInputs", {
    payload: { body: DocumentBody, markdown: Schema.String },
    success: DocumentInputsRead,
    error: ReadFailure
  }),
  Rpc.make("ReadMarkInputs", {
    payload: { mark: Mark, asked: MarkInputsAsked },
    success: MarkInputsRead,
    error: ReadFailure
  }),
  Rpc.make("ReadLookInputs", {
    payload: { asked: LookInputsAsked },
    success: LookInputsRead,
    error: ReadFailure
  }),
  Rpc.make("ReadCoverage", {
    payload: { asked: CoverageAsked },
    success: CoverageRead,
    error: ReadFailure
  }),
  // As bytes: `Schema.Uint8Array` would cross as base64, a third longer, and as
  // one string, which a body of some 400 MiB would make longer than V8 allows.
  Rpc.make("ReadPdf", { payload: { body: Transferable.Uint8Array }, success: Schema.String, error: UnreadablePdf })
) {}
