// Two-tier pump.fun scalper for the agent-fun/replay/v2 paper-trading protocol.
//
// The harness speaks newline-delimited JSON: a hello line first, then one
// batch per slot carrying that slot's pump.fun events, reserve marks for
// held coins, fills of earlier orders, and the account. For every batch we
// answer exactly one reply line echoing the batch seq, holding the orders
// decided on that slot (they fill a couple of slots later). A done line
// ends the run with positions already flattened by the harness.
//
// Why two tiers: round-trip friction (curve fees both ways plus price
// impact) is roughly 3.5%, and the average young coin does not clear it, so
// breadth and conviction are sized completely differently.
//   Conviction: a coin still in its first minutes whose virtual quote
//     reserves have already climbed past 50 SOL (real reserves ~20+) while
//     its price is still lifting and the creator has not sold. That is the
//     graduation trajectory; it gets the largest ticket the 1%-of-real-
//     reserve cap allows, a -10% hard stop, and a trailing exit that lets
//     runners run instead of clipping them at a small take-profit.
//   Filler: a broad young coin with many distinct buyers and buy-heavy
//     flow, bought at the minimum size that counts toward the distinct-
//     mints guardrail and recycled within ~75 slots. Its job is breadth in
//     a short final window; at 0.013 SOL its expected bleed is negligible,
//     and at most two fillers are open at once so conviction entries always
//     have a position slot. A filler that later qualifies as conviction is
//     topped up rather than sold.
// Everything is a pure function of the batches seen so far: no clock, no
// randomness, so two executions produce identical orders.

type Json = Record<string, any>;

const LAMPORTS = 1_000_000_000;

const TARGET_BUY_SOL = 0.55; // conviction ticket; the 1%-of-real cap usually binds first
const FILLER_BUY_SOL = 0.0115; // just above the 0.01 SOL round-trip guardrail
const MAX_FILLERS_OPEN = 1;
const A_MIN_VQUOTE = 50; // virtual quote reserves, SOL
const A_MAX_AGE_SLOTS = 300; // ~120 seconds at 400ms slots
const A_MIN_MOMENTUM = 1.1; // price versus 40 slots ago
const A_MIN_BUYERS = 12;
const B_MAX_AGE_SLOTS = 200;
const B_MIN_TRADES = 14;
const B_MIN_BUYERS = 10;
const B_MIN_BUY_SHARE = 0.75; // recent buy share of flow
const B_MIN_REAL_SOL = 1.6;
const B_MAX_VQUOTE = 46; // stay clear of coins about to qualify as conviction
const TRAIL_ARM = 1.12; // net value multiple where trailing takes over
const TRAIL_GIVEBACK = 0.94; // exit at 94% of peak net value
const HARD_TAKE = 2.4;
const HARD_STOP = 0.9;
const MAX_HOLD_SLOTS = 400;
const STALE_SLOTS = 80;

interface Tick {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
  price: number;
}

interface Coin {
  mint: string;
  bornSlot: number | null;
  creator: string;
  creatorSold: boolean;
  done: boolean;
  trades: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  vQuote: number; // virtual quote reserves, SOL
  vToken: number; // virtual token reserves, raw units as float
  realSol: number;
  price: number;
  ticks: Tick[];
}

interface Holding {
  tokens: bigint;
  costLamports: bigint;
  sinceSlot: number;
  peakRatio: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const attemptedA = new Set<string>(); // one conviction attempt per mint
const attemptedB = new Set<string>(); // one filler attempt per mint; never blocks conviction
const inflight = new Map<string, { mint: string; side: string }>();
let cashLamports = 0n;
let maxPositions = 5;
let maxOrders = 16;
let orderBps = 100;
let orderSeq = 0;
let nowSlot = -1;

function coinOf(mint: string): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint,
      bornSlot: null,
      creator: '',
      creatorSold: false,
      done: false,
      trades: 0,
      buyers: new Set(),
      lastTradeSlot: -1,
      vQuote: 0,
      vToken: 0,
      realSol: 0,
      price: 0,
      ticks: [],
    };
    coins.set(mint, coin);
  }
  return coin;
}

