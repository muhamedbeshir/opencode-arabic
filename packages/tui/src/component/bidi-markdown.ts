import {
  CodeRenderable,
  MarkdownRenderable,
  TextRenderable,
  TextTableRenderable,
  type ChunkRenderContext,
  type OnChunksCallback,
  type OptimizedBuffer,
  type RGBA,
  type TextBufferView,
  type TextChunk,
} from "@opentui/core"
import { hasRtl, layoutBidiText, paintBidiCell, bidiSelectionColors, widthOffsetToBoundary, type BidiLayout } from "../util/bidi"

// Markdown bidi painting, installed once on CodeRenderable itself so every
// markdown-prose block inherits it: top-level paragraphs and headings, list
// items, blockquotes and table fallbacks. OpenTUI builds those code blocks
// internally (list rows and streaming updates never consult renderNode), so
// per-instance patching always misses surfaces; the prototype sees them all.
//
// Only blocks whose content carries strong RTL characters AND whose filetype
// is unset or "markdown" take the bidi path. Fenced code blocks carry a real
// filetype and English-only blocks have no RTL, so both keep the stock
// painter bit-for-bit. The logical string is never mutated: isolates live in
// a layout-only stream, and the native buffer only ever holds wrapped logical
// text, so selection and copy keep working.

type StyledSource = {
  text: string
  chunks: TextChunk[]
  // Char offset where each chunk starts within text.
  offsets: number[]
}

type BidiCodeState = {
  styled: StyledSource | undefined
  layout: BidiLayout | undefined
  // Logical source text of the current layout.
  source: string
  width: number
  // Bumped on every captured chunk update so style-only changes (same text,
  // new styles) still rebuild the layout instead of painting a stale one.
  styledVersion: number
  paintedVersion: number
  chunksWrapper: OnChunksCallback | undefined
}

const blockStates = new WeakMap<CodeRenderable, BidiCodeState>()
let prototypePatched = false

function blockState(renderable: CodeRenderable) {
  let state = blockStates.get(renderable)
  if (!state) {
    state = {
      styled: undefined,
      layout: undefined,
      source: "",
      width: 0,
      styledVersion: 0,
      paintedVersion: -1,
      chunksWrapper: undefined,
    }
    blockStates.set(renderable, state)
  }
  return state
}

function proseFiletype(renderable: CodeRenderable) {
  return (renderable as unknown as { filetype?: unknown }).filetype
}

// Wraps onChunks once per instance so tree-sitter styled chunks are captured
// for the paint below.
function ensureChunksWrapped(renderable: CodeRenderable, state: BidiCodeState) {
  const current = renderable.onChunks
  if (current === state.chunksWrapper) return
  const previous = current
  const wrapper: OnChunksCallback = async (chunks: TextChunk[], context: ChunkRenderContext) => {
    const result = previous ? await previous(chunks, context) : undefined
    const captured = result ?? chunks
    let text = ""
    const offsets: number[] = []
    for (const chunk of captured) {
      offsets.push(text.length)
      text += chunk.text
    }
    state.styled = { text, chunks: captured, offsets }
    state.styledVersion++
    state.layout = undefined
    return result
  }
  state.chunksWrapper = wrapper
  renderable.onChunks = wrapper
}

