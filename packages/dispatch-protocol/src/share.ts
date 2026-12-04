export const SHARE_BACKUP_NOTICE = "The owner's machines are busy. A backup served the job.";

export type ShareCommand =
  | { action: 'join'; code: string; device?: string; replace?: boolean }
  | { action: 'sync' | 'status' | 'requests' | 'leave' }
  | { action: 'fallback'; source: string; route: string | null }
  | { action: 'request'; want: string; note?: string };

export interface ShareGrant {
  id: string;
  kind: 'role' | 'model';
  class: 'low' | 'normal';
}

export interface ShareStatus extends ShareGrant {
  state: 'ready' | 'loading' | 'busy' | 'unavailable';
  serving: 'primary' | 'backup' | null;
  detail: string;
  usage?: { day: number; week: number };
}

export interface ShareRequest {
  id: string;
  want: string;
  state: 'pending' | 'approved' | 'denied';
  note?: string;
  ownerNote?: string;
}

export interface ShareChanges {
  added: string[];
  removed: string[];
  skipped: string[];
  droppedFallbacks?: Array<{ source: string; route: string }>;
  cleanupPending?: boolean;
}

export type ShareResult =
  | ({ action: 'join'; person: string; device: string; routes: string[] } & ShareChanges)
  | ({ action: 'sync' | 'leave' } & ShareChanges)
  | { action: 'status'; person: string; device: string; grants: ShareStatus[] }
  | { action: 'fallback'; source: string; route: string | null }
  | { action: 'request' | 'requests'; requests: ShareRequest[] };
