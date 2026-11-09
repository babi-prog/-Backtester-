#!/usr/bin/env node
/**
 * Historical market data pipeline (5 years, 15-minute base candles).
 *
 * Downloads OHLC data from Dukascopy via dukascopy-node, normalizes it into
 *     time,open,high,low,close
 * (10-digit Unix seconds, UTC, ascending, de-duplicated) and writes one CSV per
 * symbol to src/renderer/public/data/<SYMBOL>.csv.
 *
 * Any symbol whose download fails, times out or comes back too short is replaced
 * with a deterministic synthetic dataset covering the full requested range, so
 * all four files always exist.
 *
 * Usage:
 *   node scripts/fetch-market-data.mjs                       # 2021-01-01 .. today, all symbols
 *   node scripts/fetch-market-data.mjs --from 2021-01-01 --to 2026-11-04
 *   node scripts/fetch-market-data.mjs --symbol XAUUSD       # one symbol only
 *   node scripts/fetch-market-data.mjs --timeframe h1        # base granularity (default m15)
 *   node scripts/fetch-market-data.mjs --no-download         # regenerate synthetic only
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const RAW_DIR = join(ROOT, '.dukascopy-raw')
const CACHE_DIR = join(ROOT, '.dukascopy-cache')
const OUT_DIR = process.env.JB_DATA_DIR
  ? join(ROOT, process.env.JB_DATA_DIR)
  : join(ROOT, 'src', 'renderer', 'public', 'data')

const TODAY = new Date().toISOString().slice(0, 10)

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}
const FROM = flag('from', '2021-01-01')
const TO = flag('to', TODAY)
const ONLY = flag('symbol', null)
const NO_DOWNLOAD = args.includes('--no-download')

const TIMEFRAMES = ['m1', 'm5', 'm15', 'm30', 'h1', 'h4', 'd1', 'mn1']
const TIMEFRAME = flag('timeframe', 'm15')
const MIN_EXPECTED_ROWS = 5000

if (!TIMEFRAMES.includes(TIMEFRAME)) {
  console.error(`Unsupported timeframe: ${TIMEFRAME} (use ${TIMEFRAMES.join(', ')})`)
  process.exit(1)
}

/** Dukascopy instrument id -> bundled file name + synthetic fallback profile. */
const INSTRUMENTS = [
  {
    instrument: 'xauusd',
    symbol: 'XAUUSD',
    profile: { start: 1830, end: 4320, vol: 0.045, weekend: false, hours: null }
  },
  {
    instrument: 'eurusd',
    symbol: 'EURUSD',
    profile: { start: 1.1285, end: 1.174, vol: 0.032, weekend: false, hours: null }
  },
  {
    instrument: 'btcusd',
    symbol: 'BTCUSD',
    profile: { start: 29300, end: 87900, vol: 0.16, weekend: true, hours: null }
  },
  {
    instrument: 'usatechidxusd',
    symbol: 'NAS100',
    profile: { start: 12880, end: 25280, vol: 0.06, weekend: false, hours: [13, 21] }
  },
  {
    instrument: 'gbpusd',
    symbol: 'GBPUSD',
    profile: { start: 1.366, end: 1.274, vol: 0.034, weekend: false, hours: null }
  },
  {
    instrument: 'usdjpy',
    symbol: 'USDJPY',
    profile: { start: 103.2, end: 157.4, vol: 0.035, weekend: false, hours: null }
  },
  {
    instrument: 'usa500idxusd',
    symbol: 'US500',
    profile: { start: 3700, end: 6800, vol: 0.05, weekend: false, hours: [13, 21] }
  }
]

function toSeconds(dateString) {
  return Math.floor(Date.parse(`${dateString}T00:00:00Z`) / 1000)
}

function download({ instrument, symbol }) {
  console.log(`\n→ downloading ${symbol} (${instrument}, ${TIMEFRAME}) ${FROM} .. ${TO}`)
  const started = Date.now()
  try {
    execFileSync(
      'npx',
      [
        '--yes',
        'dukascopy-node',
        '-i',
        instrument,
        '-from',
        FROM,
        '-to',
        TO,
        '-t',
        TIMEFRAME,
        '-f',
        'csv',
        '-dir',
        RAW_DIR,
        '-ch',
        '-chpath',
        CACHE_DIR,
        '-bs',
        '10',
        '-bp',
        '1000',
        '-r',
        '5',
        '-rp',
        '1500',
        '--rate-limit-retries',
        '3',
        '-fr'
      ],
      { stdio: 'inherit', shell: process.platform === 'win32' }
    )
    console.log(`  done in ${((Date.now() - started) / 1000).toFixed(0)}s`)
    return true
  } catch (error) {
    console.error(`  ✗ download failed: ${error.message}`)
    return false
  }
}

