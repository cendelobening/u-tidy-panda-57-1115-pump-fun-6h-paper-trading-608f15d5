// Pump.fun 6H paper-trading bot (agent-fun/replay/v2), original implementation.
//
// Idea: on pump.fun bonding curves most coins die, but the ones that attract
// a second wave of buyers early tend to run hard for a few minutes. So this
// bot buys only young coins that already show confirmed demand (real SOL
// reserve built up, price well above the create price, net buy flow over the
// last ~200 slots), sizes small relative to the curve, pyramids once into
// positions that keep working, and exits with a hard stop, a trailing stop
// once a position is up, a stale/time stop, and a reserve-collapse stop.
// Fees are ~1.25% per side, so it never churns: one entry per mint, holds
// are measured in hundreds of slots, and every exit is for the full position.
//
// Deterministic: no clock, no randomness, no network; ties break by mint id.

const LAMPORTS = 1_000_000_000;

// ---- strategy parameters (SOL / slots / ratios) ----
const MIN_REAL_RESERVE = 2; // SOL of real reserve before a coin is buyable
const MAX_REAL_RESERVE = 6; // beyond this the move is usually over
const MIN_AGE_SLOTS = 0;
const MAX_AGE_SLOTS = 900; // ~6 minutes: only young coins
const MIN_PRICE_RATIO = 1.05; // vs create price: some demand, still cheap
const MAX_PRICE_RATIO = 2.0; // not already vertical
const FLOW_WINDOW = 150; // slots of flow history for entry confirmation
const MIN_NET_FLOW = -0.2; // do not chase strong flow: it marks the top
const MIN_FLOW_BUYS = 1; // distinct buy prints inside the window
const MAX_SELL_SHARE = 0.8; // sell SOL / buy SOL inside the window
const MAX_PEAK_DRAWDOWN = 0.15; // price already dumped from its peak: skip
const BASE_SIZE = 0.06; // SOL target per fresh entry: fees punish churn
const ENTRY_COOLDOWN = 900; // slots between fresh entries: pace the book
const RESERVE_FRACTION = 0.009; // stay under the 1%-of-reserve order cap
const MIN_ORDER = 0.015; // SOL; guardrail round trips need >= 0.01
const STOP_LOSS = -0.08; // dumps gap fast: cut early, re-entry is cheap
const TRAIL_ARM = 0.12; // peak gain that arms the trailing stop
const TRAIL_GIVEBACK = 0.15; // sell when price falls this far below the peak
const TAKE_PROFIT = 0.8; // +80%: bank it, curves rarely sustain more
const MAX_HOLD_SLOTS = 300; // ~2 minutes: momentum here decays in minutes
const STALE_SLOTS = 300; // no trade on the mint for this long: leave
const PYRAMID_GAIN = 0.2; // add only to positions already working
const PYRAMID_COOLDOWN = 200;
const MAX_POSITION_COST = 0.18; // SOL total cost per mint
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1500;

interface FlowPrint {
  slot: number;
  sol: number;
  buy: boolean;
}

interface Curve {
  mint: string;
  createdSlot: number;
  createPrice: number;
  price: number;
  realReserve: number; // SOL
  peakPrice: number;
  lastTradeSlot: number;
  complete: boolean;
  flow: FlowPrint[];
  tradedBefore: boolean;
  entrySlot: number;
  entryReserve: number;
  peakSinceEntry: number;
  lastAddSlot: number;
}

interface Holding {
  tokens: bigint;
  cost: bigint;
}

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const pending = new Map<string, { mint: string; side: string }>();
let maxPositions = 5;
let maxOrdersPerBatch = 16;
let orderSeq = 0;
let cashLamports = 0n;
let lastEntrySlot = -1_000_000;

function newCurve(mint: string, slot: number): Curve {
  const c: Curve = {
    mint,
    createdSlot: slot,
    createPrice: 0,
    price: 0,
    realReserve: 0,
    peakPrice: 0,
    lastTradeSlot: slot,
    complete: false,
    flow: [],
    tradedBefore: false,
    entrySlot: -1,
    entryReserve: 0,
    peakSinceEntry: 0,
    lastAddSlot: -1_000_000,
  };
  curves.set(mint, c);
  return c;
}