// 0.6.x paints text through the native scene, which captures each class's
// prototype.renderSelf at definition time — replacing the prototype method is
// therefore ignored (prose rendered in logical order). Markdown builds every
// prose block through a factory dispatched through `this`, so wrapping it and
// attaching a per-instance paint (own properties ARE honored by the scene)
// reaches paragraphs, headings, list items, blockquotes and streaming updates.
//
// The factory changed shape across OpenTUI versions:
//   - <=0.8: createMarkdownCodeRenderable() builds every prose block as a
//     CodeRenderable.
//   - 0.9+: the factory is gone. buildDefault(index, current) builds prose
//     (paragraph/heading/html, incl. list-item and quote children) as a
//     TextRenderable bound to the native doc, fenced code as a CodeRenderable
//     with a real filetype (attachBidiCodePaint leaves those on the stock
//     painter), and tables/quotes/lists as containers. Table cells never pass
//     through buildDefault; TextTableRenderable paints them (see below).
// Wrapping the wrong name is silent — stock keeps painting prose in logical
// order — so the bidi-render test asserts both installs landed.
export function installBidiCodePaint() {
  if (prototypePatched) return
  prototypePatched = true
  const proto = MarkdownRenderable.prototype as unknown as {
    createMarkdownCodeRenderable?: (...args: unknown[]) => CodeRenderable
    buildDefault?: (index: number, current: unknown) => unknown
  }
  const stockFactory = proto.createMarkdownCodeRenderable
  if (stockFactory) {
    proto.createMarkdownCodeRenderable = function (...args: unknown[]) {
      const renderable = stockFactory.apply(this, args)
      attachBidiCodePaint(renderable)
      return renderable
    }
    return
  }
  const stockBuildDefault = proto.buildDefault
  if (!stockBuildDefault) return
  proto.buildDefault = function (index: number, current: unknown) {
    const result = stockBuildDefault.call(this, index, current)
    if (result instanceof TextRenderable) attachBidiTextPaint(result)
    else if (result instanceof CodeRenderable) attachBidiCodePaint(result)
    return result
  }
}

type CodePaintable = CodeRenderable & { renderSelf: (buffer: OptimizedBuffer) => void }

// The captured native paint body: on 0.6.2 the scene registered this exact
// function at class-definition time, so calling it directly reproduces the
// stock render for non-RTL blocks.
const stockCodeRenderSelf = (CodeRenderable.prototype as unknown as {
  renderSelf: (this: CodeRenderable, buffer: OptimizedBuffer) => void
}).renderSelf

// Attaches the bidi paint to one code renderable. Real-code blocks (any real
// filetype) keep the stock painter bit-for-bit; markdown prose without RTL
// defers at paint time inside paintBidiBlock.
export function attachBidiCodePaint(renderable: CodeRenderable) {
  const filetype = proseFiletype(renderable)
  if (filetype !== undefined && filetype !== "markdown") return
  const state = blockState(renderable)
  ensureChunksWrapped(renderable, state)
  ;(renderable as CodePaintable).renderSelf = (buffer: OptimizedBuffer) => {
    paintBidiBlock(renderable, state, buffer, () => stockCodeRenderSelf.call(renderable, buffer))
  }
  publishPaintHook(renderable)
}

// 0.9 prose paint (see installBidiCodePaint). The stock painter for a prose
// TextRenderable is TextBufferRenderable.renderSelf, promoted through the
// prototype chain; it is captured here because the native scene dispatches
// the per-instance override, not the prototype method.
const stockTextRenderSelf = (
  TextRenderable.prototype as unknown as {
    renderSelf: (this: TextRenderable, buffer: OptimizedBuffer) => void
  }
).renderSelf

const textPaintAttached = new WeakSet<TextRenderable>()

// Attaches the bidi paint to one markdown prose block (0.9 TextRenderable).
// The buffer keeps logical styled text exactly as the stock painter leaves
// it; only the cells painted into the frame are reordered, so selection and
// copy keep working. Chunk styles are read fresh at paint time because a
// restyle rewrites them without changing the logical text.
export function attachBidiTextPaint(renderable: TextRenderable) {
  if (textPaintAttached.has(renderable)) return
  textPaintAttached.add(renderable)
  let cachedSource: string | undefined
  let cachedWidth = 0
  let cachedLayout: BidiLayout | undefined
  const target = renderable as unknown as { renderSelf: (buffer: OptimizedBuffer) => void }
  target.renderSelf = (buffer: OptimizedBuffer) => {
    const source = renderable.plainText
    if (!hasRtl(source) || renderable.width <= 0) {
      cachedLayout = undefined
      cachedSource = undefined
      stockTextRenderSelf.call(renderable, buffer)
      return
    }
    if (!cachedLayout || cachedWidth !== renderable.width || cachedSource !== source) {
      cachedLayout = layoutBidiText(source, renderable.width)
      cachedWidth = renderable.width
      cachedSource = source
    }
    paintBidiTextLines(buffer, renderable, cachedLayout)
  }
  publishPaintHook(renderable)
}

