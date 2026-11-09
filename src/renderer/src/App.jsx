import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BUNDLED_SYMBOLS, cacheDataset, listCustomSymbols, loadSymbolDataset, parseCsvText, rememberCustomDataset } from './lib/marketData';
import { createChart, CandlestickSeries, LineSeries, HistogramSeries, AreaSeries, CrosshairMode } from 'lightweight-charts';

// Generate base 1-minute data so we can dynamically aggregate into any timeframe (1m, 5m, 15m, 1h, 4h, 1d, etc.)
const generateBaseData = () => {
  const data = [];
  let time = Math.floor(new Date('2026-01-05T00:00:00Z').getTime() / 1000);
  let price = 2050.0;
  for (let i = 0; i < 5000; i++) {
    const open = price;
    const change = (Math.random() - 0.495) * 1.2;
    const close = Number((open + change).toFixed(2));
    const high = Number((Math.max(open, close) + Math.random() * 0.8).toFixed(2));
    const low = Number((Math.min(open, close) - Math.random() * 0.8).toFixed(2));
    data.push({ time, open, high, low, close });
    price = close;
    time += 60; // +1 minute per candle
  }
  return data;
};

// --- TIMEFRAME AGGREGATION ENGINE ---
const TF_SECONDS = {
  '1m': 60,
  '3m': 180,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
  '1w': 604800,
  '1M': 2592000,
};

function bucketStart(time, tfKey) {
  if (tfKey === '1w') {
    // Align weekly candles to Monday 00:00 UTC. The Unix epoch was a Thursday,
    // so a plain floor() would start every week on Thursday.
    return Math.floor((time + 259200) / 604800) * 604800 - 259200;
  }
  if (tfKey === '1M') {
    // Calendar months, not fixed 30-day blocks (those drift across the year).
    const date = new Date(time * 1000);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
  }
  const sec = TF_SECONDS[tfKey] || 900;
  return Math.floor(time / sec) * sec;
}

function aggregateCandles(baseCandles, tfKey) {
  const grouped = {};

  baseCandles.forEach((c) => {
    const bucketTime = bucketStart(c.time, tfKey);
    if (!grouped[bucketTime]) {
      grouped[bucketTime] = { time: bucketTime, open: c.open, high: c.high, low: c.low, close: c.close };
    } else {
      grouped[bucketTime].high = Math.max(grouped[bucketTime].high, c.high);
      grouped[bucketTime].low = Math.min(grouped[bucketTime].low, c.low);
      grouped[bucketTime].close = c.close; // Latest close in bucket
    }
  });

  return Object.values(grouped).sort((a, b) => a.time - b.time);
}

/** Most common bar spacing, i.e. the dataset's real base timeframe. */
function baseGranularitySeconds(candles) {
  const counts = new Map();
  for (let i = 1; i < candles.length; i++) {
    const diff = candles[i].time - candles[i - 1].time;
    counts.set(diff, (counts.get(diff) || 0) + 1);
  }
  let best = 0;
  let bestCount = -1;
  counts.forEach((count, diff) => {
    if (count > bestCount) { best = diff; bestCount = count; }
  });
  return best > 0 ? best : 0;
}

function formatGranularity(seconds) {
  if (!(seconds > 0)) return 'bars';
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  return `${Math.round(seconds / 60)}m`;
}

/**
 * Decimals a symbol's prices need on the chart.
 * Forex majors quote around 1.16, so the chart's default of 2 decimals rounds
 * every tick label to the same number and the price axis collapses to a single
 * repeated value. Pick the precision from the symbol's own price magnitude.
 */
function priceDecimalsFor(price) {
  const abs = Math.abs(Number(price) || 0);
  if (abs >= 1000) return 2; // indices, crypto, gold
  if (abs >= 10) return 3; // JPY pairs, silver
  return 5; // EURUSD / GBPUSD style majors
}

/** Rounds a price (not money) to the symbol's precision. */
function roundPrice(value, decimals) {
  const n = Number(value);
  if (!Number.isFinite(n)) return n;
  return Number(n.toFixed(Math.max(0, Math.min(8, decimals))));
}

/**
 * Price distance represented by one UI "point" for a symbol. The order ticket
 * asks for SL/TP in points, so this must scale per instrument instead of being
 * treated as a raw price offset (3 "points" on EURUSD is 3 pips, not 3.0).
 */
function pointSizeFor(symbol, price) {
  const s = String(symbol || '').toUpperCase();
  if (s.includes('JPY')) return 0.01; // JPY pairs quote to 3 decimals
  if (s.includes('XAU') || s.includes('GOLD')) return 1; // $1 move
  if (s.includes('XAG') || s.includes('SILVER')) return 0.1;
  if (/(BTC|ETH|SOL|XRP|DOGE|ADA|LTC)/.test(s)) return 1;
  if (/(NAS|US30|US500|SPX|GER|UK100|JP225|DJI|DAX|FTSE)/.test(s)) return 1;
  if (/(USD|EUR|GBP|AUD|NZD|CAD|CHF)/.test(s)) return 0.0001; // 1 pip
  // Unknown symbol: fall back to one unit of the second-to-last quoted decimal.
  return 10 ** -(priceDecimalsFor(price) - 1);
}

const toDateKey = (unixSec) => (!unixSec ? '2026-01-05' : new Date(unixSec * 1000).toISOString().split('T')[0]);
const toTimeStr = (unixSec) => (!unixSec ? '00:00' : new Date(unixSec * 1000).toISOString().slice(11, 16) + ' UTC');

const TV_TOOL_GROUPS = [
  {
    id: 'cursors', icon: '✚', label: 'Cursors & Eraser',
    tools: [
      { id: 'cursor', icon: '✚', name: 'Crosshair', pts: 0 },
      { id: 'arrow_cursor', icon: '↖', name: 'Arrow Cursor', pts: 0 },
      { id: 'eraser', icon: '⌫', name: 'Eraser', pts: 0 },
    ],
  },
  {
    id: 'lines', icon: '╱', label: 'Trend Line Tools',
    tools: [
      { id: 'trend', icon: '╱', name: 'Trend Line', pts: 2 },
      { id: 'ray', icon: '↗', name: 'Ray', pts: 2 },
      { id: 'extline', icon: '↔', name: 'Extended Line', pts: 2 },
      { id: 'hline', icon: '─', name: 'Horizontal Line', pts: 1 },
      { id: 'hray', icon: '⇢', name: 'Horizontal Ray', pts: 1 },
      { id: 'vline', icon: '│', name: 'Vertical Time Line', pts: 1 },
      { id: 'crossline', icon: '┼', name: 'Cross Line', pts: 1 },
      { id: 'channel', icon: '═', name: 'Parallel Channel', pts: 3 },
      { id: 'arrowLine', icon: '➔', name: 'Arrow Vector', pts: 2 },
    ],
  },
  {
    id: 'fib', icon: '≡', label: 'Fibonacci & Gann Tools',
    tools: [
      { id: 'fib', icon: '≡', name: 'Fib Retracement', pts: 2 },
      { id: 'fib50', icon: '½', name: '50% Equilibrium Box', pts: 2 },
      { id: 'gann', icon: '📐', name: 'Gann Fan', pts: 2 },
    ],
  },
  {
    id: 'shapes', icon: '▭', label: 'Geometric Shapes & Brush',
    tools: [
      { id: 'rect', icon: '▭', name: 'Rectangle (Supply/Demand)', pts: 2 },
      { id: 'circle', icon: '◯', name: 'Circle / Ellipse', pts: 2 },
      { id: 'triangle', icon: '△', name: 'Triangle', pts: 3 },
      { id: 'brush', icon: '✎', name: 'Freehand Brush', pts: 'drag' },
    ],
  },
  {
    id: 'annotation', icon: 'T', label: 'Annotation Tools',
    tools: [
      { id: 'text', icon: 'T', name: 'Text Note', pts: 1 },
      { id: 'callout', icon: '💬', name: 'Callout Note Box', pts: 1 },
      { id: 'pricelabel', icon: '🏷', name: 'Price Label Tag', pts: 1 },
    ],
  },
  {
    id: 'patterns', icon: '⋈', label: 'Chart Patterns & Waves',
    tools: [
      { id: 'xabcd', icon: '⋈', name: 'XABCD Harmonic Pattern', pts: 5 },
      { id: 'elliott', icon: '⑤', name: 'Elliott Impulse Wave 1-5', pts: 6 },
    ],
  },
  {
    id: 'prediction', icon: '⚖', label: 'Prediction & Measurement',
    tools: [
      { id: 'longPos', icon: '📈', name: 'Long Position Risk/Reward', pts: 2 },
      { id: 'shortPos', icon: '📉', name: 'Short Position Risk/Reward', pts: 2 },
      { id: 'measure', icon: '📏', name: 'Price & Bar Range Ruler', pts: 2 },
    ],
  },
];

const ALL_TOOLS_MAP = {};
TV_TOOL_GROUPS.forEach((g) => g.tools.forEach((t) => { ALL_TOOLS_MAP[t.id] = t; }));

function calcSMA(candles, period, source = 'close') {
  const res = [];
  for (let i = 0; i < candles.length; i++) {
    if (i < period - 1) continue;
    let sum = 0;
    for (let j = 0; j < period; j++) sum += candles[i - j][source];
    res.push({ time: candles[i].time, value: sum / period });
  }
  return res;
}

function calcEMA(candles, period, source = 'close') {
  const res = [];
  if (candles.length === 0) return res;
  const k = 2 / (period + 1);
  let ema = candles[0][source];
  for (let i = 0; i < candles.length; i++) {
    ema = i === 0 ? candles[i][source] : candles[i][source] * k + ema * (1 - k);
    if (i >= period - 1) res.push({ time: candles[i].time, value: ema });
  }
  return res;
}

function calcBollingerBands(candles, period = 20, mult = 2) {
  const upper = [], lower = [];
  for (let i = 0; i < candles.length; i++) {
    if (i < period - 1) continue;
    let sum = 0;
    for (let j = 0; j < period; j++) sum += candles[i - j].close;
    const mean = sum / period;
    let sqSum = 0;
    for (let j = 0; j < period; j++) sqSum += Math.pow(candles[i - j].close - mean, 2);
    const std = Math.sqrt(sqSum / period);
    upper.push({ time: candles[i].time, value: mean + mult * std });
    lower.push({ time: candles[i].time, value: mean - mult * std });
  }
  return { upper, lower };
}

function evaluatePineScript(code, candles) {
  const plots = [];
  const hlines = [];
  const lines = code.split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('//@') || line.startsWith('indicator(')) continue;

    const taMatch = line.match(/plot\s*\(\s*ta\.(sma|ema)\s*\(\s*(open|high|low|close)\s*,\s*(\d+)\s*\)(.*)\)/i);
    if (taMatch) {
      const fn = taMatch[1].toLowerCase();
      const src = taMatch[2].toLowerCase();
      const len = Math.max(1, parseInt(taMatch[3], 10));
      const rest = taMatch[4] || '';
      const colorMatch = rest.match(/color\s*=\s*["']([^"']+)["']/i);
      const titleMatch = rest.match(/title\s*=\s*["']([^"']+)["']/i);
      const data = fn === 'ema' ? calcEMA(candles, len, src) : calcSMA(candles, len, src);
      plots.push({ data, color: colorMatch ? colorMatch[1] : '#00e676', title: titleMatch ? titleMatch[1] : `Pine ${fn.toUpperCase()}(${len})`, period: len });
      continue;
    }

    const hlineMatch = line.match(/hline\s*\(\s*([0-9.]+)(.*)\)/i);
    if (hlineMatch) {
      const price = parseFloat(hlineMatch[1]);
      const rest = hlineMatch[2] || '';
      const colorMatch = rest.match(/color\s*=\s*["']([^"']+)["']/i);
      const titleMatch = rest.match(/title\s*=\s*["']([^"']+)["']/i);
      if (!isNaN(price)) hlines.push({ price, color: colorMatch ? colorMatch[1] : '#ffeb3b', title: titleMatch ? titleMatch[1] : `HLine ${price}` });
      continue;
    }
  }
  return { plots, hlines };
}

/** Resolves a long/short position drawing into its entry, stop and target prices. */
function positionLevels(d, decimals = 2) {
  const isLong = d.type === 'longPos';
  const step = 10 ** -decimals;
  const entry = d.entry ?? d.points[0].price;
  const rawSL = d.sl ?? (d.points[1] ? d.points[1].price : entry);
  const riskDist = Math.max(step, Math.abs(entry - rawSL));
  const sl = d.sl ?? roundPrice(isLong ? entry - riskDist : entry + riskDist, decimals);
  const tp = d.tp ?? roundPrice(isLong ? entry + riskDist * 2 : entry - riskDist * 2, decimals);
  return { entry: roundPrice(entry, decimals), sl, tp };
}

