import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SteerReceipt } from '@augur/dispatch-protocol';
import { atomicWrite } from '#atomic-file';

type Mail = SteerReceipt & { text?: string };
const receiptName = (id: string) => `steer-${id}.json`;
const activeFile = (dir: string) => join(dir, 'codex-active-turn.json');
const durableId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function read<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return null; }
}

export function activeCodexTurn(dir: string): string | null {
  return read<{ turnId: string | null }>(activeFile(dir))?.turnId ?? null;
}

export function setActiveCodexTurn(dir: string, turnId: string | null): void {
  atomicWrite(activeFile(dir), JSON.stringify({ turnId }));
}

export function readSteer(dir: string, requestId: string): SteerReceipt | null {
  if (!durableId.test(requestId)) return null;
  const mail = read<Mail>(join(dir, receiptName(requestId.toLowerCase())));
  if (!mail) return null;
  return { requestId: mail.requestId, turnId: mail.turnId, state: mail.state };
}

export function queueSteer(dir: string, requestId: string, turnId: string, text: string): SteerReceipt {
  const existing = readSteer(dir, requestId);
  if (existing) return existing;
  const receipt: SteerReceipt = { requestId, turnId, state: 'queued' };
  atomicWrite(join(dir, receiptName(requestId)), JSON.stringify({ ...receipt, text }), 0o600);
  return receipt;
}

function mailbox(dir: string): string[] {
  return readdirSync(dir).filter(name => name.startsWith('steer-') && name.endsWith('.json') && durableId.test(name.slice(6, -5)));
}

export async function deliverSteer(dir: string, turnId: string, send: (input: string, requestId: string) => Promise<'applied' | 'refused' | 'unconfirmed'>): Promise<void> {
  for (const name of mailbox(dir)) {
    const path = join(dir, name), mail = read<Mail>(path);
    if (mail?.state !== 'queued') continue;
    const receipt: SteerReceipt = { requestId: mail.requestId, turnId: mail.turnId, state: 'refused' };
    if (mail.turnId !== turnId || activeCodexTurn(dir) !== turnId || existsSync(join(dir, 'cancel.request')) || typeof mail.text !== 'string') {
      atomicWrite(path, JSON.stringify(receipt));
      continue;
    }
    atomicWrite(path, JSON.stringify({ ...receipt, state: 'sending' }));
    try { receipt.state = await send(mail.text, mail.requestId); } catch { receipt.state = 'unconfirmed'; }
    atomicWrite(path, JSON.stringify(receipt));
  }
}

export function closeSteering(dir: string): void {
  if (!existsSync(activeFile(dir))) return;
  setActiveCodexTurn(dir, null);
  for (const name of mailbox(dir)) {
    const path = join(dir, name), mail = read<Mail>(path);
    if (mail?.state === 'queued' || mail?.state === 'sending') {
      const receipt: SteerReceipt = { requestId: mail.requestId, turnId: mail.turnId, state: mail.state === 'queued' ? 'refused' : 'unconfirmed' };
      atomicWrite(path, JSON.stringify(receipt));
    }
  }
}