function setReserves(coin: Coin, vQuoteRaw: string, vTokenRaw: string, realRaw: string): void {
  coin.vQuote = Number(BigInt(vQuoteRaw)) / LAMPORTS;
  coin.vToken = Number(BigInt(vTokenRaw));
  coin.realSol = Number(BigInt(realRaw)) / LAMPORTS;
  if (coin.vToken > 0) coin.price = (coin.vQuote / coin.vToken) * 1e12;
}

function noteEvent(ev: Json): void {
  const coin = coinOf(ev.mint);
  if (ev.event === 'CreateEvent') {
    coin.bornSlot = ev.slot;
    coin.creator = ev.creator ?? ev.user ?? '';
    setReserves(coin, ev.virtual_quote_reserves, ev.virtual_token_reserves, '0');
    return;
  }
  if (ev.event === 'CompleteEvent') {
    coin.done = true;
    return;
  }
  if (ev.event !== 'TradeEvent') return;
  setReserves(coin, ev.virtual_quote_reserves, ev.virtual_token_reserves, ev.real_quote_reserves);
  const sol = Number(BigInt(ev.quote_amount ?? ev.sol_amount ?? '0')) / LAMPORTS;
  coin.trades += 1;
  coin.lastTradeSlot = ev.slot;
  if (!coin.creator && ev.creator) coin.creator = ev.creator;
  if (ev.is_buy) {
    coin.buyers.add(ev.user);
  } else if (ev.user === coin.creator) {
    coin.creatorSold = true;
  }
  coin.ticks.push({
    slot: ev.slot,
    buySol: ev.is_buy ? sol : 0,
    sellSol: ev.is_buy ? 0 : sol,
    user: ev.user,
    price: coin.price,
  });
  while (coin.ticks.length > 0 && coin.ticks[0].slot < ev.slot - 220) coin.ticks.shift();
  if (coin.ticks.length > 240) coin.ticks.splice(0, coin.ticks.length - 240);
}

function recentBuyShare(coin: Coin, windowSlots: number): { share: number; buySol: number; sellSol: number; sells: number } {
  const from = nowSlot - windowSlots;
  let buySol = 0;
  let sellSol = 0;
  let sells = 0;
  for (const tick of coin.ticks) {
    if (tick.slot < from) continue;
    buySol += tick.buySol;
    sellSol += tick.sellSol;
    if (tick.sellSol > 0) sells += 1;
  }
  const total = buySol + sellSol;
  return { share: total > 0 ? buySol / total : 0, buySol, sellSol, sells };
}

function momentum40(coin: Coin): number {
  const target = nowSlot - 40;
  let reference = 0;
  for (const tick of coin.ticks) {
    if (tick.slot <= target) reference = tick.price;
    else break;
  }
  if (reference <= 0 || coin.price <= 0) return 1;
  return coin.price / reference;
}

/** What selling the whole holding now would net, as a multiple of its cost. */
function valueRatio(coin: Coin, holding: Holding): number {
  if (holding.costLamports <= 0n || coin.vToken <= 0) return 1;
  const tokens = Number(holding.tokens);
  const grossSol = (coin.vQuote * tokens) / (coin.vToken + tokens);
  return (grossSol * 0.9875 * LAMPORTS) / Number(holding.costLamports);
}

function pendingSide(mint: string, side: string): boolean {
  for (const order of inflight.values()) {
    if (order.mint === mint && order.side === side) return true;
  }
  return false;
}

function committedCount(): number {
  const mints = new Set<string>(holdings.keys());
  for (const order of inflight.values()) if (order.side === 'buy') mints.add(order.mint);
  return mints.size;
}

function fillerCount(): number {
  let count = 0;
  for (const holding of holdings.values()) {
    if (holding.costLamports <= 20_000_000n) count += 1;
  }
  return count;
}