function priceOf(virtualQuote: string, virtualToken: string): number {
  const vt = Number(BigInt(virtualToken));
  if (vt <= 0) return 0;
  return Number(BigInt(virtualQuote)) / vt;
}

function applyEvent(e: any): void {
  if (e.event === "CreateEvent") {
    const c = curves.get(e.mint) ?? newCurve(e.mint, e.slot);
    c.createdSlot = e.slot;
    c.createPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
    c.price = c.createPrice;
    c.peakPrice = c.price;
    c.lastTradeSlot = e.slot;
  } else if (e.event === "TradeEvent") {
    const c = curves.get(e.mint) ?? newCurve(e.mint, e.slot);
    c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
    c.realReserve = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
    if (c.createPrice <= 0) c.createPrice = c.price;
    if (c.price > c.peakPrice) c.peakPrice = c.price;
    if (holdings.has(e.mint) && c.price > c.peakSinceEntry) c.peakSinceEntry = c.price;
    c.lastTradeSlot = e.slot;
    c.flow.push({ slot: e.slot, sol: Number(BigInt(e.sol_amount)) / LAMPORTS, buy: e.is_buy });
    while (c.flow.length > 0 && c.flow[0].slot < e.slot - FLOW_WINDOW) c.flow.shift();
  } else if (e.event === "CompleteEvent") {
    const c = curves.get(e.mint) ?? newCurve(e.mint, e.slot);
    c.complete = true;
  }
}

function applyMark(m: any): void {
  const c = curves.get(m.mint) ?? newCurve(m.mint, m.slot);
  if (m.slot < c.lastTradeSlot) return;
  c.price = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
  c.realReserve = Number(BigInt(m.real_quote_reserves)) / LAMPORTS;
  if (c.price > c.peakPrice) c.peakPrice = c.price;
  if (holdings.has(m.mint) && c.price > c.peakSinceEntry) c.peakSinceEntry = c.price;
}

function flowStats(c: Curve): { net: number; buySol: number; sellSol: number; buys: number } {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  for (const f of c.flow) {
    if (f.buy) {
      buySol += f.sol;
      buys++;
    } else {
      sellSol += f.sol;
    }
  }
  return { net: buySol - sellSol, buySol, sellSol, buys };
}

function pendingSide(mint: string, side: string): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

function committedCount(): number {
  const mints = new Set<string>(holdings.keys());
  for (const p of pending.values()) if (p.side === "buy") mints.add(p.mint);
  return mints.size;
}