function paintBidiTextLines(buffer: OptimizedBuffer, renderable: TextRenderable, layout: BidiLayout) {
  const source = renderable.plainText
  const chunks = renderable.chunks
  const offsets: number[] = []
  let at = 0
  for (const chunk of chunks) {
    offsets.push(at)
    at += chunk.text.length
  }
  const styled: StyledSource | undefined =
    chunks.length > 0 && at === source.length ? { text: source, chunks, offsets } : undefined
  const defaultFg = renderable.fg
  const defaultBg = renderable.bg
  const defaultAttributes = renderable.attributes
  const selection = renderable.getSelection()
  const selectionBg = renderable.selectionBg
  const selectionFg = renderable.selectionFg
  const selStart = selection ? widthOffsetToBoundary(layout, selection.start) : -1
  const selEnd = selection ? widthOffsetToBoundary(layout, selection.end) : -1
  for (let i = 0; i < layout.lines.length; i++) {
    const line = layout.lines[i]
    if (!line) continue
    const y = renderable.screenY + i
    if (y < 0 || y >= buffer.height) continue
    const x0 = line.rtl ? renderable.screenX + renderable.width - line.width : renderable.screenX
    for (const cell of line.cells) {
      const x = x0 + cell.col
      if (x < 0 || x >= buffer.width) continue
      const glyph = layout.glyphs[cell.glyph]
      const chunk = styled && glyph ? chunkAt(styled, glyph.charIndex) : undefined
      const cellFg = chunk?.fg ?? defaultFg
      const cellBg = chunk?.bg ?? defaultBg
      const selected = selStart >= 0 && cell.glyph >= selStart && cell.glyph < selEnd
      const colors = selected ? bidiSelectionColors(cellFg, cellBg, selectionBg, selectionFg) : undefined
      paintBidiCell(
        buffer,
        x,
        y,
        cell.char,
        colors?.fg ?? cellFg,
        colors?.bg ?? cellBg,
        chunk?.attributes ?? defaultAttributes,
      )
    }
  }
}

// 0.7 captures the paint hook on the instance at construction, so an
// own-property override stays invisible to the scene until the hooks are
// re-read; 0.6 dispatched own properties directly and has no refreshHooks, so
// the call is only there when the version provides it.
function publishPaintHook(renderable: CodeRenderable | TextRenderable) {
  const refresh = (renderable as unknown as { refreshHooks?: () => void }).refreshHooks
  if (typeof refresh !== "function") return
  refresh.call(renderable)
}

// Catalogue override so JSX <code> surfaces (inline markdown snippets rendered
// outside MarkdownRenderable) get the same treatment.
export class BidiCodeRenderable extends CodeRenderable {
  constructor(...args: ConstructorParameters<typeof CodeRenderable>) {
    super(...args)
    attachBidiCodePaint(this)
  }
}

function paintBidiBlock(
  renderable: CodeRenderable,
  state: BidiCodeState,
  buffer: OptimizedBuffer,
  paintStock: () => void,
) {
  const content = renderable.content
  if (!hasRtl(content) || renderable.width <= 0) {
    state.layout = undefined
    paintStock()
    return
  }

  if (
    state.source !== content ||
    state.width !== renderable.width ||
    state.paintedVersion !== state.styledVersion
  ) {
    state.source = content
    state.width = renderable.width
    state.paintedVersion = state.styledVersion
    state.layout = layoutBidiText(content, renderable.width)
  }

  paintStyledLines(buffer, state, renderable)
}