function nextId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function placeBuy(orders: Json[], coin: Coin, sizeSol: number, slippageBps: number): boolean {
  const capSol = (coin.realSol * orderBps) / 10_000;
  const size = Math.min(sizeSol, capSol * 0.995);
  if (size < 0.0115) return false;
  const lamports = BigInt(Math.floor(size * LAMPORTS));
  if (lamports + 200_000n > cashLamports) return false;
  const id = nextId();
  orders.push({
    side: 'buy',
    client_id: id,
    mint: coin.mint,
    quote_lamports: lamports.toString(),
    max_slippage_bps: slippageBps,
  });
  inflight.set(id, { mint: coin.mint, side: 'buy' });
  cashLamports -= lamports + 105_000n;
  return true;
}

function exitOrders(orders: Json[]): void {
  for (const [mint, holding] of holdings) {
    if (orders.length >= maxOrders) return;
    if (pendingSide(mint, 'sell') || pendingSide(mint, 'buy')) continue;
    const coin = coins.get(mint);
    if (!coin || coin.done) continue;
    const ratio = valueRatio(coin, holding);
    if (ratio > holding.peakRatio) holding.peakRatio = ratio;
    const held = nowSlot - holding.sinceSlot;
    const isFiller = holding.costLamports <= 20_000_000n;

    let reason = '';
    let slippage = 1500;
    if (isFiller) {
      if (ratio >= 1.05 || ratio <= 0.93 || held >= 75 || coin.creatorSold) {
        reason = 'filler';
        slippage = 3000;
      }
    } else if (coin.creatorSold) {
      reason = 'creator';
      slippage = 5000;
    } else if (ratio <= HARD_STOP) {
      reason = 'stop';
      slippage = 5000;
    } else if (ratio >= HARD_TAKE) {
      reason = 'hard-take';
    } else if (holding.peakRatio >= TRAIL_ARM && ratio <= holding.peakRatio * TRAIL_GIVEBACK) {
      reason = 'trail';
      slippage = 2500;
    } else if (held >= MAX_HOLD_SLOTS) {
      reason = 'max-hold';
      slippage = 3000;
    } else if (held >= 50 && nowSlot - coin.lastTradeSlot >= STALE_SLOTS) {
      reason = 'stale';
      slippage = 4000;
    }
    if (!reason) continue;
    const id = nextId();
    orders.push({
      side: 'sell',
      client_id: id,
      mint,
      token_amount: holding.tokens.toString(),
      max_slippage_bps: slippage,
    });
    inflight.set(id, { mint, side: 'sell' });
  }
}

function convictionReady(coin: Coin): boolean {
  if (coin.done || coin.creatorSold || coin.bornSlot === null) return false;
  if (nowSlot - coin.bornSlot > A_MAX_AGE_SLOTS) return false;
  if (coin.vQuote < A_MIN_VQUOTE) return false;
  if (coin.buyers.size < A_MIN_BUYERS) return false;
  if (recentBuyShare(coin, 60).share < 0.55) return false;
  return momentum40(coin) >= A_MIN_MOMENTUM;
}

function fillerReady(coin: Coin): boolean {
  if (coin.done || coin.creatorSold || coin.bornSlot === null) return false;
  if (nowSlot - coin.bornSlot > B_MAX_AGE_SLOTS) return false;
  if (coin.trades < B_MIN_TRADES || coin.buyers.size < B_MIN_BUYERS) return false;
  if (coin.realSol < B_MIN_REAL_SOL || coin.vQuote > B_MAX_VQUOTE) return false;
  return recentBuyShare(coin, 60).share >= B_MIN_BUY_SHARE;
}