function buyOrder(mint: string, sol: number): any {
  orderSeq++;
  const lamports = BigInt(Math.floor(sol * LAMPORTS));
  pending.set(`o${orderSeq}`, { mint, side: "buy" });
  return {
    side: "buy",
    client_id: `o${orderSeq}`,
    mint,
    quote_lamports: lamports.toString(),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

function sellOrder(mint: string, tokens: bigint): any {
  orderSeq++;
  pending.set(`o${orderSeq}`, { mint, side: "sell" });
  return {
    side: "sell",
    client_id: `o${orderSeq}`,
    mint,
    token_amount: tokens.toString(),
    max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

// Decide the orders for one batch: exits first, then pyramids, then entries.
function decide(slot: number, touched: Set<string>): any[] {
  const orders: any[] = [];

  // ---- exits ----
  for (const [mint, h] of [...holdings.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (orders.length >= maxOrdersPerBatch) break;
    const c = curves.get(mint);
    if (!c || c.complete || pendingSide(mint, "sell")) continue;
    const entryPrice = h.tokens > 0n ? Number(h.cost) / Number(h.tokens) : 0;
    if (entryPrice <= 0 || c.price <= 0) continue;
    const pnl = c.price / entryPrice - 1;
    const peakPnl = c.peakSinceEntry > 0 ? c.peakSinceEntry / entryPrice - 1 : pnl;
    const heldSlots = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
    const stale = slot - c.lastTradeSlot >= STALE_SLOTS;
    const reserveGone = c.entryReserve > 0 && c.realReserve < 0.35 * c.entryReserve;
    const trailing = peakPnl >= TRAIL_ARM && c.price <= c.peakSinceEntry * (1 - TRAIL_GIVEBACK);
    if (
      pnl <= STOP_LOSS ||
      pnl >= TAKE_PROFIT ||
      trailing ||
      heldSlots >= MAX_HOLD_SLOTS ||
      stale ||
      reserveGone
    ) {
      orders.push(sellOrder(mint, h.tokens));
    }
  }

  // ---- pyramids into working positions ----
  for (const [mint, h] of [...holdings.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (orders.length >= maxOrdersPerBatch) break;
    const c = curves.get(mint);
    if (!c || c.complete || pendingSide(mint, "buy") || pendingSide(mint, "sell")) continue;
    const entryPrice = h.tokens > 0n ? Number(h.cost) / Number(h.tokens) : 0;
    if (entryPrice <= 0 || c.price <= 0) continue;
    const pnl = c.price / entryPrice - 1;
    const costSol = Number(h.cost) / LAMPORTS;
    if (pnl < PYRAMID_GAIN || costSol >= MAX_POSITION_COST) continue;
    if (slot - c.lastAddSlot < PYRAMID_COOLDOWN) continue;
    if (slot - c.lastTradeSlot > 30) continue; // only while it is actively trading
    const size = Math.min(BASE_SIZE, RESERVE_FRACTION * c.realReserve, MAX_POSITION_COST - costSol);
    if (size < MIN_ORDER) continue;
    if (BigInt(Math.floor(size * LAMPORTS)) > cashLamports / 2n) continue;
    c.lastAddSlot = slot;
    orders.push(buyOrder(mint, size));
  }

  // ---- fresh entries, best confirmed flow first ----
  const candidates: { c: Curve; score: number }[] = [];
  for (const mint of touched) {
    const c = curves.get(mint);
    if (!c || c.complete || c.tradedBefore) continue;
    if (holdings.has(mint) || pendingSide(mint, "buy")) continue;
    const age = slot - c.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (c.realReserve < MIN_REAL_RESERVE || c.realReserve > MAX_REAL_RESERVE) continue;
    if (c.createPrice <= 0 || c.price <= 0) continue;
    const ratio = c.price / c.createPrice;
    if (ratio < MIN_PRICE_RATIO || ratio > MAX_PRICE_RATIO) continue;
    if (c.peakPrice > 0 && c.price < c.peakPrice * (1 - MAX_PEAK_DRAWDOWN)) continue;
    const f = flowStats(c);
    if (f.net < MIN_NET_FLOW || f.buys < MIN_FLOW_BUYS) continue;
    if (f.buySol > 0 && f.sellSol > MAX_SELL_SHARE * f.buySol) continue;
    // Cheapest first: strong recent flow marks local tops on these curves,
    // so rank by low price ratio and modest flow instead of chasing heat.
    const score = -ratio - 0.1 * f.net + 0.02 * c.realReserve;
    candidates.push({ c, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
  for (const { c } of candidates) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (committedCount() >= maxPositions) break;
    if (slot - lastEntrySlot < ENTRY_COOLDOWN) break; // one fresh idea at a time
    const size = Math.min(BASE_SIZE, RESERVE_FRACTION * c.realReserve);
    if (size < MIN_ORDER) continue;
    if (BigInt(Math.floor(size * LAMPORTS)) > cashLamports / 2n) continue;
    c.tradedBefore = true;
    lastEntrySlot = slot;
    c.entrySlot = slot;
    c.entryReserve = c.realReserve;
    c.peakSinceEntry = c.price;
    c.lastAddSlot = slot;
    orders.push(buyOrder(c.mint, size));
  }
  return orders;
}

function applyBatch(batch: any): any[] {
  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    const c = curves.get(f.mint);
    if (c && f.status === "filled" && f.side === "buy") {
      c.tradedBefore = true;
      if (c.entrySlot < 0) c.entrySlot = batch.slot;
      if (c.peakSinceEntry < c.price) c.peakSinceEntry = c.price;
    }
  }
  cashLamports = BigInt(batch.account.cash_lamports);
  holdings.clear();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) holdings.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }
  for (const m of batch.marks ?? []) applyMark(m);
  const touched = new Set<string>();
  for (const e of batch.events ?? []) {
    applyEvent(e);
    if (e.event === "TradeEvent") touched.add(e.mint);
  }
  return decide(batch.slot, touched);
}

// ---- wire loop: hello, then one reply per batch echoing its seq ----
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      maxPositions = msg.caps?.max_open_positions ?? maxPositions;
      maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
      cashLamports = BigInt(msg.capital.lamports);
    } else if (msg.type === "batch") {
      const orders = applyBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