function paintStyledLines(buffer: OptimizedBuffer, state: BidiCodeState, renderable: CodeRenderable) {
  const layout = state.layout
  if (!layout) return
  // Styles apply only when the captured chunk text still matches the layout
  // source; otherwise the paint falls back to the renderable defaults (the
  // brief streaming window before tree-sitter styling lands).
  const styled = state.styled && state.styled.text === state.source ? state.styled : undefined
  const defaultFg = renderable.fg
  const defaultBg = renderable.bg
  const defaultAttributes = renderable.attributes
  const selection = renderable.getSelection()
  const selectionBg = renderable.selectionBg
  const selectionFg = renderable.selectionFg
  const selStart = selection ? widthOffsetToBoundary(layout, selection.start) : -1
  const selEnd = selection ? widthOffsetToBoundary(layout, selection.end) : -1
  const width = renderable.width
  for (let i = 0; i < layout.lines.length; i++) {
    const line = layout.lines[i]
    const y = renderable.screenY + i
    if (y < 0 || y >= buffer.height) continue
    const x0 = line.rtl ? renderable.screenX + width - line.width : renderable.screenX
    for (const cell of line.cells) {
      const x = x0 + cell.col
      if (x < 0 || x >= buffer.width) continue
      const chunk = styled ? chunkAt(styled, layout.glyphs[cell.glyph].charIndex) : undefined
      const cellFg = chunk?.fg ?? defaultFg
      const cellBg = chunk?.bg ?? defaultBg
      const selected = selStart >= 0 && cell.glyph >= selStart && cell.glyph < selEnd
      const colors = selected ? bidiSelectionColors(cellFg, cellBg, selectionBg, selectionFg) : undefined
      paintBidiCell(
        buffer,
        x,
        y,
        cell.char,
        colors?.fg ?? cellFg,
        colors?.bg ?? cellBg,
        chunk?.attributes ?? defaultAttributes,
      )
    }
  }
}

function chunkAt(source: StyledSource, charIndex: number) {
  let lo = 0
  let hi = source.offsets.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (source.offsets[mid] <= charIndex) lo = mid
    else hi = mid - 1
  }
  const chunk = source.chunks[lo]
  return chunk && charIndex < source.offsets[lo] + chunk.text.length ? chunk : undefined
}

// Markdown tables are drawn by @opentui/core's TextTableRenderable, which paints
// each cell with the native (BiDi-unaware) drawTextBuffer. It never goes through
// CodeRenderable, so the prose painter above cannot reach it and cell content is
// emitted in logical order (Arabic reads reversed). This installs a cell painter:
// any cell whose logical text carries strong RTL is laid out with UAX #9 and
// painted cell-by-cell, right-aligned per RTL line, so Arabic reads naturally
// without disturbing the grid, borders or column widths. Reordered cells fall
// back to the table defaults for styling because per-run styles live in the
// native buffer and are not readable from JS.

type TableCell = {
  textBuffer: { getPlainText(): string }
  textBufferView: TextBufferView
}

type TableInternals = {
  _cells: Array<Array<TableCell | undefined>>
  _rowCount: number
  _columnCount: number
  _cellPaddingX: number
  _cellPaddingY: number
  _defaultFg: RGBA
  _defaultBg: RGBA
  _defaultAttributes: number
  _layout: { columnOffsets: number[]; rowOffsets: number[]; columnWidths: number[]; rowHeights: number[] }
  getHorizontalCellPadding(): number
  getVerticalCellPadding(): number
}

// Two paint entry points exist across @opentui versions: 0.8 renders cells
// with `drawCells(buffer, x, y)`, earlier cores used
// `drawCellRange(buffer, firstRow, lastRow)` with absolute offsets. Patching
// the wrong name is silent: the stock painter keeps drawing cell content in
// logical order, which is exactly the "table text reads backwards" failure.
type TablePaint = {
  drawCells?: (this: TextTableRenderable, buffer: OptimizedBuffer, x: number, y: number) => void
  drawCellRange?: (this: TextTableRenderable, buffer: OptimizedBuffer, firstRow: number, lastRow: number) => void
  // Name of the paint entry point that was actually patched. Set only on a
  // successful install so a future rename surfaces as a missing marker in the
  // table test instead of silently painting cells in logical order.
  __bidiTable?: "drawCells" | "drawCellRange"
}

type TableCellLayout = {
  text: string
  width: number
  lines: BidiLayout["lines"]
}

const tableCellLayouts = new WeakMap<TableCell, TableCellLayout>()

function tableLines(cell: TableCell, text: string, width: number) {
  const cached = tableCellLayouts.get(cell)
  if (cached && cached.text === text && cached.width === width) return cached.lines
  const lines = layoutBidiText(text, width).lines
  tableCellLayouts.set(cell, { text, width, lines })
  return lines
}

