/**
 * Release audit: Components V2 limits under realistic data.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { validateScreen } from '../../src/ui/validate.js';
import { auditScreen } from '../../src/ui/screens/admin.js';
import { CasinoHarness } from '../harness/casino-harness.js';

describe('release audit: screen limits', () => {
  let h: CasinoHarness;
  afterEach(async () => h.close());

  it('the admin audit log stays inside the 4000-character limit with 15 full-length reasons', async () => {
    h = new CasinoHarness();
    const admin = h.user('Admin', true);
    const player = h.user('Player');
    await h.slash(player, 'casino');
    // The modal and /casinoadmin adjust both allow reasons of up to 200 characters; escapeMarkdown
    // adds a backslash before common punctuation such as "-", "(" and ")".
    const reason = 'Event prize (December game night) - 1st place in the blackjack tournament; agreed with the mods in #staff-chat - see the pinned results post for details (ticket 4411-B), refunded later if disputed';
    expect(reason.length).toBeLessThanOrEqual(200);
    for (let n = 0; n < 15; n++) {
      h.app.economy.adminAdjust({ guildId: h.guildId, userId: player.id, amount: 1_000, reason, actorId: admin.id });
    }
    const report = validateScreen(auditScreen(h.app, h.guildId));
    expect(report.textLength).toBeLessThan(4000);
    expect(report.errors).toEqual([]);

    // Through Discord: the admin's Audit log opens.
    const rec = await h.slash(admin, 'casinoadmin', { subcommand: 'audit' });
    expect(h.text(h.seen(rec))).toMatch(/Audit log/);
    expect(h.text(h.seen(rec))).not.toMatch(/Something went wrong/);
  });
});
