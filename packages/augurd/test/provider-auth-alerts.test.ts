import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { ProviderSnapshot, Snapshot } from '@augur/core';
import { ProviderAuthAlerts } from '../src/provider-auth-alerts.js';

function snapshot(notes: ProviderSnapshot['notes'], id = 'claude'): Snapshot {
  return { schema: 1, generatedAt: '2026-12-28T20:00:00Z', providers: {
    [id]: { id, name: id === 'claude' ? 'Claude' : 'OpenAI API', ok: true, stale: false, error: null,
      fetchedAt: '2026-12-28T20:00:00Z', meters: [], money: [], notes },
  } };
}

it('retries a provider sign-in incident across restart, resolves it on recovery, and opens a new incident on recurrence', async () => {
  const db = new DatabaseSync(':memory:');
  const deliveries: Array<{ id: string; body: object }> = [];
  let now = 0;
  const send = async (id: string, body: object) => { deliveries.push({ id, body }); };
  const failed = new ProviderAuthAlerts(db, 'node', async (id, body) => {
    await send(id, body);
    throw new Error('offline');
  }, () => now);
  await failed.tick(snapshot({ cliSignInNeeded: true }));
  await failed.stop();
  const alerts = new ProviderAuthAlerts(db, 'node', send, () => now);
  now += 1000;
  await alerts.tick(snapshot({ cliSignInNeeded: true }));
  expect(deliveries).toHaveLength(2);
  expect(deliveries[0]).toEqual(deliveries[1]);
  expect(deliveries[1]?.body).toMatchObject({ class: 'sign_in_required', body: expect.stringContaining('claude auth login'), next_step: expect.stringContaining('claude auth login') });
  await alerts.tick(snapshot({}));
  await alerts.tick(snapshot({ cliSignInNeeded: true }));
  expect(deliveries).toHaveLength(2);
  await alerts.tick(snapshot({ cliSignInNeeded: false }));
  expect(deliveries[2]?.body).toMatchObject({ class: 'sign_in_restored', recovers: [deliveries[0]?.id] });
  await alerts.tick(snapshot({ cliSignInNeeded: true }));
  expect(deliveries[3]?.id).not.toBe(deliveries[0]?.id);
  await alerts.stop();
  db.close();
});

it('links browser sign-in and waits for positive browser recovery evidence', async () => {
  const db = new DatabaseSync(':memory:');
  const deliveries: object[] = [];
  const alerts = new ProviderAuthAlerts(db, 'node', async (_id, body) => { deliveries.push(body); });
  await alerts.tick(snapshot({ openaiSignIn: true }, 'openai-api'));
  expect(deliveries[0]).toMatchObject({ link: 'https://platform.openai.com/' });
  await alerts.tick(snapshot({ openaiChallenge: true }, 'openai-api'));
  expect(deliveries).toHaveLength(1);
  await alerts.tick(snapshot({ webSessions: { openai: true } }, 'openai-api'));
  expect(deliveries).toHaveLength(2);
  await alerts.stop();
  db.close();
});
