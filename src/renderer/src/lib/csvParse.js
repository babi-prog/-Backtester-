/**
 * Universal OHLC CSV parser (no bundler-specific imports, so it can be unit tested
 * directly in Node).
 *
 * Handles MT4/MT5 (split date + time columns), TradingView, Dukascopy and Binance
 * exports, comma/semicolon/tab delimiters, quoted cells, decimal commas and
 * unix-second, unix-millisecond or ISO timestamps.
 */

const DATE_TIME_RE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/
const DATE_ONLY_RE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/
const TIME_ONLY_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/

function unquote(value) {
  let v = String(value ?? '').trim()
  if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
    v = v.slice(1, -1).replace(/""/g, '"')
  }
  return v.trim()
}

export function parseNumber(value) {
  let s = unquote(value).replace(/\s/g, '')
  if (!s) return NaN
  const lastComma = s.lastIndexOf(',')
  const lastDot = s.lastIndexOf('.')
  if (lastComma !== -1 && lastDot !== -1) {
    // Both separators present: whichever comes last is the decimal separator.
    if (lastComma > lastDot) s = s.replace(/\./g, '').replace(/,/g, '.') // 1.234,56
    else s = s.replace(/,/g, '') // 1,234.56
  } else if (lastComma !== -1) {
    const parts = s.split(',')
    if (parts.length > 2) s = parts.join('') // 1,234,567
    else s = parts.join('.') // 1,23 or 1,234 (decimal comma)
  }
  const n = Number(s)
  return Number.isFinite(n) ? n : NaN
}

/** Parses one timestamp cell: unix ms, unix seconds, ISO or numeric date strings. */
export function parseTimestamp(value) {
  const raw = unquote(value)
  if (!raw) return null

  if (/^-?\d+(\.\d+)?$/.test(raw)) {
    const n = Number(raw)
    if (!Number.isFinite(n)) return null
    if (n > 1e15) return Math.floor(n / 1e6) // microseconds -> seconds
    if (n > 1e12) return Math.floor(n / 1000) // milliseconds -> seconds
    if (n > 1e9) return Math.floor(n) // already seconds
    return null
  }

  const dateTime = raw.match(DATE_TIME_RE)
  if (dateTime) {
    return (
      Date.UTC(
        Number(dateTime[1]),
        Number(dateTime[2]) - 1,
        Number(dateTime[3]),
        Number(dateTime[4]),
        Number(dateTime[5]),
        Number(dateTime[6] || 0)
      ) / 1000
    )
  }

  const dateOnly = raw.match(DATE_ONLY_RE)
  if (dateOnly) {
    return Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])) / 1000
  }

  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null
}

/** Combines a date cell with a separate time cell (MT4/MT5 style). */
function parseSplitDateTime(dateCell, timeCell) {
  const dateMatch = unquote(dateCell).match(DATE_ONLY_RE)
  const timeMatch = unquote(timeCell).match(TIME_ONLY_RE)
  if (!dateMatch || !timeMatch) return null
  return (
    Date.UTC(
      Number(dateMatch[1]),
      Number(dateMatch[2]) - 1,
      Number(dateMatch[3]),
      Number(timeMatch[1]),
      Number(timeMatch[2]),
      Number(timeMatch[3] || 0)
    ) / 1000
  )
}

function detectDelimiter(text) {
  const sample = text
    .slice(0, 4000)
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .slice(0, 5)
  const candidates = [',', ';', '\t']
  let best = ','
  let bestScore = -1
  for (const delimiter of candidates) {
    const rows = sample.map((line) => line.split(delimiter))
    // Ignore candidates that do not produce an OHLC-like column count.
    const valid = rows.filter((cells) => cells.length >= 4)
    if (valid.length === 0) continue

    // The strongest signal is whether the first column still parses as a
    // timestamp. This is what distinguishes a semicolon file with decimal
    // commas ("2021-01-01;1,22395") from a comma file.
    const timestampCells = valid.filter((cells) => parseTimestamp(cells[0]) !== null).length
    const counts = valid.map((cells) => cells.length)
    let mode = counts[0]
    let modeCount = 0
    for (const count of counts) {
      const occurrences = counts.filter((c) => c === count).length
      if (occurrences > modeCount) {
        mode = count
        modeCount = occurrences
      }
    }
    const score = timestampCells * 1e6 + modeCount * 1e3 + mode
    if (score > bestScore) {
      best = delimiter
      bestScore = score
    }
  }
  return best
}

/**
 * Parses OHLC CSV text into candles sorted ascending by time, with duplicate
 * timestamps collapsed (last row wins) so charts never see unordered data.
 */
export function parseCsvText(text) {
  const content = String(text || '').replace(/^\uFEFF/, '')
  if (!content.trim()) return []

  const delimiter = detectDelimiter(content)
  const lines = content.split(/\r?\n/)
  const byTime = new Map()

  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const cells = line.split(delimiter)
    if (cells.length < 4) continue

    // Split date + time must be tried first: a bare date cell would otherwise
    // parse as midnight and collapse every intraday row onto the same timestamp.
    let time = null
    let consumed = 1

    if (cells.length > 1) {
      const split = parseSplitDateTime(cells[0], cells[1])
      if (split !== null) {
        time = split
        consumed = 2
      }
    }

    if (time === null) time = parseTimestamp(cells[0])

    if (time === null || !Number.isFinite(time)) continue // header or junk row

    const prices = []
    for (let i = consumed; i < cells.length; i++) {
      const value = parseNumber(cells[i])
      if (Number.isFinite(value)) prices.push(value)
      if (prices.length === 4) break
    }
    if (prices.length < 4) continue

    const [open, high, low, close] = prices
    if (high < low) continue

    byTime.set(time, { time, open, high, low, close })
  }

  return [...byTime.values()].sort((a, b) => a.time - b.time)
}
