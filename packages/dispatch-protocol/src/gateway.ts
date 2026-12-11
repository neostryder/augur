import type { DataTier } from '@augur/core';
import type { ChatUser } from './chat.js';

export interface GatewayUser extends ChatUser { gatewayUserId?: string }

export interface GatewayKey { id: string; tier: DataTier; createdAt: number }
export interface GatewayKeyCreated { key: GatewayKey; token: string }

export type GatewayAdminCommand = { action: 'list' } | { action: 'add'; tier: DataTier }
  | { action: 'rotate' | 'revoke' | 'unlink'; id: string } | { action: 'secret'; value: string };

export interface GatewayAdminResult {
  keys: GatewayKey[];
  links: Array<{ id: string; name: string; externalId: string }>;
  host: string;
  port: number;
  created?: GatewayKeyCreated;
}
