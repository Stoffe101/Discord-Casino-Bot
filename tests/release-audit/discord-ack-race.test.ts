/**
 * Release audit: the router's own 2.2 s safety acknowledgement races the handler's real answer.
 *
 * discord.js marks an interaction deferred/replied only once the callback request has returned.
 * When the safety deferUpdate is in flight and the handler then answers (router.show), both
 * callbacks went out; Discord accepted the first and refused the second with 40060, and the user
 * was told the action failed although it had happened. Fixed: the router waits for any answer
 * already in flight (its own safety acknowledgement included) and then edits the deferred reply.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DAY } from '../../src/core/clock.js';
import { CasinoHarness } from '../harness/casino-harness.js';

type MakeRequest = (url: string, init: { method?: string; body?: unknown }) => Promise<unknown>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('release audit: ACK guard vs handler answer', () => {
  let h: CasinoHarness;
  afterEach(async () => h.close());

  it('a gift confirmed just after the 2.2 s safety acknowledgement is sent, and the user sees it succeed', async () => {
    h = new CasinoHarness();
    const [alice, bob] = [h.user('Alice'), h.user('Bob')];
    await h.slash(alice, 'casino');
    await h.slash(bob, 'casino');
    await h.advance(DAY); // gifts need day-old accounts
    const wallet = h.seen(await h.slash(alice, 'wallet'))!;
    await h.click(alice, wallet, 'Gift chips');
    const modal = await h.select(alice, wallet, 'gift:pick', [bob.id]);
    await h.submit(alice, modal, { amount: '50' });
    expect(h.text(wallet)).toContain('Confirm chip gift');
    const before = h.balance(alice);

    // Realistic Discord latency: the member lookup the Send handler makes takes ~2.3 s (a slow
    // gateway/REST moment), and every interaction callback takes 300 ms to come back.
    const rest = h.bot.client.rest as unknown as { options: { makeRequest: MakeRequest } };
    const original = rest.options.makeRequest.bind(rest.options);
    rest.options.makeRequest = async (url, init) => {
      const path = new URL(url).pathname;
      if ((init.method ?? 'GET') === 'GET' && /\/guilds\/\d+\/members\/\d+$/.test(path)) await sleep(2_300);
      if (/\/interactions\/\d+\/[^/]+\/callback$/.test(path)) await sleep(300);
      return original(url, init);
    };

    const rec = h.fd.click(alice, wallet, 'Confirm gift');
    await h.settle();

    // The gift really went through…
    expect(h.balance(alice)).toBe(before - 50);
    // …with no second acknowledgement and no false failure: the deferred reply shows the result.
    expect(rec.errors).toEqual([]);
    expect(rec.callbacks).toEqual([6]); // only the safety deferUpdate
    expect(h.text(wallet)).not.toContain('Something went wrong');
    expect(h.text(wallet)).not.toContain('Confirm chip gift');
    expect(h.app.economy.reconcile()).toEqual([]);
  }, 20_000);
});