function analyzeSessions(candles) {
  const bgData = [];
  const asiaH = [], asiaL = [], asiaM = [];
  const lonH = [], lonL = [], lonM = [];
  const nyH = [], nyL = [], nyM = [];

  let asia = { active: false, high: -Infinity, low: Infinity, sweptH: false, sweptL: false };
  let lon = { active: false, high: -Infinity, low: Infinity, sweptH: false, sweptL: false };
  let ny = { active: false, high: -Infinity, low: Infinity, sweptH: false, sweptL: false };

  let currentSession = 'Off-Hours';
  let lastSweep = 'None';

  candles.forEach((c) => {
    const hr = new Date(c.time * 1000).getUTCHours();
    const isAsia = hr >= 0 && hr < 6;
    const isLon = hr >= 7 && hr < 11;
    const isNY = hr >= 13 && hr < 17;

    if (isAsia) {
      if (!asia.active) asia = { active: true, high: c.high, low: c.low, sweptH: false, sweptL: false };
      else { asia.high = Math.max(asia.high, c.high); asia.low = Math.min(asia.low, c.low); }
      currentSession = 'Asian Session';
    } else {
      asia.active = false;
      if (asia.high !== -Infinity) {
        if (!asia.sweptH && c.high > asia.high && c.close < asia.high) { asia.sweptH = true; lastSweep = '🔥 Bearish Sweep of Asian High!'; }
        if (!asia.sweptL && c.low < asia.low && c.close > asia.low) { asia.sweptL = true; lastSweep = '🔥 Bullish Sweep of Asian Low!'; }
      }
    }

    if (isLon) {
      if (!lon.active) lon = { active: true, high: c.high, low: c.low, sweptH: false, sweptL: false };
      else { lon.high = Math.max(lon.high, c.high); lon.low = Math.min(lon.low, c.low); }
      currentSession = 'London Session';
    } else {
      lon.active = false;
      if (lon.high !== -Infinity) {
        if (!lon.sweptH && c.high > lon.high && c.close < lon.high) { lon.sweptH = true; lastSweep = '⚡ Bearish Sweep of London High!'; }
        if (!lon.sweptL && c.low < lon.low && c.close > lon.low) { lon.sweptL = true; lastSweep = '⚡ Bullish Sweep of London Low!'; }
      }
    }

    if (isNY) {
      if (!ny.active) ny = { active: true, high: c.high, low: c.low, sweptH: false, sweptL: false };
      else { ny.high = Math.max(ny.high, c.high); ny.low = Math.min(ny.low, c.low); }
      currentSession = 'NY Open';
    } else {
      ny.active = false;
      if (ny.high !== -Infinity) {
        if (!ny.sweptH && c.high > ny.high && c.close < ny.high) { ny.sweptH = true; lastSweep = '🚨 Bearish Sweep of NY High!'; }
        if (!ny.sweptL && c.low < ny.low && c.close > ny.low) { ny.sweptL = true; lastSweep = '🚨 Bullish Sweep of NY Low!'; }
      }
    }

    if (!isAsia && !isLon && !isNY) currentSession = 'Between Sessions';

    let bgColor = 'rgba(0, 0, 0, 0)';
    if (isAsia) bgColor = 'rgba(41, 98, 255, 0.12)';
    if (isLon) bgColor = 'rgba(156, 39, 176, 0.12)';
    if (isNY) bgColor = 'rgba(255, 152, 0, 0.12)';
    bgData.push({ time: c.time, value: 1, color: bgColor });

    if (asia.high !== -Infinity) { asiaH.push({ time: c.time, value: asia.high }); asiaL.push({ time: c.time, value: asia.low }); asiaM.push({ time: c.time, value: (asia.high + asia.low) / 2 }); }
    if (lon.high !== -Infinity) { lonH.push({ time: c.time, value: lon.high }); lonL.push({ time: c.time, value: lon.low }); lonM.push({ time: c.time, value: (lon.high + lon.low) / 2 }); }
    if (ny.high !== -Infinity) { nyH.push({ time: c.time, value: ny.high }); nyL.push({ time: c.time, value: ny.low }); nyM.push({ time: c.time, value: (ny.high + ny.low) / 2 }); }
  });

  return { bgData, asiaH, asiaL, asiaM, lonH, lonL, lonM, nyH, nyL, nyM, currentSession, lastSweep };
}

const DEFAULT_PINE_CODE = `//@version=5
indicator("My Custom Strategy", overlay=true)
plot(ta.ema(close, 34), color="#00e676", title="EMA 34")`;

