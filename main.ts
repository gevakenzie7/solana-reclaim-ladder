// Washout-Reclaim Ladder — hourly Solana paper bot (bars-replay/v1).
//
// One mechanism, executed deep (playbook sections 93 + 101):
// a dip is never bought on its own. Exposure opens only when the tape
// confirms a reclaim: breadth (tokens up over 24h) sets total exposure
// cash-first, and inside that exposure only tokens already reclaiming
// (positive 12h return, ranked by reclaim strength per unit volatility)
// are held, concentrated on a five-rung ladder capped at 25%.
// Winners are harvested in stages (a third banked at +16%, a third at
// +32%, the runner rides a 10% trail); losers are cut at -9% and never
// averaged down. A 5% equity drawdown brake halves exposure.
// Cold start (the 72h final has no warm-up) holds an 85% equal probe so
// a rising window is not missed while the gate learns, then the gate
// takes over at bar 12. Deterministic: no clock, env or randomness.

import { createInterface } from 'node:readline';

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const SLIP = 1000;
const CADENCE = 12;
const BAND = 0.025;
const CAP = 0.245;
const LADDER = [0.25, 0.22, 0.19, 0.16, 0.13];
const TRAIL = 0.10;
const STOP = 0.09;
const BANK1 = 0.16;
const BANK2 = 0.32;
const COOLDOWN = 18;

const closes = new Map<string, number[]>();
const peaks = new Map<string, number>();
const bankStage = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let symbols: string[] = [];
let warmup = 0;
let peakEq = 0;
let oid = 0;

function ret(sym: string, n: number): number | null {
  const c = closes.get(sym);
  if (!c || c.length <= n) return null;
  return c[c.length - 1] / c[c.length - 1 - n] - 1;
}

function vol(sym: string, n: number): number {
  const c = closes.get(sym);
  if (!c || c.length <= n) return 0.01;
  const rs: number[] = [];
  for (let i = c.length - n; i < c.length; i++) rs.push(c[i] / c[i - 1] - 1);
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - m) ** 2, 0) / rs.length);
  return Math.max(sd, 0.0015);
}

interface Pos { qty: bigint; cost: bigint }