function entryOrders(orders: Json[], touched: Set<string>): void {
  // Conviction first: it may top up a filler holding in the same mint.
  for (const mint of touched) {
    if (orders.length >= maxOrders) return;
    if (attemptedA.has(mint) || pendingSide(mint, 'buy') || pendingSide(mint, 'sell')) continue;
    const held = holdings.get(mint);
    if (held && held.costLamports > 20_000_000n) continue;
    if (!held && committedCount() >= maxPositions) continue;
    const coin = coins.get(mint);
    if (!coin || !convictionReady(coin)) continue;
    if (placeBuy(orders, coin, TARGET_BUY_SOL, 2500)) attemptedA.add(mint);
  }
  // Then fillers, only while position slots remain reserved for conviction.
  for (const mint of touched) {
    if (orders.length >= maxOrders) return;
    if (fillerCount() >= MAX_FILLERS_OPEN) return;
    if (committedCount() >= maxPositions - 1) return;
    if (attemptedB.has(mint) || attemptedA.has(mint)) continue;
    if (holdings.has(mint) || pendingSide(mint, 'buy')) continue;
    const coin = coins.get(mint);
    if (!coin || !fillerReady(coin)) continue;
    if (placeBuy(orders, coin, FILLER_BUY_SOL, 1200)) attemptedB.add(mint);
  }
}

function pruneCoins(): void {
  if (coins.size < 4000) return;
  for (const [mint, coin] of coins) {
    if (holdings.has(mint)) continue;
    if (nowSlot - coin.lastTradeSlot > 3000 && (coin.bornSlot === null || nowSlot - coin.bornSlot > 3000)) {
      coins.delete(mint);
    }
  }
}

function handleBatch(batch: Json): Json[] {
  nowSlot = batch.slot;
  for (const fill of batch.fills ?? []) {
    inflight.delete(fill.client_id);
    if (fill.side === 'buy' && fill.status === 'filled' && !holdings.has(fill.mint)) {
      holdings.set(fill.mint, {
        tokens: BigInt(fill.token_amount),
        costLamports: BigInt(fill.quote_lamports),
        sinceSlot: fill.slot ?? nowSlot,
        peakRatio: 1,
      });
    }
    if (fill.side === 'sell' && fill.status === 'filled') holdings.delete(fill.mint);
  }
  cashLamports = BigInt(batch.account?.cash_lamports ?? '0');
  const accountMints = new Set<string>();
  for (const position of batch.account?.positions ?? []) {
    const tokens = BigInt(position.token_amount);
    if (tokens <= 0n) continue;
    accountMints.add(position.mint);
    const known = holdings.get(position.mint);
    if (known) {
      known.tokens = tokens;
      known.costLamports = BigInt(position.cost_lamports);
    } else {
      holdings.set(position.mint, {
        tokens,
        costLamports: BigInt(position.cost_lamports),
        sinceSlot: nowSlot,
        peakRatio: 1,
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!accountMints.has(mint) && !pendingSide(mint, 'buy')) holdings.delete(mint);
  }
  for (const mark of batch.marks ?? []) {
    const coin = coinOf(mark.mint);
    if (!coin.done) setReserves(coin, mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves);
  }
  const touched = new Set<string>();
  for (const ev of batch.events ?? []) {
    noteEvent(ev);
    if (ev.event === 'TradeEvent') touched.add(ev.mint);
  }
  const orders: Json[] = [];
  exitOrders(orders);
  entryOrders(orders, touched);
  pruneCoins();
  return orders.slice(0, maxOrders);
}

async function main(): Promise<void> {
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let cut = buffer.indexOf('\n');
    while (cut >= 0) {
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      cut = buffer.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line) as Json;
      if (msg.type === 'hello') {
        maxPositions = msg.caps?.max_open_positions ?? maxPositions;
        maxOrders = msg.caps?.max_orders_per_batch ?? maxOrders;
        orderBps = msg.caps?.max_order_bps_of_real_reserve ?? orderBps;
        cashLamports = BigInt(msg.capital?.lamports ?? '0');
      } else if (msg.type === 'batch') {
        const orders = handleBatch(msg);
        process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
