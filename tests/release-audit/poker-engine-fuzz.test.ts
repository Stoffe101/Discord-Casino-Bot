/**
 * Release audit: Hold'em engine against an independent reference.
 * - Payouts recomputed with a live-player-driven side-pot algorithm (different from potsFor's
 *   all-seat layering + merge), odd chips clockwise from the button.
 * - Every action: chips conserved, the actor is live and funded, action order is clockwise.
 */
import { describe, expect, it } from 'vitest';
import { seededRng } from '../../src/core/random.js';
import { dealPoker, playPoker, pokerActions, type PokerAction, type PokerHand, type PokerPost } from '../../src/games/poker/engine.js';
import { bestHand } from '../../src/games/poker/hand-rank.js';

function referencePayouts(hand: PokerHand): Map<number, number> {
  const seats = [...hand.seats].sort((a, b) => a.seat - b.seat);
  const live = seats.filter((s) => !s.folded);
  const remaining = new Map(seats.map((s) => [s.seat, s.committed - (s.dead ?? 0)]));
  let dead = seats.reduce((sum, s) => sum + (s.dead ?? 0), 0);
  const score = new Map(live.map((s) => [s.seat, live.length > 1 ? bestHand([...hand.board, ...s.cards]).score : 0]));
  const out = new Map<number, number>();
  const clockwise = (list: number[]) => {
    const sorted = [...list].sort((a, b) => a - b);
    return [...sorted.filter((s) => s > hand.dealer), ...sorted.filter((s) => s <= hand.dealer)];
  };
  const award = (amount: number, eligible: number[]) => {
    const best = Math.max(...eligible.map((s) => score.get(s)!));
    const winners = clockwise(eligible.filter((s) => score.get(s) === best));
    const each = Math.floor(amount / winners.length);
    let extra = amount % winners.length;
    for (const w of winners) out.set(w, (out.get(w) ?? 0) + each + (extra-- > 0 ? 1 : 0));
  };
  let first = true;
  while (live.some((s) => remaining.get(s.seat)! > 0)) {
    const m = Math.min(...live.map((s) => remaining.get(s.seat)!).filter((v) => v > 0));
    const eligible = live.filter((s) => remaining.get(s.seat)! > 0).map((s) => s.seat);
    let amount = 0;
    for (const s of seats) {
      const take = Math.min(remaining.get(s.seat)!, m);
      remaining.set(s.seat, remaining.get(s.seat)! - take);
      amount += take;
    }
    // Folded chips above every live player's total can only exist if an uncalled bet was not
    // refunded; give them to this (last) pot so the test reports a mismatch instead of throwing.
    if (!live.some((s) => remaining.get(s.seat)! > 0)) for (const s of seats) { amount += remaining.get(s.seat)!; remaining.set(s.seat, 0); }
    if (first) { amount += dead; dead = 0; first = false; }
    award(amount, eligible);
  }
  if (dead) award(dead, live.map((s) => s.seat));
  return out;
}

function randomAction(hand: PokerHand, rng: ReturnType<typeof seededRng>): PokerAction {
  const user = hand.seats.find((s) => s.seat === hand.actor)!.userId;
  const legal = pokerActions(hand, user)!;
  const options: PokerAction[] = [{ type: 'fold' }];
  if (legal.check) options.push({ type: 'check' }, { type: 'check' });
  if (legal.call !== null) options.push({ type: 'call' }, { type: 'call' }, { type: 'call' });
  if (legal.minTo !== null) {
    options.push({ type: 'raise', to: legal.minTo });
    options.push({ type: 'raise', to: legal.minTo + rng.int(Math.max(1, legal.maxTo - legal.minTo + 1)) });
  }
  if (legal.allIn) options.push({ type: 'all-in' }, { type: 'all-in' });
  return options[rng.int(options.length)]!;
}