function decide(seq: number, cash: bigint, equity: bigint,
                positions: Map<string, Pos>,
                valueOf: (s: string, q: bigint) => bigint): Order[] {
  const orders: Order[] = [];
  const U = 1e6;
  const eq = Number(equity) / U;
  if (eq <= 0) return orders;
  peakEq = Math.max(peakEq, eq);
  const hist = Math.min(...symbols.map((s) => closes.get(s)?.length ?? 0));
  const cold = hist < 7;
  const n24 = Math.min(24, hist - 1);
  const n12 = Math.min(12, hist - 1);

  // Reclaim score: 12h reclaim first, 24h trend second, vol-scaled.
  const score = new Map<string, number>();
  for (const s of symbols) {
    const r12 = ret(s, n12) ?? 0;
    const r24 = ret(s, n24) ?? r12;
    score.set(s, (1.2 * r12 + 0.6 * r24) / Math.sqrt(vol(s, n24)));
  }
  const ranked = cold ? [...symbols]
    : [...symbols].sort((a, b) => ((score.get(b) ?? 0) - (score.get(a) ?? 0)) || (a < b ? -1 : 1));
  const breadth = cold ? 3 : symbols.filter((s) => (ret(s, n24) ?? -1) > 0).length;

  // Trend gate: breadth sets exposure, cash first; drawdown brake on top.
  let exposure = cold ? 0.85
    : breadth <= 2 ? 0.50 : breadth === 3 ? 0.75 : breadth === 4 ? 0.95
    : 1.0;
  if (eq < peakEq * 0.95) exposure *= 0.5;

  const traded = seq - warmup;
  const sold = new Set<string>();
  const sell = (s: string, qty: bigint) => {
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `o${++oid}`, symbol: s,
                  qty: qty.toString(), max_slippage_bps: SLIP });
    sold.add(s);
  };
  const curVal = (s: string) => {
    const p = positions.get(s);
    return p ? Number(valueOf(s, p.qty)) / U : 0;
  };
  const gainOf = (s: string) => {
    const p = positions.get(s);
    return p && p.cost > 0n ? curVal(s) / (Number(p.cost) / U) - 1 : 0;
  };

  // Exits every bar: hard stop, staged harvest, trail on the runner.
  for (const s of symbols) {
    const p = positions.get(s);
    const c = closes.get(s);
    if (!p || !c || c.length === 0) { peaks.delete(s); bankStage.delete(s); continue; }
    const px = c[c.length - 1];
    peaks.set(s, Math.max(peaks.get(s) ?? px, px));
    const gain = gainOf(s);
    const stage = bankStage.get(s) ?? 0;
    if (gain < -STOP || (stage > 0 && px < (peaks.get(s) ?? px) * (1 - TRAIL))) {
      sell(s, p.qty);
      cooldownUntil.set(s, seq + COOLDOWN);
      peaks.delete(s); bankStage.delete(s);
    } else if (gain > BANK2 && stage < 2) {
      sell(s, p.qty / 2n); bankStage.set(s, 2);
    } else if (gain > BANK1 && stage < 1) {
      sell(s, p.qty / 3n); bankStage.set(s, 1);
    }
  }

  let cashAvail = Number(cash) / U;
  const buy = (s: string, amount: number) => {
    const room = CAP * eq - curVal(s);
    const amt = Math.min(amount, cashAvail * 0.98, room);
    if (amt < 50) return;
    orders.push({ side: 'buy', client_id: `o${++oid}`, symbol: s,
                  notional_quote_units: BigInt(Math.floor(amt * U)).toString(),
                  max_slippage_bps: SLIP });
    cashAvail -= amt;
  };

  // Mid-cycle pyramid: add only to a green leader in a broad tape.
  const leader = ranked[0];
  if (!cold && traded % 6 === 0 && traded % CADENCE !== 0 && breadth >= 4
      && leader && !sold.has(leader) && positions.has(leader)
      && gainOf(leader) > 0.04) {
    buy(leader, 0.05 * eq);
  }

  if (traded % CADENCE !== 0) return orders;

  // Targets: cold = equal probe; else ladder over reclaiming names only.
  const target = new Map<string, number>();
  if (cold) {
    for (const s of symbols) target.set(s, exposure / symbols.length);
  } else {
    const eligible = ranked.filter((s) => (ret(s, n12) ?? -1) > 0 || breadth >= 6);
    const rungs = eligible.slice(0, 5);
    const ladderSum = LADDER.slice(0, rungs.length).reduce((a, b) => a + b, 0);
    rungs.forEach((s, i) => {
      target.set(s, Math.min(CAP, exposure * LADDER[i] / Math.max(ladderSum, 0.95)));
    });
    if (rungs.length === 0 && breadth >= 2) {
      // Guardrail insurance: tiny probe in the least-bad name so the
      // 8-trade minimum still clears in a fully red window.
      target.set(ranked[0], 0.06);
    }
  }

  for (const s of symbols) {
    if (sold.has(s)) continue;
    const tw = target.get(s) ?? 0;
    const cur = curVal(s);
    const diff = eq * tw - cur;
    const p = positions.get(s);
    if (diff < -BAND * eq && p && cur > 0) {
      const frac = Math.min(1, -diff / cur);
      sell(s, BigInt(Math.floor(Number(p.qty) * frac)));
    } else if (diff > BAND * eq) {
      if (!p && (cooldownUntil.get(s) ?? -1) > seq) continue;
      if (p && gainOf(s) < -0.02) continue; // never average a loser down
      buy(s, diff);
    }
  }
  return orders;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let hello: any = null;
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      hello = msg;
      symbols = msg.symbols.map((s: any) => s.symbol);
      warmup = msg.warmup_bars ?? 0;
      for (const s of symbols) closes.set(s, []);
      continue;
    }
    if (msg.type === 'done') break;
    if (msg.type !== 'batch' || !hello) continue;
    const latest = new Map<string, bigint>();
    for (const b of msg.bars) {
      closes.get(b.symbol)?.push(Number(BigInt(b.c)));
      latest.set(b.symbol, BigInt(b.c));
    }
    const longest = Math.max(...symbols.map((s) => closes.get(s)?.length ?? 0));
    for (const s of symbols) {
      const c = closes.get(s)!;
      while (c.length < longest) c.push(c.length ? c[c.length - 1] : 0);
      if (c.length && c[c.length - 1] > 0) latest.set(s, BigInt(Math.round(c[c.length - 1])));
    }
    const positions = new Map<string, Pos>();
    for (const p of msg.account.positions) {
      positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
    }
    const meta = new Map<string, any>(hello.symbols.map((s: any) => [s.symbol, s]));
    const valueOf = (s: string, q: bigint): bigint => {
      const m = meta.get(s); const px = latest.get(s);
      if (!m || px === undefined) return 0n;
      return (q * px * 10n ** BigInt(hello.capital.quote_scale))
        / 10n ** BigInt(m.qty_scale + m.price_scale);
    };
    const warming = warmup > 0 && msg.seq < warmup;
    const orders = warming ? [] : decide(msg.seq, BigInt(msg.account.cash_quote_units),
      BigInt(msg.account.equity_quote_units), positions, valueOf);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
  rl.close();
  process.stdin.destroy();
}

await main();
