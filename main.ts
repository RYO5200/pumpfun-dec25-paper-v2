// Paper-only pump.fun replay strategy.
//
// Reads the replay harness protocol on stdin: a hello line, then batch lines
// (each with a slot, events, marks, fills and the account), and answers
// every batch with one reply line holding orders. No network, no real
// funds: this only ever trades inside the make.fun replay.
//
// Idea, from studying the practice window and backtesting against it:
// chasing buy flow in coins that are already minutes old loses steadily
// after the curve fees and the two-slot fill latency. The one signal that
// held up was at birth: a coin whose creation slot already carries a
// bundle of buys from several distinct buyers, putting real SOL into the
// curve immediately. Those launches have a long right tail, so the bot
// buys only that first-slot signal, once per coin, with a tight slippage
// cap so a fill that already ran away is rejected for free instead of
// chased. Exits are deliberately wide (a deep stop and a trailing stop
// that only arms after a large gain), because tight exits kept selling
// the tail that pays for all the dead launches.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// Entry signal: net buy flow over a trailing slot window.
const FLOW_WINDOW_SLOTS = 150;
const MIN_NET_BUY_LAMPORTS = 1_500_000_000; // 1.5 SOL net buys in window
const MIN_BUYS_IN_WINDOW = 5;
const MIN_DISTINCT_BUYERS = 4;
const MIN_REAL_RESERVE = 12 * LAMPORTS; // launch bundle already put SOL in
const MAX_REAL_RESERVE = 80 * LAMPORTS; // stay clear of graduation
const MAX_AGE_SLOTS = 0; // only the creation slot itself
const ORDER_BPS_OF_REAL_RESERVE = 95; // harness cap is 100 bps; stay under
const MIN_ORDER_LAMPORTS = 20_000_000; // 0.02 SOL, above round-trip bar
const MAX_ORDER_LAMPORTS = 900_000_000; // never concentrate over 0.9 SOL

// Exit rules: wide, to keep the right tail.
const STOP_LOSS = -0.5; // only abandon a launch that truly collapsed
const TRAIL_ARM_GAIN = 0.75; // trailing stop arms at +75% peak
const TRAIL_DRAWDOWN = 0.35; // sell if price falls 35% off peak
const MAX_HOLD_SLOTS = 4500; // time stop, frees the slot for new launches

const BUY_SLIPPAGE_BPS = 100; // reject fills that already ran >1% away
const SELL_SLIPPAGE_BPS = 3000;

class Coin {
  flow = []; // [slot, signedLamports, isBuy, user], oldest first
  flowHead = 0;
  net = 0;
  buys = 0;
  sells = 0;
  buyers = new Map();
  price = 0; // lamports per token unit, from reserves
  realReserve = 0;
  createdSlot = 0;
  knownCreate = false; // true once a CreateEvent for this mint was seen
  complete = false;

  constructor(slot) {
    this.createdSlot = slot;
  }

  addTrade(slot, isBuy, solAmount, user) {
    const signed = isBuy ? solAmount : -solAmount;
    this.flow.push([slot, signed, isBuy, user]);
    this.net += signed;
    if (isBuy) {
      this.buys += 1;
      this.buyers.set(user, (this.buyers.get(user) || 0) + 1);
    } else {
      this.sells += 1;
    }
    this.prune(slot);
  }

  prune(slot) {
    const cutoff = slot - FLOW_WINDOW_SLOTS;
    while (
      this.flowHead < this.flow.length &&
      this.flow[this.flowHead][0] < cutoff
    ) {
      const [, signed, isBuy, user] = this.flow[this.flowHead];
      this.flowHead += 1;
      this.net -= signed;
      if (isBuy) {
        this.buys -= 1;
        const left = (this.buyers.get(user) || 0) - 1;
        if (left > 0) this.buyers.set(user, left);
        else this.buyers.delete(user);
      } else {
        this.sells -= 1;
      }
    }
    if (this.flowHead > 1024) {
      this.flow = this.flow.slice(this.flowHead);
      this.flowHead = 0;
    }
  }
}