function parseRaw(file) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  const byTime = new Map()
  for (const line of lines) {
    if (!line.trim()) continue
    const cols = line.split(',')
    if (cols.length < 5) continue
    let time = Number(cols[0])
    if (!Number.isFinite(time)) continue // header
    if (time > 1e12) time = Math.floor(time / 1000)
    const open = Number(cols[1])
    const high = Number(cols[2])
    const low = Number(cols[3])
    const close = Number(cols[4])
    if (![open, high, low, close].every(Number.isFinite) || high < low) continue
    byTime.set(time, { time, open, high, low, close })
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time)
}

/* ---------------------------------------------------------------- */
/* synthetic fallback                                               */
/* ---------------------------------------------------------------- */

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function gaussianFrom(rand) {
  let u = 0
  let v = 0
  while (u === 0) u = rand()
  while (v === 0) v = rand()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

function isTradingBar(time, profile) {
  const date = new Date(time * 1000)
  const day = date.getUTCDay()
  if (!profile.weekend && (day === 0 || day === 6)) return false
  if (profile.hours) {
    const hour = date.getUTCHours()
    if (hour < profile.hours[0] || hour >= profile.hours[1]) return false
  }
  return true
}

/** Deterministic GBM-ish series anchored to the profile's start/end prices. */
function generateSynthetic(symbol, profile, from, to) {
  const rand = mulberry32([...symbol].reduce((hash, ch) => hash * 31 + ch.charCodeAt(0), 7))
  const fromSec = toSeconds(from)
  const toSec = toSeconds(to)
  const step = 900

  const times = []
  for (let t = fromSec; t < toSec; t += step) {
    if (isTradingBar(t, profile)) times.push(t)
  }

  const logStart = Math.log(profile.start)
  const logEnd = Math.log(profile.end)
  const meanPath = (fraction) => logStart + (logEnd - logStart) * fraction

  let noise = 0
  const candles = []
  let previousClose = profile.start
  const barsPerYear = profile.weekend ? 365 * 96 : 260 * 96

  times.forEach((time, index) => {
    const fraction = times.length > 1 ? index / (times.length - 1) : 1
    // Ornstein-Uhlenbeck noise keeps the walk near the target path.
    noise = noise * 0.9985 + gaussianFrom(rand) * (profile.vol / Math.sqrt(barsPerYear)) * 6
    const close = Math.exp(meanPath(fraction) + noise)
    const open = previousClose
    const spread = Math.abs(close - open) + close * (profile.vol / Math.sqrt(barsPerYear)) * 0.6
    const high = Math.max(open, close) + spread * rand()
    const low = Math.min(open, close) - spread * rand()

    candles.push({
      time,
      open: Number(open.toFixed(5)),
      high: Number(high.toFixed(5)),
      low: Number(low.toFixed(5)),
      close: Number(close.toFixed(5))
    })
    previousClose = close
  })

  return candles
}

/* ---------------------------------------------------------------- */

function writeCsv(symbol, candles) {
  const csv = [
    'time,open,high,low,close',
    ...candles.map((c) => `${c.time},${c.open},${c.high},${c.low},${c.close}`)
  ].join('\n')
  const outFile = join(OUT_DIR, `${symbol}.csv`)
  writeFileSync(outFile, `${csv}\n`)
  const first = new Date(candles[0].time * 1000).toISOString().slice(0, 10)
  const last = new Date(candles[candles.length - 1].time * 1000).toISOString().slice(0, 10)
  console.log(
    `✓ ${symbol}.csv  ${candles.length.toLocaleString()} candles  ${first} .. ${last}  ` +
      `(${(csv.length / 1024 / 1024).toFixed(1)} MB)`
  )
}

function main() {
  mkdirSync(RAW_DIR, { recursive: true })
  mkdirSync(OUT_DIR, { recursive: true })

  const targets = ONLY
    ? INSTRUMENTS.filter((entry) => entry.symbol.toUpperCase() === ONLY.toUpperCase())
    : INSTRUMENTS

  if (targets.length === 0) {
    console.error(`Unknown symbol: ${ONLY}`)
    process.exit(1)
  }

  for (const entry of targets) {
    let candles = []

    if (!NO_DOWNLOAD) {
      const ok = download(entry)
      const rawFiles = ok
        ? readdirSync(RAW_DIR)
            .filter((f) => f.startsWith(`${entry.instrument}-${TIMEFRAME}-`))
            .sort()
        : []
      const newest = rawFiles[rawFiles.length - 1]
      if (newest) {
        candles = parseRaw(join(RAW_DIR, newest))
        console.log(`  parsed ${candles.length.toLocaleString()} rows from ${newest}`)
      }
    }

    if (candles.length < MIN_EXPECTED_ROWS) {
      console.warn(`  ⚠ not enough data for ${entry.symbol} — generating synthetic series`)
      candles = generateSynthetic(entry.symbol, entry.profile, FROM, TO)
    }

    writeCsv(entry.symbol, candles)
  }

  console.log(`\nData written to ${OUT_DIR}`)
}

main()