export function installBidiTablePaint() {
  const proto = TextTableRenderable.prototype as unknown as TablePaint
  if (proto.__bidiTable) return

  // 0.8: drawCells(buffer, x, y), offsets relative to the renderable origin.
  const stockCells = proto.drawCells
  if (stockCells) {
    proto.drawCells = function (this: TextTableRenderable, buffer, x, y) {
      const table = this as unknown as TableInternals
      if (!paintBidiCells(table, buffer, x, y, 0, table._rowCount - 1)) stockCells.call(this, buffer, x, y)
    }
    proto.__bidiTable = "drawCells"
    return
  }

  // <0.8: drawCellRange(buffer, firstRow, lastRow), offsets already absolute.
  const stockRange = proto.drawCellRange
  if (!stockRange) return
  proto.drawCellRange = function (this: TextTableRenderable, buffer, firstRow, lastRow) {
    const table = this as unknown as TableInternals
    if (!paintBidiCells(table, buffer, 0, 0, firstRow, lastRow)) stockRange.call(this, buffer, firstRow, lastRow)
  }
  proto.__bidiTable = "drawCellRange"
}

// paintBidiCells paints every row in [firstRow, lastRow]. Returns false when no
// cell carries strong RTL so the caller can hand the whole frame to the stock
// painter instead of duplicating its behaviour.
function paintBidiCells(
  table: TableInternals,
  buffer: OptimizedBuffer,
  originX: number,
  originY: number,
  firstRow: number,
  lastRow: number,
) {
  const hasRtlCell = table._cells.some((row) =>
    row.some((cell) => !!cell && hasRtl(cell.textBuffer.getPlainText())),
  )
  if (!hasRtlCell) return false

  const colOffsets = table._layout.columnOffsets
  const rowOffsets = table._layout.rowOffsets
  const columnWidths = table._layout.columnWidths
  const rowHeights = table._layout.rowHeights
  const contentPadding = table.getHorizontalCellPadding()
  const verticalPadding = typeof table.getVerticalCellPadding === "function" ? table.getVerticalCellPadding() : 0
  const fg = table._defaultFg
  const bg = table._defaultBg
  const attributes = table._defaultAttributes
  const rows = Math.min(lastRow, table._rowCount - 1)
  for (let rowIdx = Math.max(0, firstRow); rowIdx <= rows; rowIdx++) {
    const row = table._cells[rowIdx]
    if (!row) continue
    const cellY = originY + (rowOffsets[rowIdx] ?? 0) + 1 + table._cellPaddingY
    // Never paint past the row's measured height: a line our wrapper produced
    // beyond the native wrap would otherwise bleed over the border and into the
    // next row, which is what a "broken table" looks like on screen.
    const contentHeight = Math.max(1, (rowHeights?.[rowIdx] ?? 1) - verticalPadding)
    for (let colIdx = 0; colIdx < table._columnCount; colIdx++) {
      const cell = row[colIdx]
      if (!cell) continue
      const x = originX + (colOffsets[colIdx] ?? 0) + 1 + table._cellPaddingX
      const text = cell.textBuffer.getPlainText()
      if (!hasRtl(text)) {
        buffer.drawTextBuffer(cell.textBufferView, x, cellY)
        continue
      }
      const contentWidth = Math.max(1, (columnWidths[colIdx] ?? 1) - contentPadding)
      const lines = tableLines(cell, text, contentWidth)
      for (let i = 0; i < lines.length && i < contentHeight; i++) {
        const line = lines[i]
        const y = cellY + i
        if (y < 0 || y >= buffer.height) continue
        const x0 = x + (line.rtl ? Math.max(0, contentWidth - line.width) : 0)
        for (const part of line.cells) {
          if (part.col >= contentWidth) continue
          const cellX = x0 + part.col
          if (cellX < 0 || cellX >= buffer.width) continue
          paintBidiCell(buffer, cellX, y, part.char, fg, bg, attributes)
        }
      }
    }
  }
  return true
}