class Bot {
  coins = new Map();
  positions = new Map(); // mint -> {entryPrice, peak, sinceSlot, tokens}
  pending = new Map(); // mint -> [side, slot]
  traded = new Set(); // mints already bought once; never re-enter
  lastExitSlot = new Map();
  counter = 0;
  maxPositions = 5;
  cash = 0;

  nextId(tag) {
    this.counter += 1;
    return `${tag}-${this.counter}`;
  }

  onHello(msg) {
    const caps = msg.caps || {};
    this.maxPositions = Number(caps.max_open_positions || 5);
    this.cash = Number((msg.capital || {}).lamports || 0);
  }

  coin(mint, slot) {
    let c = this.coins.get(mint);
    if (!c) {
      c = new Coin(slot);
      this.coins.set(mint, c);
    }
    return c;
  }

  onBatch(msg) {
    const slot = Number(msg.slot);
    for (const fill of msg.fills || []) this.onFill(fill, slot);
    const account = msg.account || {};
    this.cash = Number(account.cash_lamports || 0);
    const held = new Map();
    for (const pos of account.positions || []) held.set(pos.mint, pos);

    for (const mint of [...this.positions.keys()]) {
      if (!held.has(mint) && !this.pending.has(mint)) {
        this.positions.delete(mint);
        this.lastExitSlot.set(mint, slot);
      }
    }
    for (const [mint, pos] of held) {
      const tokens = Number(pos.token_amount);
      const cost = Number(pos.cost_lamports);
      let entry = this.positions.get(mint);
      if (!entry) {
        const px = tokens ? cost / tokens : 0;
        entry = { entryPrice: px, peak: px, sinceSlot: slot, tokens };
        this.positions.set(mint, entry);
      }
      entry.tokens = tokens;
      if (tokens && cost) entry.entryPrice = cost / tokens;
    }

    const touched = new Set();
    for (const event of msg.events || []) {
      this.onEvent(event, slot);
      if (event.mint) touched.add(event.mint);
    }
    for (const mark of msg.marks || []) {
      const c = this.coin(mark.mint, slot);
      const vt = Number(mark.virtual_token_reserves);
      const vq = Number(mark.virtual_quote_reserves);
      if (vt > 0) c.price = vq / vt;
      c.realReserve = Number(mark.real_quote_reserves);
      touched.add(mark.mint);
    }

    const orders = [
      ...this.exitOrders(slot, held),
      ...this.entryOrders(slot, held, touched),
    ];
    return { type: "reply", seq: msg.seq, orders: orders.slice(0, 16) };
  }

  onFill(fill, slot) {
    const pending = this.pending.get(fill.mint);
    if (pending && pending[0] === fill.side) this.pending.delete(fill.mint);
    if (fill.status !== "filled") return;
    if (fill.side === "buy") {
      const tokens = Number(fill.token_amount);
      const quote = Number(fill.quote_lamports);
      if (tokens > 0) {
        const price = quote / tokens;
        this.traded.add(fill.mint);
        this.positions.set(fill.mint, {
          entryPrice: price,
          peak: price,
          sinceSlot: slot,
          tokens,
        });
      }
    } else {
      this.positions.delete(fill.mint);
      this.lastExitSlot.set(fill.mint, slot);
    }
  }

  onEvent(event, slot) {
    const mint = event.mint;
    if (!mint) return;
    const evSlot = Number(event.slot || slot);
    const c = this.coin(mint, evSlot);
    if (event.event === "CreateEvent") {
      c.createdSlot = evSlot;
      c.knownCreate = true;
      const vt = Number(event.virtual_token_reserves || 0);
      const vs = Number(event.virtual_sol_reserves || 0);
      if (vt > 0 && vs > 0) c.price = vs / vt;
    } else if (event.event === "CompleteEvent") {
      c.complete = true;
    } else if (event.event === "TradeEvent") {
      const vt = Number(event.virtual_token_reserves);
      const vs = Number(event.virtual_sol_reserves);
      if (vt > 0) c.price = vs / vt;
      c.realReserve = Number(event.real_sol_reserves);
      c.addTrade(
        evSlot,
        Boolean(event.is_buy),
        Number(event.sol_amount),
        event.user || "",
      );
    }
  }

