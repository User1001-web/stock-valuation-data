// Price history for the whole Tickers list.
//
// Two outputs, because they serve two jobs:
//   data/backtest/prices.csv   daily closes, back-test tickers only (backtest/tickers.txt) - unchanged
//   data/history/monthly.csv   last close of each month, EVERY ticker - feeds the historical multiples
//
// The monthly file is what lets the sheet ask "how does this multiple compare with the company's own
// history?". Daily closes for 440 names would be ~14 MB committed every run; month ends are ~1 MB and
// are plenty for a multiple measured against fiscal years.
//
// Splits are collected for every ticker.
const fs = require('fs');
const path = require('path');

const LIST_URL = (process.env.TICKERS_CSV_URL || '').trim();
const FROM = process.env.PRICES_FROM || '2018-01-01';   // long enough for a 5-year median with room to spare
const EXCH = { DE: '.DE', FR: '.PA', NL: '.AS', CH: '.SW', IT: '.MI', ES: '.MC', SE: '.ST', DK: '.CO', NO: '.OL', FI: '.HE', BE: '.BR', IE: '.IR' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// The same list fetch_sec.js uses, so the two files always describe the same universe.
async function loadTickers() {
  if (/^https:\/\//.test(LIST_URL)) {
    const res = await fetch(LIST_URL, { redirect: 'follow' });
    if (!res.ok) throw new Error(`Could not read the published Tickers CSV (HTTP ${res.status}). Check TICKERS_CSV_URL.`);
    const seen = new Set(), out = [];
    parseCsv(await res.text()).slice(1).forEach(r => {
      const t = String(r[0] || '').trim().toUpperCase();
      if (!t || seen.has(t) || !/^[A-Z0-9.\-]{1,12}$/.test(t)) return;
      seen.add(t);
      out.push({ ticker: t, market: (String(r[2] || '').trim() || 'US').toUpperCase() });
    });
    return out;
  }
  // No published list configured: fall back to the back-test names so the job still does something useful.
  console.log('TICKERS_CSV_URL not set - falling back to backtest/tickers.txt');
  return fs.readFileSync(path.join(__dirname, 'tickers.txt'), 'utf8').split(/\s+/).filter(Boolean)
    .map(t => ({ ticker: t, market: 'US' }));
}

const yahooSymbol = (t, m) => m === 'UK' ? t.replace(/\.$/, '') + '.L' : EXCH[m] ? t + EXCH[m] : t.replace(/\./g, '-');

// Last close of each calendar month, from daily quotes already sorted oldest first.
function monthEnds(quotes) {
  const last = new Map();
  quotes.forEach(q => {
    if (!q.close) return;
    const d = new Date(q.date).toISOString().slice(0, 10);
    last.set(d.slice(0, 7), [d, q.close]);
  });
  return [...last.values()];
}

(async () => {
  const YF = (await import('yahoo-finance2')).default;
  const yf = typeof YF === 'function' ? new YF({ suppressNotices: ['yahooSurvey'] }) : YF;

  const tickers = await loadTickers();
  const daily = new Set(fs.readFileSync(path.join(__dirname, 'tickers.txt'), 'utf8').split(/\s+/).filter(Boolean));
  console.log(`${tickers.length} tickers (${daily.size} of them also kept daily for the back-test)`);

  const px = ['ticker,date,close'], mo = ['ticker,date,close'], sp = ['ticker,date,ratio'];
  let ok = 0, failed = [];
  for (const { ticker, market } of tickers) {
    if (market === 'ETF') continue;
    const sym = yahooSymbol(ticker, market);
    try {
      const c = await yf.chart(sym, { period1: FROM, interval: '1d', events: 'split' });
      const quotes = (c.quotes || []).filter(q => q.close);
      if (!quotes.length) throw new Error('no quotes');
      if (daily.has(ticker)) {
        quotes.forEach(q => px.push([ticker, new Date(q.date).toISOString().slice(0, 10), q.close].join(',')));
      }
      monthEnds(quotes).forEach(([d, close]) => mo.push([ticker, d, close].join(',')));
      ((c.events && c.events.splits) || [])
        .forEach(x => sp.push([ticker, new Date(x.date).toISOString().slice(0, 10), x.numerator / x.denominator].join(',')));
      ok++;
    } catch (e) {
      failed.push(ticker);
      console.log(ticker, 'FAILED', e.message);
    }
    await new Promise(r => setTimeout(r, 300));
  }

  // A run that lost most of the book is a bad run, not a new truth: refuse to overwrite with it.
  // (The same shape of guard the daily refresh needs - a quiet partial failure is worse than a loud one.)
  const wanted = tickers.filter(t => t.market !== 'ETF').length;
  if (ok < wanted * 0.8) throw new Error(`Only ${ok} of ${wanted} tickers returned prices - refusing to write a partial file`);

  fs.mkdirSync('data/backtest', { recursive: true });
  fs.mkdirSync('data/history', { recursive: true });
  fs.writeFileSync('data/backtest/prices.csv', px.join('\n') + '\n');
  fs.writeFileSync('data/history/monthly.csv', mo.join('\n') + '\n');
  fs.writeFileSync('data/backtest/splits.csv', sp.join('\n') + '\n');
  console.log(`${ok} ok, ${failed.length} failed${failed.length ? ': ' + failed.join(' ') : ''}`);
  console.log(`${px.length - 1} daily rows, ${mo.length - 1} monthly rows, ${sp.length - 1} splits`);
})().catch(e => { console.error(e.message); process.exit(1); });
