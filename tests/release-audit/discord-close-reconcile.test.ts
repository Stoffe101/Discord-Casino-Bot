/**
 * Release audit: close reconciliation when locking is refused for good (the bot lacks Manage
 * Threads in the casino channel, which /casinoadmin setup accepts as "optional"). Every sweep
 * re-opens (unarchives) the closed table's thread, re-edits its panel, fails to lock it and marks
 * it "retry" — forever. Discord's own auto-archive is undone each time.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CasinoHarness } from '../harness/casino-harness.js';
import { undiciLikeResponse } from '../harness/fake-discord.js';

type MakeRequest = (url: string, init: { method?: string; body?: unknown }) => Promise<unknown>;

describe('release audit: close reconciliation with a permanent lock refusal', () => {
  let h: CasinoHarness;
  afterEach(async () => h.close());

  it('keeps un-archiving and re-editing a closed table thread every sweep', async () => {
    h = new CasinoHarness({ allowThreads: true });
    const alice = h.user('Alice');
    await h.boot();
    await h.openBlackjack(alice);
    const id = h.app.blackjack.tableOfUser(h.guildId, alice.id)!.record.id;
    const { threadId, messageId } = h.app.blackjack.peek(id)!.record;
    expect(threadId).toBeTruthy();

    // No Manage Threads: Discord refuses any PATCH that locks the thread (unarchiving is allowed).
    const rest = h.bot.client.rest as unknown as { options: { makeRequest: MakeRequest } };
    const original = rest.options.makeRequest.bind(rest.options);
    let lockAttempts = 0;
    rest.options.makeRequest = async (url, init) => {
      const path = new URL(url).pathname;
      if (init.method === 'PATCH' && path.endsWith(`/channels/${threadId}`) && typeof init.body === 'string' && init.body.includes('"locked":true')) {
        lockAttempts++;
        return undiciLikeResponse(403, { code: 50013, message: 'Missing Permissions' });
      }
      return original(url, init);
    };

    await h.app.blackjack.closeTable(id, 'closed by the host', { actorId: alice.id });
    await h.settle();
    const marker = () => h.db.get<{ at: number | null }>('SELECT discord_closed_at AS at FROM game_tables WHERE id = ?', [id])!.at;
    expect(marker()).toBeNull();
    const thread = h.fd.channels.get(threadId!)!;
    const panel = h.fd.messages.get(messageId!)!;

    for (let day = 1; day <= 3; day++) {
      // Discord auto-archives the idle thread (OneDay); the gateway would update the cache.
      thread.archived = true;
      h.bot.client.channels.cache.delete(threadId!);
      const edits = panel.edits;
      // One maintenance sweep.
      expect(await h.bot.reconcileClosedTables()).toBe(0);
      expect(thread.archived).toBe(false); // the bot re-opened the closed table's thread
      expect(thread.locked).toBe(false);
      expect(panel.edits).toBe(edits + 1); // and re-sent the same "closed" panel
      expect(marker()).toBeNull(); // still "retry": the next sweep does it all again
    }
    expect(lockAttempts).toBe(4);
  });
});