  exitOrders(slot, held) {
    const orders = [];
    for (const [mint, pos] of this.positions) {
      if (this.pending.has(mint) || !held.has(mint)) continue;
      const c = this.coins.get(mint);
      if (!c || c.price <= 0 || pos.entryPrice <= 0) continue;
      pos.peak = Math.max(pos.peak, c.price);
      const gain = c.price / pos.entryPrice - 1;
      const peakGain = pos.peak / pos.entryPrice - 1;
      const offPeak = pos.peak > 0 ? c.price / pos.peak - 1 : 0;
      let reason = null;
      if (c.complete) reason = "complete";
      else if (gain <= STOP_LOSS) reason = "stop";
      else if (peakGain >= TRAIL_ARM_GAIN && offPeak <= -TRAIL_DRAWDOWN)
        reason = "trail";
      else if (slot - pos.sinceSlot >= MAX_HOLD_SLOTS) reason = "time";
      if (reason) {
        orders.push({
          side: "sell",
          client_id: this.nextId("s" + reason),
          mint,
          token_amount: String(Math.floor(pos.tokens)),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        this.pending.set(mint, ["sell", slot]);
      }
    }
    return orders;
  }

  entryOrders(slot, held, touched) {
    const orders = [];
    let openCount =
      held.size +
      [...this.pending.values()].filter(([side]) => side === "buy").length;
    if (openCount >= this.maxPositions) return orders;
    // Only coins this batch touched can have a fresh signal; scanning every
    // coin ever seen on every batch is far too slow over a full window.
    const candidates = [];
    for (const mint of touched) {
      const c = this.coins.get(mint);
      if (!c) continue;
      if (held.has(mint) || this.pending.has(mint) || c.complete) continue;
      if (this.traded.has(mint)) continue;
      if (!c.knownCreate || slot - c.createdSlot > MAX_AGE_SLOTS) continue;
      c.prune(slot);
      if (c.net < MIN_NET_BUY_LAMPORTS) continue;
      if (c.buys < MIN_BUYS_IN_WINDOW || c.buyers.size < MIN_DISTINCT_BUYERS)
        continue;
      if (c.sells > c.buys) continue;
      if (c.realReserve < MIN_REAL_RESERVE || c.realReserve > MAX_REAL_RESERVE)
        continue;
      // Rank by flow strength relative to curve size, then reserve size
      // (a bigger reserve lets the order cap deploy more SOL).
      const score =
        c.net / Math.max(c.realReserve, 1) + c.realReserve / (100 * LAMPORTS);
      candidates.push([score, mint, c]);
    }
    candidates.sort((a, b) => b[0] - a[0]);
    for (const [, mint, c] of candidates) {
      if (openCount >= this.maxPositions) break;
      let size = Math.floor(
        (c.realReserve * ORDER_BPS_OF_REAL_RESERVE) / 10_000,
      );
      size = Math.min(size, MAX_ORDER_LAMPORTS, Math.floor(this.cash / 4));
      if (size < MIN_ORDER_LAMPORTS) continue;
      orders.push({
        side: "buy",
        client_id: this.nextId("buy"),
        mint,
        quote_lamports: String(size),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.pending.set(mint, ["buy", slot]);
      openCount += 1;
    }
    return orders;
  }
}

const bot = new Bot();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    bot.onHello(msg);
  } else if (msg.type === "batch") {
    process.stdout.write(JSON.stringify(bot.onBatch(msg)) + "\n");
  } else if (msg.type === "done") {
    rl.close();
  }
});
