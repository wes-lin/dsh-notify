/**
 * Split one chat message into sequentially-pushed parts.
 *
 * Chat channels cap a single message (WeChat ClawBot, WeCom markdown, Telegram
 * 4096), so a long reply used to be truncated with a trailing `…` and the reader
 * lost the tail outright. Splitting keeps every character and pushes the rest as
 * follow-up messages.
 *
 * Naive `slice()` is wrong for chat text: cutting through a markdown table leaves
 * a dangling partial row, and a partial row dissolves the WHOLE table back into
 * literal pipe text on renderers like WeChat ClawBot — the exact regression
 * `truncateAtLine` was added to avoid. So this splitter:
 *
 *   - cuts only between lines (`max` is a soft cap: a part may be exceeded by
 *     the one line that would otherwise be cut in half);
 *   - hard-splits a single line that is itself longer than the cap, preferring
 *     a sentence boundary;
 *   - replays a table's header + separator rows atop every continuation part, so
 *     the continuation still renders as a table;
 *   - closes an open ``` fence at a part's end and reopens it on the next;
 *   - balances parts around `remaining / partsLeft`, so a 2100-character reply
 *     becomes two readable halves instead of 2000 + a 100-character tail.
 */

/** Options for {@link splitMessage}. */
export interface SplitOptions {
  /** Soft cap per part, in characters. */
  max: number
  /** Runaway guard: stop after this many parts and mark the tail truncated. */
  maxParts?: number
  /** Decorate each part once the total is known (e.g. `（2/3）`). */
  decorate?: (part: string, index: number, total: number) => string
}

/** No single notification is worth 20 chat messages; more is a bug, not a feature. */
const DEFAULT_MAX_PARTS = 20

/** Appended to the final part when the runaway guard stopped the split. */
const TRUNCATED_MARKER = '…（内容过长，后续已截断）'

/** A fence line: ``` or ```lang. */
const FENCE = /^\s*```/

/** Whether a line belongs to a markdown table. Mirrors the renderer rule in `wechat.ts`. */
function isTableRow(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed.startsWith('|')) return true
  return /^\|?[\s:|-]*-+[\s:|-]*\|?$/.test(trimmed) && trimmed.includes('-')
}

/** Whether a line is a table's `|---|` separator row. */
function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.includes('-') && /^[\s|:-]+$/.test(trimmed) && isTableRow(line)
}

/**
 * Split a message into parts, in order.
 *
 * @param text - the message body (newline separated).
 * @param options - cap, guard, and optional decorator.
 * @returns one or more parts. A message within `max` yields a single part.
 */
export function splitMessage(text: string, options: SplitOptions): string[] {
  const max = Math.floor(options.max)
  if (!Number.isFinite(max) || max < 1) {
    throw new Error(`splitMessage: max must be a positive integer, got ${String(options.max)}`)
  }
  const maxParts = Math.max(1, Math.floor(options.maxParts ?? DEFAULT_MAX_PARTS))
  const body = text.replace(/\r\n/g, '\n')

  const parts = body.length <= max ? [body] : splitBody(body, max, maxParts)

  if (parts.length === 1 || options.decorate === undefined) return parts
  return parts.map((part, index) => options.decorate!(part, index, parts.length))
}

/**
 * Line-aware split of an over-long body.
 *
 * @param body - newline-separated message, longer than `max`.
 * @param max - soft cap per part.
 * @param maxParts - runaway guard.
 * @returns the parts, in order.
 */
function splitBody(body: string, max: number, maxParts: number): string[] {
  const lines = splitOverlongLines(body.split('\n'), max)

  // Fence state entering each line, so a boundary can close and reopen it.
  const fenceBefore: Array<string | null> = []
  let openFence: string | null = null
  for (const line of lines) {
    fenceBefore.push(openFence)
    if (FENCE.test(line)) openFence = openFence === null ? line.trimEnd() : null
  }
  // `openFence` now holds the state entering a (nonexistent) line past the end,
  // which is what the part-ending check reads when the body ends inside a fence.
  fenceBefore.push(openFence)

  // Table header to replay for each line index (empty when no replay is needed).
  const replay = tableReplays(lines)

  const parts: string[] = []
  let index = 0
  let consumed = 0

  while (index < lines.length && parts.length < maxParts) {
    const prefix: string[] = []
    const fence = fenceBefore[index]
    if (fence !== null) prefix.push(fence)
    prefix.push(...replay[index]!)

    let length = joinedLength(prefix) + (prefix.length > 0 ? 1 : 0)
    const chosen: string[] = []

    // This part's share of what is left, never above the cap.
    const remaining = body.length - consumed
    const partsLeft = Math.max(1, Math.ceil(remaining / max))
    const target = Math.min(max, Math.ceil(remaining / partsLeft))

    while (index < lines.length) {
      const line = lines[index]!
      // A joining newline is charged only when the part already has content:
      // the first line of a part carries no leading separator, and the last
      // line of the message carries no trailing one.
      const add = line.length + (prefix.length + chosen.length > 0 ? 1 : 0)
      // Reserve the closing fence if this part would end inside one.
      const closing = fenceBefore[index + 1] !== null && fenceBefore[index + 1] !== undefined ? 4 : 0
      if (chosen.length > 0 && length + add > target - closing) break
      chosen.push(line)
      length += add
      index += 1
      consumed += add
    }

    const suffix = fenceBefore[index] != null ? ['```'] : []
    parts.push([...prefix, ...chosen, ...suffix].join('\n').trimEnd())
  }

  if (parts.length === maxParts && index < lines.length) {
    const last = parts[parts.length - 1]!
    if (!last.includes(TRUNCATED_MARKER)) {
      parts[parts.length - 1] = `${last}\n\n${TRUNCATED_MARKER}`
    }
  }
  return parts
}

