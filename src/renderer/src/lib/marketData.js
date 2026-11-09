/**
 * Dataset loading.
 *
 * Bundled CSVs live in src/renderer/public/data (copied to out/renderer/data when
 * packaged). The renderer cannot fetch() local files under file://, so the text is
 * requested through the preload bridge, which reads it in the main process.
 *
 * User imports are cached in localStorage and take precedence over a bundled file
 * with the same name.
 */

import { parseCsvText } from './csvParse'

export { parseCsvText, parseTimestamp } from './csvParse'

const CUSTOM_PREFIX = 'jb_custom_dataset_'
const datasetCache = new Map()
// A full 5-year 1-minute dataset is ~2.5M candles (hundreds of MB once parsed).
// Keep a small candle budget instead of caching every visited symbol, which
// would exhaust the renderer's heap. Small (e.g. 15-minute) datasets can still
// keep a couple of entries cached.
const MAX_CACHED_CANDLES = 400_000

function putCached(name, candles) {
  datasetCache.delete(name)
  datasetCache.set(name, candles)
  let total = 0
  datasetCache.forEach((value) => {
    total += value.length
  })
  while (datasetCache.size > 1 && total > MAX_CACHED_CANDLES) {
    const oldest = datasetCache.keys().next().value
    total -= datasetCache.get(oldest).length
    datasetCache.delete(oldest)
  }
}

export const BUNDLED_SYMBOLS = ['XAUUSD', 'EURUSD', 'BTCUSD', 'NAS100', 'GBPUSD', 'USDJPY', 'US500']

function normalizeSymbol(symbol) {
  return String(symbol || '')
    .trim()
    .toUpperCase()
}

export function isBundledSymbol(symbol) {
  return BUNDLED_SYMBOLS.includes(normalizeSymbol(symbol))
}

export function listCustomSymbols() {
  const names = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key && key.startsWith(CUSTOM_PREFIX)) names.push(key.slice(CUSTOM_PREFIX.length))
    }
  } catch {
    return []
  }
  return names.sort()
}

export function readCustomDataset(symbol) {
  try {
    return localStorage.getItem(CUSTOM_PREFIX + normalizeSymbol(symbol))
  } catch {
    return null
  }
}

/** Best-effort cache of an uploaded CSV. False means storage was unavailable or full. */
export function rememberCustomDataset(symbol, text) {
  try {
    localStorage.setItem(CUSTOM_PREFIX + normalizeSymbol(symbol), text)
    return true
  } catch {
    return false
  }
}

/** Loads a bundled or previously uploaded dataset, parsing it once per session. */
export async function loadSymbolDataset(symbol) {
  const name = normalizeSymbol(symbol)
  if (datasetCache.has(name)) return datasetCache.get(name)

  const custom = readCustomDataset(name)
  if (custom) {
    const candles = parseCsvText(custom)
    putCached(name, candles)
    return candles
  }

  if (typeof window === 'undefined' || !window.api?.loadDataset) {
    throw new Error('Market data bridge unavailable')
  }

  const text = await window.api.loadDataset(name)
  const candles = parseCsvText(text)
  if (candles.length === 0) throw new Error(`Dataset ${name} has no usable rows`)

  putCached(name, candles)
  return candles
}

export function cacheDataset(symbol, candles) {
  putCached(normalizeSymbol(symbol), candles)
}
