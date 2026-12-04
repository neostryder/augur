export const SHARE_BACKUP_NOTICE = "The owner's machines are busy. A backup served the job.";

export type ShareCommand =
  | { action: 'join'; code: string; device?: string; replace?: boolean }
  | { action: 'sync' | 'status' | 'requests' | 'leave' }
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
  cleanupPending?: boolean;
}

export type ShareResult =
  | ({ action: 'join'; person: string; device: string; routes: string[] } & ShareChanges)
  | ({ action: 'sync' | 'leave' } & ShareChanges)
  | { action: 'status'; person: string; device: string; grants: ShareStatus[] }
  | { action: 'request' | 'requests'; requests: ShareRequest[] };