/** Length of lines joined by newlines (no trailing newline). */
function joinedLength(lines: readonly string[]): number {
  if (lines.length === 0) return 0
  return lines.reduce((sum, line) => sum + line.length, 0) + lines.length - 1
}

/**
 * The table header rows a part must replay when it starts at each line index.
 *
 * A table block is a run of rows; its header is the first row plus the
 * separator row when present. Indices inside the header replay nothing; indices
 * later in the block replay the header so the continuation renders as a table.
 *
 * @param lines - the message lines.
 * @returns one entry per line index (empty array when no replay is needed).
 */
function tableReplays(lines: readonly string[]): string[][] {
  const replay: string[][] = lines.map(() => [])

  let index = 0
  while (index < lines.length) {
    if (!isTableRow(lines[index]!)) {
      index += 1
      continue
    }
    // Found a table block starting at `index`.
    const start = index
    const header: string[] = [lines[start]!]
    if (start + 1 < lines.length && isTableSeparator(lines[start + 1]!)) {
      header.push(lines[start + 1]!)
    }
    // Walk to the end of the block.
    let end = start + header.length
    while (end < lines.length && isTableRow(lines[end]!)) end += 1
    // Continuation parts (starting past the header) replay it.
    for (let i = start + header.length; i < end; i += 1) replay[i] = header
    index = end
  }
  return replay
}

/**
 * Hard-split any single line longer than `max`, preferring a sentence boundary
 * near the end so the cut does not bisect a word when avoidable.
 *
 * @param lines - message lines.
 * @param max - cap per line.
 * @returns lines where every element is at most `max` characters.
 */
function splitOverlongLines(lines: readonly string[], max: number): string[] {
  const out: string[] = []
  for (const line of lines) {
    if (line.length <= max) {
      out.push(line)
      continue
    }
    let rest = line
    while (rest.length > max) {
      const window = rest.slice(0, max)
      const floor = Math.floor(max / 2)
      let cut = -1
      for (const marker of ['。', '！', '？', '. ', '! ', '? ', '，', ', ', ' ']) {
        const at = window.lastIndexOf(marker)
        if (at >= floor) {
          cut = at + marker.length
          break
        }
      }
      if (cut <= 0) cut = max
      out.push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
    if (rest.length > 0) out.push(rest)
  }
  return out
}