describe('release audit: engine fuzz against a reference', () => {
  it('side pots, split pots, odd chips, conservation and action order over many random hands', () => {
    let showdowns = 0;
    let multiPots = 0;
    let splits = 0;
    let withPosts = 0;
    let threeAllIns = 0;
    for (let seed = 1; seed <= 4000; seed++) {
      const rng = seededRng(seed);
      const n = 2 + rng.int(6);
      const used = new Set<number>();
      const seats = Array.from({ length: n }, (_, i) => {
        let seat = rng.int(7);
        while (used.has(seat)) seat = (seat + 1) % 7;
        used.add(seat);
        // Wide stack variety, including stacks shorter than the blinds.
        const kind = rng.int(5);
        const stack = kind === 0 ? 1 + rng.int(12) : kind === 1 ? 20 + rng.int(60) : 50 + rng.int(500);
        return { userId: 'u' + i, seat, stack };
      });
      const sorted = [...seats].sort((a, b) => a.seat - b.seat);
      const button = sorted[rng.int(sorted.length)]!.seat;
      let hand: PokerHand;
      let posts: PokerPost[] = [];
      if (n >= 4 && rng.int(3) === 0) {
        // Out-of-turn posts from a seat that is neither blind.
        const probe = dealPoker(seats, button, 5, 10, seededRng(seed));
        const candidate = sorted.find((s) => s.seat !== probe.smallBlindSeat && s.seat !== probe.bigBlindSeat && s.stack > 16);
        if (candidate) posts = [{ seat: candidate.seat, live: 10, dead: rng.int(2) ? 5 : 0 }];
      }
      hand = dealPoker(seats, button, 5, 10, seededRng(seed * 7 + 1), posts);
      if (posts.length) withPosts++;
      const total = seats.reduce((sum, s) => sum + s.stack, 0);
      let guard = 0;
      while (hand.street !== 'complete') {
        expect(++guard).toBeLessThan(200);
        const actor = hand.seats.find((s) => s.seat === hand.actor);
        expect(actor && !actor.folded && actor.stack > 0).toBe(true);
        const before = hand;
        hand = playPoker(hand, actor!.userId, hand.seq, randomAction(hand, rng));
        if (hand.street !== 'complete') expect(hand.seats.reduce((sum, s) => sum + s.stack + s.committed, 0)).toBe(total);
        // Same street, still running: the next actor is the first pending seat clockwise after the last one.
        if (hand.street === before.street && hand.street !== 'complete') {
          expect(hand.actor).not.toBe(actor!.seat);
          // Clockwise: no live funded seat strictly between the last actor and the next one still owes action.
          const live = hand.seats.filter((s) => !s.folded && s.stack > 0);
          const maxPaid = Math.max(...hand.seats.filter((s) => !s.folded).map((s) => s.streetPaid));
          const between = (from: number, seat: number, to: number) => from < to ? seat > from && seat < to : seat > from || seat < to;
          for (const s of live) {
            if (between(actor!.seat, s.seat, hand.actor!) && live.length > 1) {
              expect([seed, s.seat, s.streetPaid < maxPaid || s.actedAt === null]).toEqual([seed, s.seat, false]);
            }
          }
        }
      }
      const result = hand.result!;
      const ref = referencePayouts(hand);
      const engine = new Map(result.payouts.map((p) => [p.seat, p.amount]));
      for (const s of hand.seats) expect([seed, s.seat, engine.get(s.seat) ?? 0]).toEqual([seed, s.seat, ref.get(s.seat) ?? 0]);
      expect(hand.seats.reduce((sum, s) => sum + s.stack, 0)).toBe(total);
      if (result.showdown) showdowns++;
      if (result.pots.length > 1) multiPots++;
      if (result.pots.some((p) => p.winners.length > 1)) splits++;
      // Three or more players all-in for different totals, settled with three or more pots.
      const allIns = new Set(hand.seats.filter((s) => s.stack - (engine.get(s.seat) ?? 0) === 0 && !s.folded && s.committed > 0).map((s) => s.committed));
      if (allIns.size >= 3 && result.pots.length >= 3 && result.showdown) threeAllIns++;
    }
    expect(showdowns).toBeGreaterThan(300);
    expect(multiPots).toBeGreaterThan(100);
    expect(splits).toBeGreaterThan(10);
    expect(withPosts).toBeGreaterThan(100);
    expect(threeAllIns).toBeGreaterThan(20);
  });
});