function App() {
  const LEFT_TOOLBAR_WIDTH = 52;
  const SIDEBAR_WIDTH = 300;
  const SESSION_WINDOW = 1500;

  const chartContainerRef = useRef(null);
  const equityContainerRef = useRef(null);
  const chartRef = useRef(null);
  const seriesRefs = useRef({});
  const priceLinesRef = useRef({ entry: null, sl: null, tp: null });
  const pineSeriesListRef = useRef([]);
  const pineHlinesListRef = useRef([]);
  const openTradeRef = useRef(null);
  const draggingLineRef = useRef(null);
  const lastCandleRenderRef = useRef({ key: '', length: -1 });
  // Tracks the last indicator series sync so replay steps can append one point
  // instead of rebuilding multi-million-point indicator arrays every 300 ms.
  const lastIndicatorRenderRef = useRef({ key: '', length: -1 });
  // Which Pine script currently owns the extra chart series / price lines.
  const pineAppliedKeyRef = useRef('');
  // Set when a new dataset is applied so the series effect fits it once the data
  // is actually in the chart; fitting before setData is a no-op.
  const fitRequestedRef = useRef(false);
  // Exact replay position, so timeframe switches can remap the bar index without
  // losing where the replay actually is (bucket starts alone drift by a bucket).
  const replayAnchorRef = useRef(null);
  // Guards against out-of-order async loads: switching symbols quickly must not
  // let a slower earlier request overwrite the symbol the user picked last.
  const datasetRequestRef = useRef(0);

  const [activeTab, setActiveTab] = useState('chart');
  const [baseData, setBaseData] = useState([]);
  const [symbol, setSymbol] = useState(() => localStorage.getItem('jb_symbol') || 'XAUUSD');
  const [customSymbols, setCustomSymbols] = useState(() => listCustomSymbols());
  const [dataStatus, setDataStatus] = useState('Loading market data…');
  const [timeframe, setTimeframe] = useState('1m'); // Default 1m (native resolution of bundled data)
  const [currentIndex, setCurrentIndex] = useState(100);
  const [isPlaying, setIsPlaying] = useState(false);
  const [status, setStatus] = useState({ session: 'Asian Session', sweep: 'None' });

  // Derive the native bar spacing of the currently-loaded dataset so we can
  // disable timeframe buttons that require finer data than we have.
  const baseSecs = useMemo(() => baseGranularitySeconds(baseData), [baseData]);

  // Prices are shown at the dataset's own precision (e.g. 5 dp for EURUSD).
  const priceDecimals = useMemo(() => {
    if (baseData.length === 0) return 2;
    return priceDecimalsFor(baseData[Math.floor(baseData.length / 2)].close);
  }, [baseData]);
  const priceDecimalsRef = useRef(priceDecimals);
  useEffect(() => { priceDecimalsRef.current = priceDecimals; }, [priceDecimals]);

  // Aggregate candles based on selected timeframe. When the requested timeframe
  // matches the dataset's native spacing the base array is already correct, so
  // skip a full 2.6M-row aggregation pass and reuse it.
  const allData = useMemo(() => {
    const tfSec = TF_SECONDS[timeframe] || 900;
    if (baseSecs > 0 && tfSec === baseSecs) return baseData;
    return aggregateCandles(baseData, timeframe);
  }, [baseData, timeframe, baseSecs]);

  const [indicators, setIndicators] = useState({ sessions: true, ema20: false, sma50: false, bb20: false });

  const [pineOpen, setPineOpen] = useState(false);
  const [pineCode, setPineCode] = useState(() => localStorage.getItem('casa_pine_code') || DEFAULT_PINE_CODE);
  const [appliedPineCode, setAppliedPineCode] = useState('');
  const [pineStatus, setPineStatus] = useState('Ready');

  // Indicator values are causal, so computing them once over the full dataset and
  // slicing to the replay position gives the same result as recomputing over the
  // visible prefix — without an O(n) pass on every replay step.
  const indicatorSeriesData = useMemo(() => ({
    ema20: indicators.ema20 ? calcEMA(allData, 20) : [],
    sma50: indicators.sma50 ? calcSMA(allData, 50) : [],
    bb20: indicators.bb20 ? calcBollingerBands(allData, 20, 2) : { upper: [], lower: [] },
  }), [allData, indicators.ema20, indicators.sma50, indicators.bb20]);

  // Same idea for Pine plots: evaluate the script over the full dataset once per
  // data/script change, then only append the newest point while replaying.
  const pineResult = useMemo(() => {
    if (!appliedPineCode) return { plots: [], hlines: [] };
    try {
      return evaluatePineScript(appliedPineCode, allData);
    } catch (err) {
      return { plots: [], hlines: [], error: err.message };
    }
  }, [appliedPineCode, allData]);

  const [activeTool, setActiveTool] = useState('cursor');
  const [openMenuGroup, setOpenMenuGroup] = useState(null);
  const [groupLastTool, setGroupLastTool] = useState({
    cursors: 'cursor', lines: 'trend', fib: 'fib', shapes: 'rect',
    annotation: 'text', patterns: 'xabcd', prediction: 'longPos',
  });
  const [drawColor, setDrawColor] = useState('#2962ff');
  const [magnetMode, setMagnetMode] = useState(false);
  const [stayInDrawingMode, setStayInDrawingMode] = useState(false);
  const [lockDrawings, setLockDrawings] = useState(false);
  const [hideDrawings, setHideDrawings] = useState(false);

  const [drawings, setDrawings] = useState(() => {
    // Stored per symbol so switching markets never drags setups onto another price scale.
    const saved = localStorage.getItem(`casa_drawings_v2_${symbol}`) || localStorage.getItem('casa_drawings_v2');
    try {
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });
  const [draftDrawing, setDraftDrawing] = useState(null);
  const [selectedDrawingId, setSelectedDrawingId] = useState(null);
  const [drawingLayer, setDrawingLayer] = useState([]);
  const [viewportTick, setViewportTick] = useState(0);

  const activeToolRef = useRef(activeTool);
  const draftDrawingRef = useRef(draftDrawing);
  const drawColorRef = useRef(drawColor);
  const magnetRef = useRef(magnetMode);
  const stayInModeRef = useRef(stayInDrawingMode);
  const lockDrawingsRef = useRef(lockDrawings);
  const isBrushingRef = useRef(false);

  useEffect(() => { activeToolRef.current = activeTool; }, [activeTool]);
  useEffect(() => { draftDrawingRef.current = draftDrawing; }, [draftDrawing]);
  useEffect(() => { drawColorRef.current = drawColor; }, [drawColor]);
  useEffect(() => { magnetRef.current = magnetMode; }, [magnetMode]);
  useEffect(() => { stayInModeRef.current = stayInDrawingMode; }, [stayInDrawingMode]);
  useEffect(() => { lockDrawingsRef.current = lockDrawings; }, [lockDrawings]);

  useEffect(() => { localStorage.setItem(`casa_drawings_v2_${symbol}`, JSON.stringify(drawings)); }, [drawings, symbol]);

  const [calYear, setCalYear] = useState(2026);
  const [calMonth, setCalMonth] = useState(0);
  const [selectedDate, setSelectedDate] = useState('2026-01-05');

  const [balance, setBalance] = useState(() => {
    const saved = localStorage.getItem('casa_balance');
    return saved ? parseFloat(saved) : 10000;
  });
  const [closedTrades, setClosedTrades] = useState(() => {
    const saved = localStorage.getItem('casa_trades');
    return saved ? JSON.parse(saved) : [];
  });

  const [riskDollars, setRiskDollars] = useState(100);
  const [slPoints, setSlPoints] = useState(3.0);
  const [tpPoints, setTpPoints] = useState(6.0);
  const [openTrade, setOpenTrade] = useState(null);

  useEffect(() => { openTradeRef.current = openTrade; }, [openTrade]);
  useEffect(() => {
    localStorage.setItem('casa_balance', balance.toString());
    localStorage.setItem('casa_trades', JSON.stringify(closedTrades));
  }, [balance, closedTrades]);

  // Always reads from the ref so it can safely be called from chart useEffects
  // that only run once (and would otherwise capture a stale openTrade closure).
  const finalizeTrade = useCallback((exitPrice, reason) => {
    const trade = openTradeRef.current;
    if (!trade) return;
    const rawDiff = trade.type === 'LONG' ? exitPrice - trade.entry : trade.entry - exitPrice;
    const pnl = Number((rawDiff * trade.size).toFixed(2));
    const actualRisk = Math.abs(trade.entry - trade.sl) * trade.size;
    const rr = actualRisk > 0 ? Number((pnl / actualRisk).toFixed(2)) : 0;
    const tradeDateKey = toDateKey(trade.entryTime);

    setBalance((prev) => Number((prev + pnl).toFixed(2)));
    setClosedTrades((prev) => [{
      id: Date.now(), type: trade.type, entry: trade.entry, exit: roundPrice(exitPrice, priceDecimalsRef.current),
      pnl, rr, reason, session: trade.session || 'Between Sessions', entryTime: trade.entryTime, dateKey: tradeDateKey, notes: '',
    }, ...prev]);
    setSelectedDate(tradeDateKey);
    setOpenTrade(null);
  }, []);

  const currentCandle = allData[currentIndex - 1] || { time: 1767571200, close: 0, high: 0, low: 0 };
  const PINE_HEIGHT = pineOpen ? 220 : 0;

  // 1. Initialize TradingView Chart
  useEffect(() => {
    const container = chartContainerRef.current;
    const chart = createChart(container, {
      layout: { background: { color: '#131722' }, textColor: '#d1d4dc' },
      grid: { vertLines: { color: '#1e222d' }, horzLines: { color: '#1e222d' } },
      // Free-moving crosshair: the library default is magnet mode, which snaps the
      // horizontal line to the hovered bar's O/H/L/C. Flat bars would then pin the
      // cursor to their single open price, so it could not reach any other price.
      crosshair: { mode: CrosshairMode.Normal },
      timeScale: { timeVisible: true, secondsVisible: false },
      width: window.innerWidth - SIDEBAR_WIDTH - LEFT_TOOLBAR_WIDTH,
      height: window.innerHeight - 56,
    });

    const bgSeries = chart.addSeries(HistogramSeries, { priceScaleId: 'bg', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
    chart.priceScale('bg').applyOptions({ scaleMargins: { top: 0, bottom: 0 }, visible: false });

    const addLine = (color, style = 0, title = '', width = 1) =>
      chart.addSeries(LineSeries, { color, lineWidth: width, lineStyle: style, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, title });

    const asiaH = addLine('#2962ff', 0, 'Asia H'); const asiaL = addLine('#2962ff', 0, 'Asia L'); const asiaM = addLine('rgba(41, 98, 255, 0.7)', 2, 'Asia 50%');
    const lonH = addLine('#ab47bc', 0, 'Lon H');   const lonL = addLine('#ab47bc', 0, 'Lon L');   const lonM = addLine('rgba(171, 71, 188, 0.7)', 2, 'Lon 50%');
    const nyH = addLine('#ff9800', 0, 'NY H');     const nyL = addLine('#ff9800', 0, 'NY L');     const nyM = addLine('rgba(255, 152, 0, 0.7)', 2, 'NY 50%');

    const ema20Series = addLine('#ffeb3b', 0, 'EMA 20', 2);
    const sma50Series = addLine('#00bcd4', 0, 'SMA 50', 2);
    const bbUpperSeries = addLine('rgba(33, 150, 243, 0.6)', 2, 'BB Upper', 1);
    const bbLowerSeries = addLine('rgba(33, 150, 243, 0.6)', 2, 'BB Lower', 1);

    const candles = chart.addSeries(CandlestickSeries, { upColor: '#26a69a', downColor: '#ef5350', borderVisible: false, wickUpColor: '#26a69a', wickDownColor: '#ef5350' });

    chartRef.current = chart;
    seriesRefs.current = {
      bgSeries, candles, asiaH, asiaL, asiaM, lonH, lonL, lonM, nyH, nyL, nyM,
      ema20Series, sma50Series, bbUpperSeries, bbLowerSeries,
    };

    chart.timeScale().subscribeVisibleLogicalRangeChange(() => setViewportTick((t) => t + 1));

    const getChartPoint = (e) => {
      const rect = container.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      let price = candles.coordinateToPrice(y);
      if (price === null) return null;

      const data = candles.data();
      let time = chart.timeScale().coordinateToTime(x);
      let matchedCandle = null;

      if (!time && data.length > 0) {
        const logical = chart.timeScale().coordinateToLogical(x);
        if (logical !== null) {
          const idx = Math.max(0, Math.min(data.length - 1, Math.round(logical)));
          matchedCandle = data[idx];
          time = matchedCandle.time;
        }
      } else if (time && data.length > 0) {
        matchedCandle = data.find((c) => c.time === time);
      }

      if (magnetRef.current && matchedCandle) {
        const ohlc = [matchedCandle.open, matchedCandle.high, matchedCandle.low, matchedCandle.close];
        let closest = ohlc[0];
        let minDiff = Math.abs(price - closest);
        ohlc.forEach((val) => {
          const d = Math.abs(price - val);
          if (d < minDiff) { minDiff = d; closest = val; }
        });
        price = closest;
      }

      if (!time) return null;
      return { time, price: roundPrice(price, priceDecimalsRef.current) };
    };

    const HIT_THRESHOLD_PX = 10;

    const handleMouseDown = (e) => {
      setOpenMenuGroup(null);
      const toolId = activeToolRef.current;
      const toolSpec = ALL_TOOLS_MAP[toolId];

      if (toolSpec && toolSpec.pts !== 0) {
        const pt = getChartPoint(e);
        if (!pt) return;

        if (toolSpec.pts === 'drag') {
          isBrushingRef.current = true;
          chart.applyOptions({ handleScroll: false, handleScale: false });
          setDraftDrawing({ id: Date.now(), type: 'brush', points: [pt], color: drawColorRef.current });
          return;
        }

        if (toolSpec.pts === 1) {
          let textVal = '';
          if (toolId === 'text' || toolId === 'callout') {
            textVal = window.prompt('Enter annotation text:', 'Liquidity Level') || 'Note';
          }
          setDrawings((prev) => [...prev, { id: Date.now(), type: toolId, points: [pt], color: drawColorRef.current, text: textVal }]);
          if (!stayInModeRef.current) setActiveTool('cursor');
          return;
        }

        const currentDraft = draftDrawingRef.current;
        if (!currentDraft) {
          setDraftDrawing({ id: Date.now(), type: toolId, points: [pt, pt], color: drawColorRef.current });
        } else {
          const updatedPoints = [...currentDraft.points.slice(0, -1), pt];
          if (updatedPoints.length >= toolSpec.pts) {
            let finalDrawing = { ...currentDraft, points: updatedPoints };
            if (toolId === 'longPos' || toolId === 'shortPos') {
              const entry = updatedPoints[0].price;
              const rawSL = updatedPoints[1].price;
              const decimals = priceDecimalsRef.current;
              const riskDist = Math.max(10 ** -decimals, Math.abs(entry - rawSL));
              const sl = roundPrice(toolId === 'longPos' ? entry - riskDist : entry + riskDist, decimals);
              const tp = roundPrice(toolId === 'longPos' ? entry + riskDist * 2 : entry - riskDist * 2, decimals);
              finalDrawing = { ...finalDrawing, entry, sl, tp };
            }
            setDrawings((prev) => [...prev, finalDrawing]);
            setDraftDrawing(null);
            if (!stayInModeRef.current) setActiveTool('cursor');
          } else {
            setDraftDrawing({ ...currentDraft, points: [...updatedPoints, pt] });
          }
        }
        return;
      }

      const trade = openTradeRef.current;
      if (!trade) return;
      const mouseY = e.clientY - container.getBoundingClientRect().top;
      const slY = candles.priceToCoordinate(trade.sl);
      const tpY = candles.priceToCoordinate(trade.tp);
      const distSL = slY !== null ? Math.abs(mouseY - slY) : Infinity;
      const distTP = tpY !== null ? Math.abs(mouseY - tpY) : Infinity;

      if (distSL <= HIT_THRESHOLD_PX || distTP <= HIT_THRESHOLD_PX) {
        draggingLineRef.current = distSL <= distTP ? 'sl' : 'tp';
        chart.applyOptions({ handleScroll: false, handleScale: false });
        container.style.cursor = 'ns-resize';
        e.preventDefault();
      }
    };

    const handleMouseMove = (e) => {
      if (isBrushingRef.current && draftDrawingRef.current) {
        const pt = getChartPoint(e);
        if (pt) setDraftDrawing((prev) => (prev ? { ...prev, points: [...prev.points, pt] } : null));
        return;
      }
      if (draftDrawingRef.current) {
        const pt = getChartPoint(e);
        if (pt) setDraftDrawing((prev) => (prev ? { ...prev, points: [...prev.points.slice(0, -1), pt] } : null));
        return;
      }
      if (e.buttons === 1 && !draggingLineRef.current) setViewportTick((t) => t + 1);

      const trade = openTradeRef.current;
      const curTool = activeToolRef.current;
      if (!trade) {
        container.style.cursor = curTool === 'arrow_cursor' ? 'default' : curTool === 'eraser' ? 'not-allowed' : 'crosshair';
        return;
      }

      const mouseY = e.clientY - container.getBoundingClientRect().top;
      if (draggingLineRef.current) {
        const rawPrice = candles.coordinateToPrice(mouseY);
        if (rawPrice === null) return;
        const newPrice = roundPrice(rawPrice, priceDecimalsRef.current);
        const step = 10 ** -priceDecimalsRef.current;
        setOpenTrade((prev) => {
          if (!prev) return null;
          if (draggingLineRef.current === 'sl') {
            if (prev.type === 'LONG' && newPrice >= prev.entry - step) return prev;
            if (prev.type === 'SHORT' && newPrice <= prev.entry + step) return prev;
            return { ...prev, sl: newPrice };
          } else {
            if (prev.type === 'LONG' && newPrice <= prev.entry + step) return prev;
            if (prev.type === 'SHORT' && newPrice >= prev.entry - step) return prev;
            return { ...prev, tp: newPrice };
          }
        });
        return;
      }

      const slY = candles.priceToCoordinate(trade.sl);
      const tpY = candles.priceToCoordinate(trade.tp);
      const nearLine = (slY !== null && Math.abs(mouseY - slY) <= HIT_THRESHOLD_PX) || (tpY !== null && Math.abs(mouseY - tpY) <= HIT_THRESHOLD_PX);
      container.style.cursor = nearLine ? 'ns-resize' : 'crosshair';
    };

    const stopDragging = () => {
      if (isBrushingRef.current && draftDrawingRef.current) {
        isBrushingRef.current = false;
        setDrawings((prev) => [...prev, draftDrawingRef.current]);
        setDraftDrawing(null);
        chart.applyOptions({ handleScroll: true, handleScale: true });
        if (!stayInModeRef.current) setActiveTool('cursor');
        return;
      }
      if (draggingLineRef.current) {
        draggingLineRef.current = null;
        chart.applyOptions({ handleScroll: true, handleScale: true });
        container.style.cursor = 'crosshair';
      }
    };

    const handleWheel = () => setViewportTick((t) => t + 1);

    container.addEventListener('mousedown', handleMouseDown);
    container.addEventListener('wheel', handleWheel);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', stopDragging);

    const handleResize = () => {
      chart.applyOptions({
        width: window.innerWidth - SIDEBAR_WIDTH - LEFT_TOOLBAR_WIDTH,
        height: window.innerHeight - 56 - (pineOpen ? 220 : 0),
      });
      setViewportTick((t) => t + 1);
    };
    window.addEventListener('resize', handleResize);

    return () => {
      container.removeEventListener('mousedown', handleMouseDown);
      container.removeEventListener('wheel', handleWheel);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', stopDragging);
      window.removeEventListener('resize', handleResize);
      chart.remove();
    };
  }, []);

  // Applies the dataset's precision to every series sharing the right-hand price
  // scale, so the axis, crosshair and last-price labels all keep the decimals.
  useEffect(() => {
    const s = seriesRefs.current;
    if (!s.candles) return;
    const priceFormat = {
      type: 'price',
      precision: priceDecimals,
      minMove: Number((10 ** -priceDecimals).toFixed(priceDecimals)),
    };
    [
      s.candles, s.ema20Series, s.sma50Series, s.bbUpperSeries, s.bbLowerSeries,
      s.asiaH, s.asiaL, s.asiaM, s.lonH, s.lonL, s.lonM, s.nyH, s.nyL, s.nyM,
    ].forEach((series) => series?.applyOptions({ priceFormat }));
  }, [priceDecimals]);

  useEffect(() => {
    if (chartRef.current) {
      chartRef.current.applyOptions({
        width: window.innerWidth - SIDEBAR_WIDTH - LEFT_TOOLBAR_WIDTH,
        height: window.innerHeight - 56 - PINE_HEIGHT,
      });
      setViewportTick((t) => t + 1);
    }
  }, [pineOpen]);

  // 2. Update Chart Candles & Indicators on Timeframe Switch or Bar Step
  useEffect(() => {
    const s = seriesRefs.current;
    if (!s.candles || allData.length === 0) return;

    const visibleCount = Math.min(Math.max(0, currentIndex), allData.length);
    const lastBar = visibleCount > 0 ? allData[visibleCount - 1] : null;

    // Stepping one bar forward appends to the series instead of re-sending every
    // candle, which matters once a multi-year dataset is loaded.
    const renderKey = `${symbol}|${timeframe}|${allData.length}|${allData[0]?.time}|${allData[allData.length - 1]?.time}`;
    const previousRender = lastCandleRenderRef.current;
    const canAppend = !!lastBar && previousRender.key === renderKey && visibleCount === previousRender.length + 1;
    if (canAppend) {
      s.candles.update(lastBar);
    } else {
      s.candles.setData(visibleCount === allData.length ? allData : allData.slice(0, visibleCount));
      // A newly applied dataset is fitted here, after its bars exist.
      if (fitRequestedRef.current) {
        fitRequestedRef.current = false;
        chartRef.current?.timeScale().fitContent();
      }
    }
    lastCandleRenderRef.current = { key: renderKey, length: visibleCount };

    // Session/sweep maths only needs the recent window to stay under a few ms.
    let sessionWindow;
    if (visibleCount > SESSION_WINDOW) sessionWindow = allData.slice(visibleCount - SESSION_WINDOW, visibleCount);
    else sessionWindow = visibleCount === allData.length ? allData : allData.slice(0, visibleCount);

    const res = analyzeSessions(sessionWindow);
    if (indicators.sessions) {
      s.bgSeries.setData(res.bgData);
      s.asiaH.setData(res.asiaH); s.asiaL.setData(res.asiaL); s.asiaM.setData(res.asiaM);
      s.lonH.setData(res.lonH);   s.lonL.setData(res.lonL);   s.lonM.setData(res.lonM);
      s.nyH.setData(res.nyH);     s.nyL.setData(res.nyL);     s.nyM.setData(res.nyM);
    } else {
      s.bgSeries.setData([]);
      s.asiaH.setData([]); s.asiaL.setData([]); s.asiaM.setData([]);
      s.lonH.setData([]);  s.lonL.setData([]);  s.lonM.setData([]);
      s.nyH.setData([]);   s.nyL.setData([]);   s.nyM.setData([]);
    }
    setStatus({ session: res.currentSession, sweep: res.lastSweep });

    // Indicator arrays are computed once over allData (indicatorSeriesData).
    // While replaying we only append the newest point; a full slice is sent
    // only when the dataset, timeframe or indicator toggles change.
    const indicatorKey = `${renderKey}|${indicators.ema20 ? 1 : 0}${indicators.sma50 ? 1 : 0}${indicators.bb20 ? 1 : 0}|${appliedPineCode}`;
    const previousIndicators = lastIndicatorRenderRef.current;
    const canAppendIndicators = previousIndicators.key === indicatorKey && visibleCount === previousIndicators.length + 1;
    lastIndicatorRenderRef.current = { key: indicatorKey, length: visibleCount };

    const syncIndicator = (series, fullData, period, enabled) => {
      if (!series) return;
      if (!enabled) {
        if (!canAppendIndicators) series.setData([]);
        return;
      }
      const count = Math.max(0, visibleCount - period + 1);
      if (canAppendIndicators && count > 0) series.update(fullData[count - 1]);
      else series.setData(count > 0 ? fullData.slice(0, count) : []);
    };

    syncIndicator(s.ema20Series, indicatorSeriesData.ema20, 20, indicators.ema20);
    syncIndicator(s.sma50Series, indicatorSeriesData.sma50, 50, indicators.sma50);
    syncIndicator(s.bbUpperSeries, indicatorSeriesData.bb20.upper, 20, indicators.bb20);
    syncIndicator(s.bbLowerSeries, indicatorSeriesData.bb20.lower, 20, indicators.bb20);

    const removePineSeries = () => {
      if (pineSeriesListRef.current.length && chartRef.current) {
        pineSeriesListRef.current.forEach((ser) => chartRef.current.removeSeries(ser));
      }
      pineSeriesListRef.current = [];
      if (pineHlinesListRef.current.length && s.candles) {
        pineHlinesListRef.current.forEach((hl) => s.candles.removePriceLine(hl));
      }
      pineHlinesListRef.current = [];
    };

    if (!appliedPineCode) {
      if (pineAppliedKeyRef.current) {
        removePineSeries();
        pineAppliedKeyRef.current = '';
      }
    } else if (pineResult.error) {
      // Report once the chart sync is finished, so the failure does not cascade
      // a render in the middle of the series updates above.
      const errorKey = `error:${pineResult.error}`;
      if (pineAppliedKeyRef.current !== errorKey) {
        removePineSeries();
        pineAppliedKeyRef.current = errorKey;
        queueMicrotask(() => setPineStatus(`❌ Error: ${pineResult.error}`));
      }
    } else if (chartRef.current) {
      if (pineAppliedKeyRef.current !== appliedPineCode) {
        removePineSeries();
        pineResult.plots.forEach((p) => {
          const ser = chartRef.current.addSeries(LineSeries, { color: p.color, lineWidth: 2, lastValueVisible: true, priceLineVisible: false, title: p.title });
          pineSeriesListRef.current.push(ser);
        });
        pineResult.hlines.forEach((h) => {
          const pl = s.candles.createPriceLine({ price: h.price, color: h.color, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: h.title });
          pineHlinesListRef.current.push(pl);
        });
        pineAppliedKeyRef.current = appliedPineCode;
      }

      pineResult.plots.forEach((p, idx) => {
        const ser = pineSeriesListRef.current[idx];
        if (!ser) return;
        const period = p.period || 1;
        const count = Math.max(0, visibleCount - period + 1);
        if (canAppendIndicators && count > 0) ser.update(p.data[count - 1]);
        else ser.setData(count > 0 ? p.data.slice(0, count) : []);
      });
    }

    // Use the ref here — openTrade state is stale inside this effect since it
    // only re-runs when allData/currentIndex/indicators change, not on every trade.
    const currentTrade = openTradeRef.current;
    if (currentTrade && lastBar) {
      if (lastBar.time > currentTrade.entryTime) {
        if (currentTrade.type === 'LONG') {
          if (lastBar.low <= currentTrade.sl) finalizeTrade(currentTrade.sl, 'SL Hit');
          else if (lastBar.high >= currentTrade.tp) finalizeTrade(currentTrade.tp, 'TP Hit');
        } else if (currentTrade.type === 'SHORT') {
          if (lastBar.high >= currentTrade.sl) finalizeTrade(currentTrade.sl, 'SL Hit');
          else if (lastBar.low <= currentTrade.tp) finalizeTrade(currentTrade.tp, 'TP Hit');
        }
      }
    }
    setViewportTick((t) => t + 1);
  }, [allData, currentIndex, timeframe, indicators, appliedPineCode, indicatorSeriesData, pineResult, symbol, finalizeTrade]);

  // 3. Draw SL/TP Lines
  useEffect(() => {
    const candles = seriesRefs.current.candles;
    if (!candles) return;
    if (!openTrade) {
      if (priceLinesRef.current.entry) candles.removePriceLine(priceLinesRef.current.entry);
      if (priceLinesRef.current.sl) candles.removePriceLine(priceLinesRef.current.sl);
      if (priceLinesRef.current.tp) candles.removePriceLine(priceLinesRef.current.tp);
      priceLinesRef.current = { entry: null, sl: null, tp: null };
      return;
    }

    const slDist = Math.abs(openTrade.entry - openTrade.sl);
    const tpDist = Math.abs(openTrade.tp - openTrade.entry);
    const liveRisk = (slDist * openTrade.size).toFixed(2);
    const liveReward = (tpDist * openTrade.size).toFixed(2);
    const liveRR = slDist > 0 ? (tpDist / slDist).toFixed(2) : '0.00';

    const entryOpt = { price: openTrade.entry, color: '#2962ff', lineWidth: 2, lineStyle: 0, axisLabelVisible: true, title: `${openTrade.type} ENTRY` };
    const slOpt = { price: openTrade.sl, color: '#ef5350', lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title: `↕ DRAG SL (-$${liveRisk})` };
    const tpOpt = { price: openTrade.tp, color: '#26a69a', lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title: `↕ DRAG TP (+$${liveReward} | ${liveRR}R)` };

    if (!priceLinesRef.current.entry) {
      priceLinesRef.current.entry = candles.createPriceLine(entryOpt);
      priceLinesRef.current.sl = candles.createPriceLine(slOpt);
      priceLinesRef.current.tp = candles.createPriceLine(tpOpt);
    } else {
      priceLinesRef.current.entry.applyOptions(entryOpt);
      priceLinesRef.current.sl.applyOptions(slOpt);
      priceLinesRef.current.tp.applyOptions(tpOpt);
    }
  }, [openTrade]);

  // 4. Analytics Equity Curve
  useEffect(() => {
    if (activeTab !== 'analytics' || !equityContainerRef.current) return;
    const eqChart = createChart(equityContainerRef.current, {
      layout: { background: { color: '#1e222d' }, textColor: '#d1d4dc' },
      grid: { vertLines: { color: '#2b2b43' }, horzLines: { color: '#2b2b43' } },
      width: equityContainerRef.current.clientWidth,
      height: 280,
      timeScale: { visible: false },
    });
    const areaSeries = eqChart.addSeries(AreaSeries, { lineColor: '#2962ff', topColor: 'rgba(41, 98, 255, 0.4)', bottomColor: 'rgba(41, 98, 255, 0.0)', lineWidth: 2 });
    const chronological = [...closedTrades].reverse();
    let running = 10000;
    const curveData = [{ time: 1, value: 10000 }];
    chronological.forEach((t, idx) => { running = Number((running + t.pnl).toFixed(2)); curveData.push({ time: idx + 2, value: running }); });
    areaSeries.setData(curveData);
    eqChart.timeScale().fitContent();
    return () => eqChart.remove();
  }, [activeTab, closedTrades]);

  const runPineScript = () => {
    localStorage.setItem('casa_pine_code', pineCode);
    try {
      // Validate over the whole dataset so the replay can append points later
      // without re-evaluating the script from scratch.
      const { plots, hlines } = evaluatePineScript(pineCode, allData);
      setAppliedPineCode(pineCode);
      setPineStatus(`✅ Plotted ${plots.length} series & ${hlines.length} horizontal levels`);
    } catch (err) {
      setPineStatus(`❌ Error: ${err.message}`);
    }
  };

  const clearPineScript = () => {
    setAppliedPineCode('');
    if (chartRef.current && seriesRefs.current.candles) {
      pineSeriesListRef.current.forEach((ser) => chartRef.current.removeSeries(ser));
      pineSeriesListRef.current = [];
      pineHlinesListRef.current.forEach((hl) => seriesRefs.current.candles.removePriceLine(hl));
      pineHlinesListRef.current = [];
    }
    pineAppliedKeyRef.current = '';
    setPineStatus('Cleared script plots');
  };

  const projectPt = (pt) => {
    const chart = chartRef.current;
    const candles = seriesRefs.current.candles;
    if (!chart || !candles || !pt) return null;
    const y = candles.priceToCoordinate(pt.price);
    let x = chart.timeScale().timeToCoordinate(pt.time);
    if (x === null) {
      const visible = allData.slice(0, currentIndex);
      const idx = visible.findIndex((c) => c.time >= pt.time);
      if (idx !== -1) x = chart.timeScale().logicalToCoordinate(idx);
    }
    if (y === null) return null;
    return { x: x ?? 0, y };
  };

  // Pixel coordinates only exist once the chart has drawn, so the SVG overlay is
  // projected after each viewport change instead of during render — reading the
  // chart refs while rendering would hand React stale coordinates.
  useEffect(() => {
    const candles = seriesRefs.current.candles;
    const toY = (price, fallback) => (candles ? candles.priceToCoordinate(price) : null) ?? fallback;
    const list = hideDrawings ? [] : draftDrawing ? [...drawings, draftDrawing] : drawings;
    const projected = [];

    list.forEach((drawing) => {
      const pts = (drawing.points || []).map(projectPt).filter(Boolean);
      if (pts.length === 0) return;
      const entry = { drawing, pts };
      if (drawing.type === 'longPos' || drawing.type === 'shortPos') {
        const levels = positionLevels(drawing, priceDecimalsRef.current);
        const first = pts[0];
        const second = pts[1] || first;
        entry.levels = levels;
        entry.yCoords = {
          entry: toY(levels.entry, first.y),
          sl: toY(levels.sl, second.y),
          tp: toY(levels.tp, first.y - (second.y - first.y) * 2),
        };
      }
      projected.push(entry);
    });

    setDrawingLayer(projected);
  }, [drawings, draftDrawing, hideDrawings, viewportTick]);

  const handleDrawingClick = (e, d) => {
    e.stopPropagation();
    if (lockDrawingsRef.current) return;
    if (activeToolRef.current === 'eraser') {
      setDrawings((prev) => prev.filter((item) => item.id !== d.id));
      return;
    }
    setSelectedDrawingId(d.id);
  };

  const executeDrawnPosition = (d) => {
    if (openTrade || !currentCandle.close) return;
    const type = d.type === 'longPos' ? 'LONG' : 'SHORT';
    const entry = currentCandle.close;
    const step = 10 ** -priceDecimalsRef.current;
    const slDist = Math.max(step, Math.abs(entry - d.sl));
    const size = Number(riskDollars) / slDist;
    setOpenTrade({ type, entry, sl: d.sl, tp: d.tp, size, risk: Number(riskDollars), entryTime: currentCandle.time, session: status.session });
  };

  const placeOrder = (type) => {
    if (openTrade || !currentCandle.close) return;
    const entry = currentCandle.close;
    const decimals = priceDecimalsRef.current;
    const step = 10 ** -decimals;
    const point = pointSizeFor(symbol, entry);
    const slPts = Number(slPoints);
    const tpPts = Number(tpPoints);
    const slDist = Math.max(step, (Number.isFinite(slPts) ? slPts : 0) * point);
    const tpDist = Math.max(step, (Number.isFinite(tpPts) ? tpPts : 0) * point);
    const sl = roundPrice(type === 'LONG' ? entry - slDist : entry + slDist, decimals);
    const tp = roundPrice(type === 'LONG' ? entry + tpDist : entry - tpDist, decimals);
    setOpenTrade({ type, entry, sl, tp, size: Number(riskDollars) / slDist, risk: Number(riskDollars), entryTime: currentCandle.time, session: status.session });
  };

  const updateTradeNote = (tradeId, newNote) => {
    setClosedTrades((prev) => prev.map((t) => (t.id === tradeId ? { ...t, notes: newNote } : t)));
  };

  const jumpToTradeTime = (time) => {
    const index = allData.findIndex((d) => d.time >= time);
    if (index !== -1) {
      const nextIndex = index > 10 ? index - 10 : index;
      setIsPlaying(false); setOpenTrade(null);
      setCurrentIndex(nextIndex);
      replayAnchorRef.current = nextIndex > 0
        ? { time: allData[nextIndex - 1].time, seconds: TF_SECONDS[timeframe] || 900 }
        : null;
      setActiveTab('chart');
    }
  };

  const jumpToDateKey = (dateStr) => {
    const targetSec = Math.floor(new Date(`${dateStr}T00:00:00Z`).getTime() / 1000);
    const index = allData.findIndex((d) => d.time >= targetSec);
    if (index !== -1) {
      const nextIndex = Math.max(10, index);
      setIsPlaying(false); setOpenTrade(null);
      setCurrentIndex(nextIndex);
      replayAnchorRef.current = {
        time: allData[Math.min(nextIndex, allData.length) - 1].time,
        seconds: TF_SECONDS[timeframe] || 900,
      };
      setActiveTab('chart');
    } else {
      alert(`No historical candle data loaded for ${dateStr}`);
    }
  };

  const clearJournal = () => {
    if (window.confirm('Reset account balance to $10,000 and clear all saved trades?')) {
      setBalance(10000); setClosedTrades([]); setOpenTrade(null);
    }
  };

  // Calendar Calculations
  const daysInMonth = new Date(Date.UTC(calYear, calMonth + 1, 0)).getUTCDate();
  const firstDayOfWeek = new Date(Date.UTC(calYear, calMonth, 1)).getUTCDay();
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  const tradesByDate = {};
  closedTrades.forEach((t) => {
    const key = t.dateKey || toDateKey(t.entryTime);
    if (!tradesByDate[key]) tradesByDate[key] = { trades: [], netPnL: 0, wins: 0 };
    tradesByDate[key].trades.push(t);
    tradesByDate[key].netPnL = Number((tradesByDate[key].netPnL + t.pnl).toFixed(2));
    if (t.pnl > 0) tradesByDate[key].wins += 1;
  });
  const selectedDayData = tradesByDate[selectedDate] || { trades: [], netPnL: 0, wins: 0 };

  const changeMonth = (delta) => {
    let newM = calMonth + delta; let newY = calYear;
    if (newM > 11) { newM = 0; newY += 1; }
    if (newM < 0) { newM = 11; newY -= 1; }
    setCalMonth(newM); setCalYear(newY);
  };

  const unrealizedPnL = openTrade ? Number(((openTrade.type === 'LONG' ? currentCandle.close - openTrade.entry : openTrade.entry - currentCandle.close) * openTrade.size).toFixed(2)) : 0;
  const wins = closedTrades.filter((t) => t.pnl > 0);
  const losses = closedTrades.filter((t) => t.pnl <= 0);
  const winRate = closedTrades.length > 0 ? Math.round((wins.length / closedTrades.length) * 100) : 0;
  const grossProfit = wins.reduce((sum, t) => sum + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? (grossProfit / grossLoss).toFixed(2) : grossProfit > 0 ? '∞' : '0.00';
  let peak = 10000; let maxDD = 0; let tempBal = 10000;
  [...closedTrades].reverse().forEach((t) => { tempBal += t.pnl; if (tempBal > peak) peak = tempBal; const dd = peak - tempBal; if (dd > maxDD) maxDD = dd; });

  const getSessionStats = (sName) => {
    const list = closedTrades.filter((t) => t.session === sName);
    const w = list.filter((t) => t.pnl > 0).length;
    return { count: list.length, wr: list.length > 0 ? Math.round((w / list.length) * 100) : 0, net: Number(list.reduce((s, t) => s + t.pnl, 0).toFixed(2)) };
  };
  // Fixed session list plus anything else a trade was tagged with (e.g. Off-Hours).
  const sessionNames = [...new Set(['Asian Session', 'London Session', 'NY Open', 'Between Sessions', ...closedTrades.map((t) => t.session)])].filter(Boolean);

  // allDataRef lets stepForward be stable (useCallback with no deps) so the
  // isPlaying interval doesn't get torn down and re-created on every candle append.
  const allDataRef = useRef(allData);
  useEffect(() => { allDataRef.current = allData; }, [allData]);
  const timeframeRef = useRef(timeframe);
  useEffect(() => { timeframeRef.current = timeframe; }, [timeframe]);

  const stepForward = useCallback(() => {
    const data = allDataRef.current;
    setCurrentIndex((prev) => {
      if (prev < data.length) {
        // prev is the next index to reveal (0-based), which is a valid array index
        replayAnchorRef.current = { time: data[prev].time, seconds: TF_SECONDS[timeframeRef.current] || 900 };
        return prev + 1;
      }
      setIsPlaying(false);
      return prev;
    });
  }, []);

  // Switching timeframe keeps the replay where it is: the bar index changes with
  // the aggregation, so remap it from the anchor instead of resetting to bar 50.
  const selectTimeframe = (tf) => {
    if (tf === timeframe) return;
    const next = aggregateCandles(baseData, tf);
    if (next.length === 0) {
      setTimeframe(tf);
      setCurrentIndex(0);
      return;
    }
    const anchor = replayAnchorRef.current;
    const spanEnd = anchor
      ? anchor.time + anchor.seconds
      : currentCandle.time + (TF_SECONDS[timeframe] || 900);
    let index = 0;
    for (let i = 0; i < next.length && next[i].time < spanEnd; i++) index = i;
    setTimeframe(tf);
    setCurrentIndex(index + 1);
  };
  // stepForward is now stable (useCallback), so this effect only re-runs when
  // isPlaying changes — not on every candle append which created duplicate intervals.
  useEffect(() => { if (!isPlaying) return; const interval = setInterval(stepForward, 300); return () => clearInterval(interval); }, [isPlaying, stepForward]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if (e.code === 'Escape') { setDraftDrawing(null); setActiveTool('cursor'); setSelectedDrawingId(null); setOpenMenuGroup(null); }
      if ((e.code === 'Delete' || e.code === 'Backspace') && selectedDrawingId && !lockDrawings) {
        setDrawings((prev) => prev.filter((d) => d.id !== selectedDrawingId));
        setSelectedDrawingId(null);
      }
      if (e.code === 'Space' && activeTab === 'chart') { e.preventDefault(); stepForward(); }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [allData, activeTab, selectedDrawingId, lockDrawings]);

  // Loads a dataset into the chart and resets the replay view cleanly.
  const applyCandles = useCallback((name, candles) => {
    if (!candles || candles.length === 0) {
      setDataStatus(`⚠ No usable OHLC rows for ${name}`);
      return false;
    }
    // Closed-market bars carry a flat OHLC (open = high = low = close). Left in
    // the replay they eat time and draw a featureless line, so drop every one.
    const active = candles.filter((c) => c.high > c.low);
    const data = active.length > 1 ? active : candles;
    const baseSeconds = baseGranularitySeconds(data);
    const upper = String(name).toUpperCase();
    const firstTime = data[0].time;
    const lastTime = data[data.length - 1].time;
    const firstDate = new Date(firstTime * 1000);

    setIsPlaying(false);
    setOpenTrade(null);
    setDraftDrawing(null);
    setSelectedDrawingId(null);
    setActiveTool('cursor');
    // Auto-correct the selected timeframe: a TF finer than the dataset's native
    // spacing would produce an empty chart, so bump to the nearest valid one.
    setTimeframe((prev) => {
      if (baseSeconds > 0 && (TF_SECONDS[prev] || 0) < baseSeconds) {
        return Object.keys(TF_SECONDS).find((tf) => TF_SECONDS[tf] >= baseSeconds) || prev;
      }
      return prev;
    });
    const startIndex = Math.min(50, data.length);
    setBaseData(data);
    setCurrentIndex(startIndex);
    replayAnchorRef.current = { time: data[startIndex - 1].time, seconds: baseSeconds };
    setCalYear(firstDate.getUTCFullYear());
    setCalMonth(firstDate.getUTCMonth());
    setSelectedDate(toDateKey(firstTime));
    setSymbol(upper);
    cacheDataset(upper, data);
    localStorage.setItem('jb_symbol', upper);

    try {
      const saved = localStorage.getItem(`casa_drawings_v2_${upper}`);
      setDrawings(saved ? JSON.parse(saved) : []);
    } catch {
      setDrawings([]);
    }

    setDataStatus(`${data.length.toLocaleString()} ${formatGranularity(baseSeconds)} candles · ${toDateKey(firstTime)} → ${toDateKey(lastTime)}`);
    fitRequestedRef.current = true;
    return true;
  }, []);

  const applyDataset = useCallback(async (name) => {
    const upper = String(name).toUpperCase();
    const requestId = ++datasetRequestRef.current;
    setDataStatus(`Loading ${upper}…`);
    try {
      const candles = await loadSymbolDataset(upper);
      if (requestId !== datasetRequestRef.current) return;
      applyCandles(upper, candles);
    } catch (err) {
      if (requestId !== datasetRequestRef.current) return;
      setDataStatus(`⚠ ${err.message}`);
      setBaseData((prev) => (prev.length > 0 ? prev : generateBaseData()));
    }
  }, [applyCandles]);

  // Restore the last used symbol on startup (deferred so the first paint is not blocked).
  useEffect(() => {
    const timer = setTimeout(() => applyDataset(localStorage.getItem('jb_symbol') || 'XAUUSD'), 0);
    return () => clearTimeout(timer);
  }, [applyDataset]);

  // Universal CSV import: any delimiter, MT4/MT5 split date+time, ms/sec/ISO timestamps.
  const handleFileUpload = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      const text = String(event.target.result || '');
      const parsed = parseCsvText(text);
      if (parsed.length === 0) {
        setDataStatus(`⚠ ${file.name}: no usable OHLC rows found`);
        return;
      }
      const name = (file.name.replace(/\.csv$/i, '').replace(/[^\w-]+/g, '_').toUpperCase().slice(0, 24)) || 'CUSTOM';
      const cached = rememberCustomDataset(name, text);
      setCustomSymbols(listCustomSymbols());
      if (applyCandles(name, parsed)) {
        setDataStatus(`${name}: ${parsed.length.toLocaleString()} candles · ${cached ? 'saved locally' : 'this session only'}`);
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const renderDrawingSVG = (d, pts, levels, yCoords) => {
    if (pts.length === 0) return null;
    const c1 = pts[0];
    const c2 = pts[1] || c1;
    const isSelected = selectedDrawingId === d.id;
    const sw = isSelected ? 3 : 2;
    const commonProps = {
      className: isSelected ? 'draw draw-sel' : 'draw',
      onClick: (e) => handleDrawingClick(e, d),
      style: { pointerEvents: 'all', cursor: activeTool === 'eraser' ? 'not-allowed' : 'pointer' },
    };

    if (d.type === 'hline') {
      return (
        <g key={d.id} {...commonProps}>
          <line x1={0} y1={c1.y} x2="100%" y2={c1.y} stroke={d.color} strokeWidth={sw} />
          <text x={14} y={c1.y - 6} fill={d.color} fontSize="11" fontWeight="bold">{d.points[0].price}</text>
        </g>
      );
    }
    if (d.type === 'hray') {
      return (
        <g key={d.id} {...commonProps}>
          <line x1={c1.x} y1={c1.y} x2="100%" y2={c1.y} stroke={d.color} strokeWidth={sw} strokeDasharray="5 3" />
          <circle cx={c1.x} cy={c1.y} r={4} fill={d.color} />
          <text x={c1.x + 8} y={c1.y - 6} fill={d.color} fontSize="11" fontWeight="bold">{d.points[0].price}</text>
        </g>
      );
    }
    if (d.type === 'vline') {
      return (
        <g key={d.id} {...commonProps}>
          <line x1={c1.x} y1={0} x2={c1.x} y2="100%" stroke={d.color} strokeWidth={sw} strokeDasharray="4 3" />
          <text x={c1.x + 5} y={20} fill={d.color} fontSize="10" fontWeight="bold">{toTimeStr(d.points[0].time)}</text>
        </g>
      );
    }
    if (d.type === 'crossline') {
      return (
        <g key={d.id} {...commonProps}>
          <line x1={0} y1={c1.y} x2="100%" y2={c1.y} stroke={d.color} strokeWidth={sw} />
          <line x1={c1.x} y1={0} x2={c1.x} y2="100%" stroke={d.color} strokeWidth={sw} />
          <circle cx={c1.x} cy={c1.y} r={4} fill={d.color} />
        </g>
      );
    }
    if (d.type === 'trend' || d.type === 'ray' || d.type === 'extline' || d.type === 'arrowLine') {
      let x1 = c1.x, y1 = c1.y, x2 = c2.x, y2 = c2.y;
      const dx = c2.x - c1.x; const dy = c2.y - c1.y;
      if (d.type === 'ray' && (dx !== 0 || dy !== 0)) { x2 = c1.x + dx * 50; y2 = c1.y + dy * 50; }
      else if (d.type === 'extline' && (dx !== 0 || dy !== 0)) { x1 = c1.x - dx * 50; y1 = c1.y - dy * 50; x2 = c1.x + dx * 50; y2 = c1.y + dy * 50; }
      return (
        <g key={d.id} {...commonProps}>
          <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={d.color} strokeWidth={sw} markerEnd={d.type === 'arrowLine' ? 'url(#tv-arrow)' : undefined} />
          <circle cx={c1.x} cy={c1.y} r={4} fill={d.color} /><circle cx={c2.x} cy={c2.y} r={4} fill={d.color} />
        </g>
      );
    }
    if (d.type === 'channel') {
      const c3 = pts[2] || { x: c2.x, y: c2.y + 40 };
      const dy = c3.y - c2.y;
      const p1b = { x: c1.x, y: c1.y + dy }; const p2b = { x: c2.x, y: c2.y + dy };
      return (
        <g key={d.id} {...commonProps}>
          <polygon points={`${c1.x},${c1.y} ${c2.x},${c2.y} ${p2b.x},${p2b.y} ${p1b.x},${p1b.y}`} fill={d.color} fillOpacity={0.12} />
          <line x1={c1.x} y1={c1.y} x2={c2.x} y2={c2.y} stroke={d.color} strokeWidth={sw} />
          <line x1={p1b.x} y1={p1b.y} x2={p2b.x} y2={p2b.y} stroke={d.color} strokeWidth={sw} />
        </g>
      );
    }
    if (d.type === 'fib') {
      // Use fibLevels to avoid shadowing the outer `levels` parameter (longPos/shortPos)
      const fibLevels = [
        { r: 0, col: '#8a919e' }, { r: 0.236, col: '#ef5350' }, { r: 0.382, col: '#ff9800' },
        { r: 0.5, col: '#00e676' }, { r: 0.618, col: '#00bcd4' }, { r: 0.786, col: '#2962ff' }, { r: 1, col: '#ab47bc' },
      ];
      const rx = Math.min(c1.x, c2.x); const rw = Math.max(60, Math.abs(c2.x - c1.x));
      const pStart = d.points[0].price; const pEnd = (d.points[1] || d.points[0]).price;
      return (
        <g key={d.id} {...commonProps}>
          <line x1={c1.x} y1={c1.y} x2={c2.x} y2={c2.y} stroke="#8a919e" strokeWidth={1} strokeDasharray="3 3" />
          {fibLevels.map((lv) => {
            const lvlPrice = (pEnd + (pStart - pEnd) * lv.r).toFixed(priceDecimals);
            const y = c2.y + (c1.y - c2.y) * lv.r;
            return (
              <g key={lv.r}>
                <line x1={rx} y1={y} x2={rx + rw} y2={y} stroke={lv.col} strokeWidth={lv.r === 0.5 || lv.r === 0.618 ? 2 : 1} />
                <text x={rx + 6} y={y - 4} fill={lv.col} fontSize="10" fontWeight="bold">{lv.r} ({lvlPrice})</text>
              </g>
            );
          })}
        </g>
      );
    }
    if (d.type === 'fib50') {
      const rx = Math.min(c1.x, c2.x); const rw = Math.max(50, Math.abs(c2.x - c1.x));
      const midY = (c1.y + c2.y) / 2;
      const p1 = d.points[0].price; const p2 = (d.points[1] || d.points[0]).price;
      const midPrice = ((p1 + p2) / 2).toFixed(priceDecimals);
      return (
        <g key={d.id} {...commonProps}>
          <rect x={rx} y={Math.min(c1.y, c2.y)} width={rw} height={Math.abs(c2.y - c1.y)} fill={d.color} fillOpacity={0.09} />
          <line x1={rx} y1={c1.y} x2={rx + rw} y2={c1.y} stroke={d.color} strokeWidth={2} />
          <line x1={rx} y1={midY} x2={rx + rw} y2={midY} stroke="#ff9800" strokeWidth={2} strokeDasharray="5 3" />
          <line x1={rx} y1={c2.y} x2={rx + rw} y2={c2.y} stroke={d.color} strokeWidth={2} />
          <text x={rx + 6} y={midY - 4} fill="#ff9800" fontSize="11" fontWeight="bold">50% EQ ({midPrice})</text>
        </g>
      );
    }
    if (d.type === 'gann') {
      const dx = c2.x - c1.x; const dy = c2.y - c1.y;
      const slopes = [{ mult: 0.5, col: '#2962ff' }, { mult: 1.0, col: '#ffeb3b' }, { mult: 2.0, col: '#26a69a' }];
      return (
        <g key={d.id} {...commonProps}>
          {slopes.map((s) => (
            <line key={s.mult} x1={c1.x} y1={c1.y} x2={c1.x + dx * 20} y2={c1.y + dy * s.mult * 20} stroke={s.col} strokeWidth={s.mult === 1 ? 2 : 1} />
          ))}
        </g>
      );
    }
    if (d.type === 'rect') {
      const rx = Math.min(c1.x, c2.x); const ry = Math.min(c1.y, c2.y);
      const rw = Math.max(2, Math.abs(c2.x - c1.x)); const rh = Math.max(2, Math.abs(c2.y - c1.y));
      return <g key={d.id} {...commonProps}><rect x={rx} y={ry} width={rw} height={rh} fill={d.color} fillOpacity={0.18} stroke={d.color} strokeWidth={sw} /></g>;
    }
    if (d.type === 'circle') {
      const cx = (c1.x + c2.x) / 2; const cy = (c1.y + c2.y) / 2;
      const rx = Math.max(4, Math.abs(c2.x - c1.x) / 2); const ry = Math.max(4, Math.abs(c2.y - c1.y) / 2);
      return <g key={d.id} {...commonProps}><ellipse cx={cx} cy={cy} rx={rx} ry={ry} fill={d.color} fillOpacity={0.15} stroke={d.color} strokeWidth={sw} /></g>;
    }
    if (d.type === 'triangle') {
      const c3 = pts[2] || c2;
      return <g key={d.id} {...commonProps}><polygon points={`${c1.x},${c1.y} ${c2.x},${c2.y} ${c3.x},${c3.y}`} fill={d.color} fillOpacity={0.18} stroke={d.color} strokeWidth={sw} /></g>;
    }
    if (d.type === 'brush') {
      const polyStr = pts.map((p) => `${p.x},${p.y}`).join(' ');
      return <g key={d.id} {...commonProps}><polyline points={polyStr} fill="none" stroke={d.color} strokeWidth={sw + 1} strokeLinecap="round" strokeLinejoin="round" /></g>;
    }
    if (d.type === 'text' || d.type === 'callout' || d.type === 'pricelabel') {
      const label = d.type === 'pricelabel' ? `$${d.points[0].price}` : (d.text || 'Note');
      return (
        <g key={d.id} {...commonProps}>
          <rect x={c1.x - 4} y={c1.y - 22} width={label.length * 7.5 + 16} height={24} rx={5} fill="#1e222d" stroke={d.color} strokeWidth={1.5} />
          <text x={c1.x + 4} y={c1.y - 6} fill="#fff" fontSize="12" fontWeight="bold">{label}</text>
        </g>
      );
    }
    if (d.type === 'xabcd' || d.type === 'elliott') {
      const labels = d.type === 'xabcd' ? ['X', 'A', 'B', 'C', 'D'] : ['0', '1', '2', '3', '4', '5'];
      const polyStr = pts.map((p) => `${p.x},${p.y}`).join(' ');
      return (
        <g key={d.id} {...commonProps}>
          <polyline points={polyStr} fill="none" stroke={d.color} strokeWidth={sw} />
          {pts.map((p, idx) => (
            <g key={idx}>
              <circle cx={p.x} cy={p.y} r={5} fill="#131722" stroke={d.color} strokeWidth={2} />
              <text x={p.x - 4} y={p.y - 10} fill="#fff" fontSize="12" fontWeight="bold">{labels[idx] || idx}</text>
            </g>
          ))}
        </g>
      );
    }
    if (d.type === 'longPos' || d.type === 'shortPos') {
      const isLong = d.type === 'longPos';
      const { entry: entryPrice, sl: slPrice, tp: tpPrice } = levels;
      const { entry: yEntry, sl: ySL, tp: yTP } = yCoords;

      const rx = Math.min(c1.x, c2.x); const rw = Math.max(130, Math.abs(c2.x - c1.x));
      const rr = (Math.abs(tpPrice - entryPrice) / Math.max(0.01, Math.abs(entryPrice - slPrice))).toFixed(2);

      return (
        <g key={d.id} {...commonProps}>
          <rect x={rx} y={Math.min(yEntry, yTP)} width={rw} height={Math.max(4, Math.abs(yTP - yEntry))} fill="#26a69a" fillOpacity={0.25} stroke="#26a69a" strokeWidth={1.5} />
          <rect x={rx} y={Math.min(yEntry, ySL)} width={rw} height={Math.max(4, Math.abs(ySL - yEntry))} fill="#ef5350" fillOpacity={0.25} stroke="#ef5350" strokeWidth={1.5} />
          <line x1={rx} y1={yEntry} x2={rx + rw} y2={yEntry} stroke="#fff" strokeWidth={2} />
          <rect x={rx + 6} y={yEntry - 22} width={165} height={20} rx={4} fill="#131722" stroke="#2962ff" strokeWidth={1} />
          <text x={rx + 12} y={yEntry - 8} fill="#fff" fontSize="11" fontWeight="bold">{isLong ? 'LONG' : 'SHORT'} {rr}R | TP: {tpPrice}</text>
          {!openTrade && (
            <g onClick={(e) => { e.stopPropagation(); executeDrawnPosition({ ...d, sl: slPrice, tp: tpPrice }); }}>
              <rect x={rx + 6} y={yEntry + 4} width={115} height={20} rx={4} fill="#2962ff" />
              <text x={rx + 14} y={yEntry + 18} fill="#fff" fontSize="10" fontWeight="bold">⚡ Execute Trade</text>
            </g>
          )}
        </g>
      );
    }
    if (d.type === 'measure') {
      // Guard against draft state where the second point may not yet exist
      if (!d.points[1]) return null;
      const rx = Math.min(c1.x, c2.x); const ry = Math.min(c1.y, c2.y);
      const rw = Math.max(40, Math.abs(c2.x - c1.x)); const rh = Math.max(20, Math.abs(c2.y - c1.y));
      const pDiff = (d.points[1].price - d.points[0].price).toFixed(priceDecimals);
      const pct = d.points[0].price !== 0 ? ((Number(pDiff) / d.points[0].price) * 100).toFixed(2) : '0.00';
      return (
        <g key={d.id} {...commonProps}>
          <rect x={rx} y={ry} width={rw} height={rh} fill="#2962ff" fillOpacity={0.18} stroke="#2962ff" strokeWidth={1.5} strokeDasharray="4 2" />
          <text x={rx + 12} y={ry + 18} fill="#fff" fontSize="11" fontWeight="bold">{Number(pDiff) > 0 ? `+${pDiff}` : pDiff} ({pct}%)</text>
        </g>
      );
    }
    return null;
  };

  return (
    <div style={{ position: 'fixed', top: 0, left: 0, width: '100vw', height: '100vh', backgroundColor: '#131722', fontFamily: 'sans-serif', userSelect: 'none' }}>
      {/* TOP BAR WITH MULTI-TIMEFRAME SELECTORS */}
      <div style={{ height: '56px', backgroundColor: '#1e222d', display: 'flex', alignItems: 'center', padding: '0 14px', gap: '8px', color: '#d1d4dc', borderBottom: '1px solid #2b2b43', overflowX: 'auto' }}>
        <strong style={{ color: '#fff', marginRight: '4px', whiteSpace: 'nowrap' }}>⚡ jBacktest</strong>

        {/* SYMBOL SELECTOR */}
        <select
          className="symbol-select"
          title="Symbol"
          value={symbol}
          onChange={(e) => applyDataset(e.target.value)}
        >
          {BUNDLED_SYMBOLS.map((sym) => (
            <option key={sym} value={sym}>{sym}</option>
          ))}
          {customSymbols.length > 0 && (
            <optgroup label="Custom datasets">
              {customSymbols.map((sym) => (
                <option key={sym} value={sym}>{sym}</option>
              ))}
            </optgroup>
          )}
        </select>
        <span className="data-status" title={dataStatus}>{dataStatus}</span>

        {/* Window Tabs */}
        <div style={{ display: 'flex', backgroundColor: '#131722', padding: '3px', borderRadius: '6px', border: '1px solid #2b2b43' }}>
          <button onClick={() => setActiveTab('chart')} style={{ backgroundColor: activeTab === 'chart' ? '#2962ff' : 'transparent', color: '#fff', border: 'none', padding: '5px 10px', borderRadius: '4px', cursor: 'pointer', fontSize: '12px', fontWeight: 'bold' }}>📈 Chart</button>
          <button onClick={() => { setIsPlaying(false); setActiveTab('journal'); }} style={{ backgroundColor: activeTab === 'journal' ? '#2962ff' : 'transparent', color: '#fff', border: 'none', padding: '5px 10px', borderRadius: '4px', cursor: 'pointer', fontSize: '12px', fontWeight: 'bold' }}>📅 Calendar ({closedTrades.length})</button>
          <button onClick={() => { setIsPlaying(false); setActiveTab('analytics'); }} style={{ backgroundColor: activeTab === 'analytics' ? '#2962ff' : 'transparent', color: '#fff', border: 'none', padding: '5px 10px', borderRadius: '4px', cursor: 'pointer', fontSize: '12px', fontWeight: 'bold' }}>📊 Analytics</button>
        </div>

        {activeTab === 'chart' && (
          <>
            {/* MULTI-TIMEFRAME SELECTOR BUTTONS */}
            <div style={{ display: 'flex', backgroundColor: '#131722', padding: '2px', borderRadius: '6px', border: '1px solid #2b2b43', gap: '1px' }}>
              {['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'].map((tf) => {
                const tfSec = TF_SECONDS[tf] || 0;
                const tooSmall = baseSecs > 0 && tfSec < baseSecs;
                const isActive = timeframe === tf;
                return (
                  <button
                    key={tf}
                    onClick={() => !tooSmall && selectTimeframe(tf)}
                    disabled={tooSmall}
                    title={tooSmall ? `Data granularity is ${formatGranularity(baseSecs)} — cannot display ${tf}` : tf}
                    style={{
                      backgroundColor: isActive ? '#2962ff' : 'transparent',
                      color: isActive ? '#fff' : tooSmall ? '#3a3f4b' : '#8a919e',
                      border: tooSmall ? '1px solid #2b2b43' : '1px solid transparent',
                      padding: '4px 7px', borderRadius: '4px',
                      cursor: tooSmall ? 'not-allowed' : 'pointer',
                      fontSize: '11px', fontWeight: 'bold',
                      opacity: tooSmall ? 0.4 : 1,
                      textDecoration: tooSmall ? 'line-through' : 'none',
                      transition: 'opacity 0.15s, color 0.15s',
                    }}
                  >
                    {tf}
                  </button>
                );
              })}
            </div>

            <label className="ui-label-btn" style={{ backgroundColor: '#2b2b43', color: '#fff', padding: '6px 10px', borderRadius: '4px', cursor: 'pointer', fontSize: '12px', fontWeight: 'bold', whiteSpace: 'nowrap' }}>
              📂 CSV
              <input type="file" accept=".csv" onChange={handleFileUpload} style={{ display: 'none' }} />
            </label>
            <button onClick={stepForward} style={{ backgroundColor: '#2b2b43', color: '#fff', border: 'none', padding: '6px 10px', borderRadius: '4px', cursor: 'pointer', fontSize: '12px', whiteSpace: 'nowrap' }}>⏭ Step</button>
            <button onClick={() => setIsPlaying(!isPlaying)} style={{ backgroundColor: isPlaying ? '#ef5350' : '#26a69a', color: '#fff', border: 'none', padding: '6px 10px', borderRadius: '4px', cursor: 'pointer', fontSize: '12px', fontWeight: 'bold', whiteSpace: 'nowrap' }}>
              {isPlaying ? '⏸' : '▶'}
            </button>

            {/* DATE JUMP — teleport the replay to any day in the dataset */}
            <label className="date-jump" title="Jump replay to a date">
              <input
                type="date"
                value={selectedDate}
                min={allData.length ? toDateKey(allData[0].time) : undefined}
                max={allData.length ? toDateKey(allData[allData.length - 1].time) : undefined}
                onChange={(e) => {
                  if (!e.target.value) return;
                  setSelectedDate(e.target.value);
                  jumpToDateKey(e.target.value);
                }}
              />
            </label>

            {/* Indicator Bar */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', backgroundColor: '#131722', padding: '4px 8px', borderRadius: '6px', border: '1px solid #2b2b43' }}>
              <span style={{ fontSize: '11px', color: '#8a919e' }}>ƒx</span>
              {[
                { key: 'sessions', label: 'Sessions', color: '#2962ff' },
                { key: 'ema20', label: 'EMA 20', color: '#ffeb3b' },
                { key: 'sma50', label: 'SMA 50', color: '#00bcd4' },
                { key: 'bb20', label: 'BB', color: '#2196f3' },
              ].map((ind) => (
                <button
                  key={ind.key}
                  onClick={() => setIndicators((prev) => ({ ...prev, [ind.key]: !prev[ind.key] }))}
                  style={{
                    backgroundColor: indicators[ind.key] ? 'rgba(41, 98, 255, 0.25)' : 'transparent',
                    color: indicators[ind.key] ? ind.color : '#8a919e',
                    border: `1px solid ${indicators[ind.key] ? ind.color : '#2b2b43'}`,
                    padding: '3px 7px', borderRadius: '4px', cursor: 'pointer', fontSize: '11px', fontWeight: 'bold'
                  }}
                >
                  {ind.label}
                </button>
              ))}
              <button onClick={() => setPineOpen(!pineOpen)} style={{ backgroundColor: pineOpen ? '#00e676' : '#2b2b43', color: pineOpen ? '#000' : '#fff', border: 'none', padding: '4px 8px', borderRadius: '4px', cursor: 'pointer', fontSize: '11px', fontWeight: 'bold' }}>📜 Pine</button>
            </div>
          </>
        )}

        <span style={{ marginLeft: 'auto', fontSize: '12px', color: '#8a919e', whiteSpace: 'nowrap' }}>
          Bal: <strong style={{ color: balance >= 10000 ? '#26a69a' : '#ef5350', marginRight: '10px' }}>${balance.toLocaleString()}</strong>
          Bar <strong style={{ color: '#fff' }}>{currentIndex}</strong>/{allData.length}
        </span>
      </div>

      {/* WINDOW 1: CHART + TOOLBAR + PINE EDITOR */}
      <div style={{ display: activeTab === 'chart' ? 'flex' : 'none', width: '100vw', height: 'calc(100vh - 56px)' }}>
        <div style={{
          width: `${LEFT_TOOLBAR_WIDTH}px`, height: '100%', backgroundColor: '#1e222d',
          borderRight: '1px solid #2b2b43', display: 'flex', flexDirection: 'column',
          alignItems: 'center', padding: '8px 0', gap: '4px', position: 'relative', zIndex: 30
        }}>
          {TV_TOOL_GROUPS.map((group) => {
            const currentToolId = groupLastTool[group.id] || group.tools[0].id;
            const currentToolObj = ALL_TOOLS_MAP[currentToolId] || group.tools[0];
            const isGroupActive = group.tools.some((t) => t.id === activeTool);

            return (
              <div key={group.id} style={{ position: 'relative' }}>
                <button
                  className="has-tip"
                  data-tip={group.label}
                  onClick={() => { setDraftDrawing(null); setActiveTool(currentToolObj.id); setOpenMenuGroup(openMenuGroup === group.id ? null : group.id); }}
                  style={{
                    width: '38px', height: '36px', borderRadius: '6px',
                    backgroundColor: isGroupActive ? '#2962ff' : 'transparent',
                    color: isGroupActive ? '#fff' : '#d1d4dc', border: 'none', cursor: 'pointer', fontSize: '15px', fontWeight: 'bold',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative'
                  }}
                >
                  <span>{currentToolObj.icon}</span>
                  <span style={{ position: 'absolute', bottom: '2px', right: '3px', fontSize: '7px', opacity: 0.7 }}>▾</span>
                </button>

                {openMenuGroup === group.id && (
                  <div className="tool-menu" style={{
                    position: 'absolute', top: 0, left: `${LEFT_TOOLBAR_WIDTH + 2}px`,
                    backgroundColor: '#1e222d', border: '1px solid #3b3f54', borderRadius: '6px',
                    padding: '6px', width: '245px', display: 'flex', flexDirection: 'column', gap: '2px', zIndex: 100
                  }}>
                    <div className="tool-menu-title" style={{ fontSize: '10px', color: '#8a919e', padding: '4px 8px', textTransform: 'uppercase', fontWeight: 'bold' }}>{group.label}</div>
                    {group.tools.map((t) => (
                      <button
                        key={t.id}
                        onClick={() => { setDraftDrawing(null); setActiveTool(t.id); setGroupLastTool((prev) => ({ ...prev, [group.id]: t.id })); setOpenMenuGroup(null); }}
                        style={{
                          display: 'flex', alignItems: 'center', gap: '10px', padding: '7px 10px',
                          backgroundColor: activeTool === t.id ? '#2962ff' : 'transparent',
                          color: activeTool === t.id ? '#fff' : '#d1d4dc', border: 'none', borderRadius: '4px', cursor: 'pointer', textAlign: 'left', fontSize: '12px'
                        }}
                      >
                        <span style={{ width: '20px', textAlign: 'center', fontSize: '14px' }}>{t.icon}</span>
                        <span>{t.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          <div style={{ width: '28px', height: '1px', backgroundColor: '#2b2b43', margin: '4px 0' }} />

          <button className="has-tip" data-tip="Magnet Mode" onClick={() => setMagnetMode(!magnetMode)} style={{ width: '36px', height: '32px', borderRadius: '6px', backgroundColor: magnetMode ? 'rgba(41, 98, 255, 0.3)' : 'transparent', color: magnetMode ? '#2962ff' : '#8a919e', border: magnetMode ? '1px solid #2962ff' : 'none', cursor: 'pointer', fontSize: '14px' }}>🧲</button>
          <button className="has-tip" data-tip="Stay in Drawing Mode" onClick={() => setStayInDrawingMode(!stayInDrawingMode)} style={{ width: '36px', height: '32px', borderRadius: '6px', backgroundColor: stayInDrawingMode ? 'rgba(41, 98, 255, 0.3)' : 'transparent', color: stayInDrawingMode ? '#2962ff' : '#8a919e', border: stayInDrawingMode ? '1px solid #2962ff' : 'none', cursor: 'pointer', fontSize: '14px' }}>✏️</button>
          <button className="has-tip" data-tip="Lock All Drawings" onClick={() => setLockDrawings(!lockDrawings)} style={{ width: '36px', height: '32px', borderRadius: '6px', backgroundColor: lockDrawings ? 'rgba(255, 152, 0, 0.25)' : 'transparent', color: lockDrawings ? '#ff9800' : '#8a919e', border: 'none', cursor: 'pointer', fontSize: '14px' }}>{lockDrawings ? '🔒' : '🔓'}</button>
          <button className="has-tip" data-tip="Hide All Drawings" onClick={() => setHideDrawings(!hideDrawings)} style={{ width: '36px', height: '32px', borderRadius: '6px', backgroundColor: hideDrawings ? 'rgba(239, 83, 80, 0.25)' : 'transparent', color: hideDrawings ? '#ef5350' : '#8a919e', border: 'none', cursor: 'pointer', fontSize: '14px' }}>👁</button>
          <input className="ui-swatch" type="color" title="Color" value={drawColor} onChange={(e) => setDrawColor(e.target.value)} style={{ width: '26px', height: '26px', border: 'none', background: 'none', cursor: 'pointer' }} />
          <button className="has-tip" data-tip="Clear All Drawings" onClick={() => { setDrawings([]); setDraftDrawing(null); setSelectedDrawingId(null); }} style={{ width: '36px', height: '32px', borderRadius: '6px', backgroundColor: 'transparent', color: '#ef5350', border: 'none', cursor: 'pointer', fontSize: '14px', marginTop: 'auto' }}>🗑</button>
        </div>

        <div style={{ width: `calc(100vw - ${SIDEBAR_WIDTH + LEFT_TOOLBAR_WIDTH}px)`, height: '100%', display: 'flex', flexDirection: 'column' }}>
          <div style={{ position: 'relative', width: '100%', height: `calc(100% - ${PINE_HEIGHT}px)` }}>
            <div ref={chartContainerRef} style={{ width: '100%', height: '100%' }} />
            <svg style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', pointerEvents: 'none', zIndex: 10, overflow: 'hidden' }}>
              <defs>
                <marker id="tv-arrow" viewBox="0 0 10 10" refX="6" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 0 L 10 5 L 0 10 z" fill={drawColor} />
                </marker>
              </defs>
              {drawingLayer.map(({ drawing, pts, levels, yCoords }) => renderDrawingSVG(drawing, pts, levels, yCoords))}
            </svg>

            {activeTool !== 'cursor' && activeTool !== 'arrow_cursor' && (
              <div className="tool-badge" style={{ position: 'absolute', top: 10, left: 14, backgroundColor: 'rgba(41, 98, 255, 0.92)', color: '#fff', padding: '6px 12px', borderRadius: '6px', fontSize: '12px', fontWeight: 'bold', zIndex: 15 }}>
                🛠 {ALL_TOOLS_MAP[activeTool]?.name} [{timeframe}]
              </div>
            )}
          </div>

          {pineOpen && (
            <div className="pine-panel" style={{ height: `${PINE_HEIGHT}px`, backgroundColor: '#181b24', borderTop: '2px solid #2b2b43', display: 'flex', flexDirection: 'column', padding: '10px 16px', boxSizing: 'border-box', color: '#d1d4dc' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <strong style={{ color: '#00e676', fontSize: '13px' }}>📜 Pine Script Editor</strong>
                  <span style={{ fontSize: '11px', color: '#8a919e' }}>{pineStatus}</span>
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button onClick={runPineScript} style={{ backgroundColor: '#2962ff', color: '#fff', border: 'none', padding: '5px 12px', borderRadius: '4px', cursor: 'pointer', fontSize: '12px', fontWeight: 'bold' }}>▶ Run</button>
                  <button onClick={clearPineScript} style={{ backgroundColor: '#2b2b43', color: '#d1d4dc', border: 'none', padding: '5px 10px', borderRadius: '4px', cursor: 'pointer', fontSize: '12px' }}>Clear</button>
                  <button onClick={() => setPineOpen(false)} style={{ backgroundColor: 'transparent', color: '#8a919e', border: 'none', cursor: 'pointer', fontSize: '14px' }}>✖</button>
                </div>
              </div>
              <textarea value={pineCode} onChange={(e) => setPineCode(e.target.value)} spellCheck={false} style={{ flex: 1, width: '100%', backgroundColor: '#0f1219', color: '#00e676', border: '1px solid #2b2b43', borderRadius: '6px', padding: '10px', fontFamily: 'Consolas, monospace', fontSize: '12px', resize: 'none', boxSizing: 'border-box' }} />
            </div>
          )}
        </div>

        {/* RIGHT SIDEBAR */}
        <div style={{ width: `${SIDEBAR_WIDTH}px`, height: '100%', backgroundColor: '#1e222d', borderLeft: '1px solid #2b2b43', padding: '16px', boxSizing: 'border-box', color: '#d1d4dc', display: 'flex', flexDirection: 'column', gap: '14px', overflowY: 'auto' }}>
          <div style={{ backgroundColor: '#131722', padding: '12px', borderRadius: '6px', border: '1px solid #2b2b43' }}>
            <div style={{ fontSize: '11px', color: '#8a919e' }}>TIMEFRAME & SESSION</div>
            <div style={{ fontSize: '15px', fontWeight: 'bold', color: '#2962ff', marginTop: '4px' }}>{timeframe} • {status.session}</div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '12px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><span>Risk ($):</span><input type="number" value={riskDollars} onChange={(e) => setRiskDollars(e.target.value)} style={{ width: '80px', backgroundColor: '#131722', color: '#fff', border: '1px solid #2b2b43', padding: '5px', borderRadius: '4px' }} /></div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><span>SL (Pts):</span><input type="number" step="0.5" value={slPoints} onChange={(e) => setSlPoints(e.target.value)} style={{ width: '80px', backgroundColor: '#131722', color: '#fff', border: '1px solid #2b2b43', padding: '5px', borderRadius: '4px' }} /></div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><span>TP (Pts):</span><input type="number" step="0.5" value={tpPoints} onChange={(e) => setTpPoints(e.target.value)} style={{ width: '80px', backgroundColor: '#131722', color: '#fff', border: '1px solid #2b2b43', padding: '5px', borderRadius: '4px' }} /></div>
          </div>

          {!openTrade ? (
            <div style={{ display: 'flex', gap: '10px' }}>
              <button onClick={() => placeOrder('LONG')} style={{ flex: 1, backgroundColor: '#26a69a', color: '#fff', border: 'none', padding: '12px', borderRadius: '5px', cursor: 'pointer', fontWeight: 'bold', fontSize: '14px' }}>▲ BUY</button>
              <button onClick={() => placeOrder('SHORT')} style={{ flex: 1, backgroundColor: '#ef5350', color: '#fff', border: 'none', padding: '12px', borderRadius: '5px', cursor: 'pointer', fontWeight: 'bold', fontSize: '14px' }}>▼ SELL</button>
            </div>
          ) : (
            <div style={{ backgroundColor: '#131722', padding: '12px', borderRadius: '6px', border: '1px solid #2962ff' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '4px' }}><strong style={{ color: openTrade.type === 'LONG' ? '#26a69a' : '#ef5350' }}>● OPEN {openTrade.type}</strong><span>Entry: {openTrade.entry}</span></div>
              <div style={{ fontSize: '18px', fontWeight: 'bold', color: unrealizedPnL >= 0 ? '#26a69a' : '#ef5350', marginBottom: '10px' }}>{unrealizedPnL >= 0 ? `+$${unrealizedPnL}` : `-$${Math.abs(unrealizedPnL)}`}</div>
              <button onClick={() => finalizeTrade(currentCandle.close, 'Manual Exit')} style={{ width: '100%', backgroundColor: '#2b2b43', color: '#fff', border: 'none', padding: '8px', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold', fontSize: '12px' }}>✖ Close Trade</button>
            </div>
          )}

          <button onClick={() => { setIsPlaying(false); setSelectedDate(toDateKey(currentCandle.time)); setActiveTab('journal'); }} style={{ backgroundColor: '#131722', color: '#2962ff', border: '1px solid #2962ff', padding: '10px', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold', fontSize: '12px', marginTop: 'auto' }}>📅 Open Calendar Journal</button>
        </div>
      </div>

      {/* WINDOW 2: CALENDAR JOURNAL */}
      {activeTab === 'journal' && (
        <div className="view-fade" style={{ display: 'flex', width: '100vw', height: 'calc(100vh - 56px)', color: '#d1d4dc' }}>
          <div style={{ flex: 6.5, padding: '24px', display: 'flex', flexDirection: 'column', overflowY: 'auto', borderRight: '1px solid #2b2b43' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '18px' }}>
              <div>
                <h2 style={{ margin: 0, color: '#fff', fontSize: '20px' }}>{monthNames[calMonth]} {calYear}</h2>
                <span style={{ fontSize: '12px', color: '#8a919e' }}>Click any day to inspect trades</span>
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button onClick={clearJournal} title="Reset balance to $10,000 and delete all trades" style={{ backgroundColor: '#1e222d', color: '#ef5350', border: '1px solid #ef5350', padding: '8px 14px', borderRadius: '4px', cursor: 'pointer' }}>🗑 Reset</button>
                <button onClick={() => changeMonth(-1)} style={{ backgroundColor: '#1e222d', color: '#fff', border: '1px solid #2b2b43', padding: '8px 14px', borderRadius: '4px', cursor: 'pointer' }}>◀ Prev</button>
                <button onClick={() => changeMonth(1)} style={{ backgroundColor: '#1e222d', color: '#fff', border: '1px solid #2b2b43', padding: '8px 14px', borderRadius: '4px', cursor: 'pointer' }}>Next ▶</button>
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: '10px', marginBottom: '10px', textAlign: 'center', fontSize: '12px', color: '#8a919e', fontWeight: 'bold' }}>
              {['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'].map((d) => <div key={d}>{d}</div>)}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: '10px', flex: 1 }}>
              {Array.from({ length: firstDayOfWeek }).map((_, idx) => <div key={`empty-${idx}`} style={{ backgroundColor: 'rgba(30, 34, 45, 0.3)', borderRadius: '8px' }} />)}
              {Array.from({ length: daysInMonth }).map((_, idx) => {
                const dayNum = idx + 1;
                const dateKey = `${calYear}-${String(calMonth + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
                const dayStats = tradesByDate[dateKey];
                const isSelected = selectedDate === dateKey;
                let bg = '#1e222d'; let borderCol = isSelected ? '#2962ff' : '#2b2b43';
                if (dayStats) { bg = dayStats.netPnL >= 0 ? 'rgba(38, 166, 154, 0.16)' : 'rgba(239, 83, 80, 0.16)'; borderCol = dayStats.netPnL >= 0 ? '#26a69a' : '#ef5350'; }
                return (
                  <div key={dateKey} className="cal-day" onClick={() => setSelectedDate(dateKey)} style={{ backgroundColor: bg, border: `2px solid ${borderCol}`, borderRadius: '8px', padding: '10px', cursor: 'pointer', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: '85px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 'bold', color: isSelected ? '#2962ff' : '#8a919e' }}><span>{dayNum}</span>{dayStats && <span style={{ fontSize: '11px', backgroundColor: '#131722', padding: '2px 6px', borderRadius: '4px', color: '#d1d4dc' }}>{dayStats.trades.length}</span>}</div>
                    {dayStats ? (
                      <div>
                        <div style={{ fontSize: '16px', fontWeight: 'bold', color: dayStats.netPnL >= 0 ? '#26a69a' : '#ef5350' }}>{dayStats.netPnL >= 0 ? `+$${dayStats.netPnL}` : `-$${Math.abs(dayStats.netPnL)}`}</div>
                        <div style={{ fontSize: '11px', color: '#8a919e', marginTop: '2px' }}>WR: {Math.round((dayStats.wins / dayStats.trades.length) * 100)}%</div>
                      </div>
                    ) : <div style={{ fontSize: '11px', color: '#434651' }}>No trades</div>}
                  </div>
                );
              })}
            </div>
          </div>
          <div style={{ flex: 3.5, backgroundColor: '#1e222d', padding: '24px', display: 'flex', flexDirection: 'column', gap: '16px', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #2b2b43', paddingBottom: '14px' }}>
              <div><div style={{ fontSize: '11px', color: '#8a919e' }}>SELECTED DATE</div><div style={{ fontSize: '20px', fontWeight: 'bold', color: '#fff' }}>{selectedDate}</div></div>
              <div style={{ textAlign: 'right' }}><div style={{ fontSize: '11px', color: '#8a919e' }}>DAILY P&L</div><div style={{ fontSize: '20px', fontWeight: 'bold', color: selectedDayData.netPnL >= 0 ? '#26a69a' : '#ef5350' }}>{selectedDayData.netPnL >= 0 ? `+$${selectedDayData.netPnL}` : `-$${Math.abs(selectedDayData.netPnL)}`}</div></div>
            </div>
            <button onClick={() => jumpToDateKey(selectedDate)} style={{ backgroundColor: '#2962ff', color: '#fff', border: 'none', padding: '10px', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold', fontSize: '12px' }}>⏪ Jump Chart to {selectedDate}</button>
            {selectedDayData.trades.map((t) => (
              <div key={t.id} className="trade-card" style={{ backgroundColor: '#131722', padding: '14px', borderRadius: '8px', borderLeft: `4px solid ${t.pnl >= 0 ? '#26a69a' : '#ef5350'}`, display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}><strong style={{ color: t.type === 'LONG' ? '#26a69a' : '#ef5350' }}>{t.type} • {t.reason}</strong><strong style={{ color: t.pnl >= 0 ? '#26a69a' : '#ef5350' }}>{t.pnl >= 0 ? `+$${t.pnl}` : `-$${Math.abs(t.pnl)}`} ({t.rr}R)</strong></div>
                <button onClick={() => jumpToTradeTime(t.entryTime)} style={{ backgroundColor: '#2b2b43', color: '#fff', border: 'none', padding: '6px 10px', borderRadius: '4px', cursor: 'pointer', fontSize: '11px', fontWeight: 'bold', alignSelf: 'flex-start' }}>⏪ Rewind Chart</button>
                <textarea rows={3} placeholder="Notes..." value={t.notes || ''} onChange={(e) => updateTradeNote(t.id, e.target.value)} style={{ width: '100%', backgroundColor: '#1e222d', color: '#fff', border: '1px solid #2b2b43', borderRadius: '6px', padding: '8px', fontSize: '12px', boxSizing: 'border-box' }} />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* WINDOW 3: ANALYTICS */}
      {activeTab === 'analytics' && (
        <div className="view-fade" style={{ padding: '24px', color: '#d1d4dc', height: 'calc(100vh - 56px)', overflowY: 'auto', boxSizing: 'border-box' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '16px', marginBottom: '24px' }}>
            <div className="stat-card" style={{ backgroundColor: '#1e222d', padding: '18px', borderRadius: '8px', border: '1px solid #2b2b43' }}><div style={{ fontSize: '12px', color: '#8a919e' }}>NET PROFIT</div><div style={{ fontSize: '26px', fontWeight: 'bold', color: balance - 10000 >= 0 ? '#26a69a' : '#ef5350', marginTop: '6px' }}>{balance - 10000 >= 0 ? `+$${(balance - 10000).toFixed(2)}` : `-$${Math.abs(balance - 10000).toFixed(2)}`}</div></div>
            <div className="stat-card" style={{ backgroundColor: '#1e222d', padding: '18px', borderRadius: '8px', border: '1px solid #2b2b43' }}><div style={{ fontSize: '12px', color: '#8a919e' }}>WIN RATE</div><div style={{ fontSize: '26px', fontWeight: 'bold', color: '#fff', marginTop: '6px' }}>{winRate}%</div></div>
            <div className="stat-card" style={{ backgroundColor: '#1e222d', padding: '18px', borderRadius: '8px', border: '1px solid #2b2b43' }}><div style={{ fontSize: '12px', color: '#8a919e' }}>PROFIT FACTOR</div><div style={{ fontSize: '26px', fontWeight: 'bold', color: '#2962ff', marginTop: '6px' }}>{profitFactor}</div></div>
            <div className="stat-card" style={{ backgroundColor: '#1e222d', padding: '18px', borderRadius: '8px', border: '1px solid #2b2b43' }}><div style={{ fontSize: '12px', color: '#8a919e' }}>MAX DRAWDOWN</div><div style={{ fontSize: '26px', fontWeight: 'bold', color: '#ef5350', marginTop: '6px' }}>${maxDD.toFixed(2)}</div></div>
          </div>
          <div style={{ backgroundColor: '#1e222d', padding: '20px', borderRadius: '8px', border: '1px solid #2b2b43', marginBottom: '24px' }}>
            <div style={{ fontSize: '14px', fontWeight: 'bold', marginBottom: '12px', color: '#fff' }}>📈 Account Equity Curve</div>
            <div ref={equityContainerRef} style={{ width: '100%', height: '280px' }} />
          </div>
          <div style={{ backgroundColor: '#1e222d', padding: '20px', borderRadius: '8px', border: '1px solid #2b2b43', marginBottom: '24px' }}>
            <div style={{ fontSize: '14px', fontWeight: 'bold', marginBottom: '12px', color: '#fff' }}>🕐 Performance by Session</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '16px' }}>
              {sessionNames.map((sessionName) => {
                const s = getSessionStats(sessionName);
                return (
                  <div key={sessionName} style={{ backgroundColor: '#131722', padding: '14px', borderRadius: '6px', border: '1px solid #2b2b43' }}>
                    <div style={{ fontSize: '11px', color: '#8a919e' }}>{sessionName.toUpperCase()}</div>
                    <div style={{ fontSize: '20px', fontWeight: 'bold', marginTop: '6px', color: s.net >= 0 ? '#26a69a' : '#ef5350' }}>{s.net >= 0 ? `+$${s.net}` : `-$${Math.abs(s.net)}`}</div>
                    <div style={{ fontSize: '11px', color: '#8a919e', marginTop: '4px' }}>{s.count} trades • {s.wr}% WR</div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;