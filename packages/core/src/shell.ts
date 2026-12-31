// What the UI needs from the app it runs inside. The desktop shell (Tauri) and the PWA
// each implement this; the UI never talks to Tauri or the browser directly.

import type { AppConfig, Host, Snapshot } from './types.js';
import type { ResetEvent } from './resets.js';
import type { ModelCatalog } from './models.js';
import type { AlertFeed } from './feed.js';
import type { PushSubscriptionInfo } from './webpush.js';

/** Where push stands on this phone. needs-install means an iPhone browser tab, which can only get push after it is added to the Home Screen. */
export type PushStatus = 'unsupported' | 'needs-install' | 'denied' | 'off' | 'on';

/** Where Augur's two Claude installs stand. code is the version of the mod Claude Code loads, null when it is not installed. */
export interface ClaudeStatus { code: string | null; bundled: string | null; desktop: boolean; desktopPossible: boolean }
export type ClaudeTarget = 'code' | 'desktop';

export interface WebSessionInterrupted { site: string; reopened: boolean }

export interface TrayUpdate {
  /** PNG of the tray icon at the requested size, base64 without a data: prefix. */
  pngBase64?: string;
  tooltip?: string;
  /** Short text shown beside the menu-bar icon on macOS, such as "69%". Ignored elsewhere. */
  title?: string;
}

export interface UpdateInfo {
  version: string;
  /** Set when a package manager owns this install, so the app says how to update it and never installs the update itself. */
  managedBy?: string;
  notes?: string;
  date?: string;
}

export type UpdateChannel = 'stable' | 'early';

export interface Shell {
  kind: 'desktop' | 'pwa';
  /** Set when augurd serves the app to a browser. It is a view of the engine like the desktop panel, with no popup, tray, or sign-in windows of its own. */
  served?: boolean;
  host: Host;

  loadConfig(): Promise<AppConfig | null>;
  saveConfig(config: AppConfig): Promise<void>;

  /** Secret values the user enters in setup; stored in the OS keychain on desktop. */
  setSecret(name: string, value: string): Promise<void>;
  deleteSecret(name: string): Promise<void>;
  hasSecret(name: string): Promise<boolean>;

  loadSnapshot(): Promise<Snapshot | null>;
  saveSnapshot(snapshot: Snapshot): Promise<void>;
  /** History rows as plain JSON objects, oldest first. */
  loadHistory(): Promise<Record<string, unknown>[]>;
  saveHistory(rows: Record<string, unknown>[]): Promise<void>;
  loadResets(): Promise<ResetEvent[]>;
  appendResets(events: ResetEvent[]): Promise<void>;
  loadAlertState(): Promise<Record<string, unknown>>;
  saveAlertState(state: Record<string, unknown>): Promise<void>;
  /** The last model list read from each provider. */
  loadModelCatalog?(): Promise<ModelCatalog | null>;
  saveModelCatalog?(catalog: ModelCatalog): Promise<void>;
  /** The alert feed. The desktop keeps its own, and a paired phone keeps the copy it last synced. */
  loadAlertFeed?(): Promise<AlertFeed | null>;
  saveAlertFeed?(feed: AlertFeed): Promise<void>;
  /** Posts one encrypted alert to a phone's push service and resolves to the HTTP status. The desktop uses it. */
  sendWebPush?(endpoint: string, headers: Record<string, string>, body: Uint8Array): Promise<number>;
  /** Push for this browser, used on the phone. subscribePush asks for permission and returns the subscription the desktop sends to. */
  pushStatus?(): Promise<PushStatus>;
  subscribePush?(vapidPublicKey: string): Promise<PushSubscriptionInfo | null>;
  unsubscribePush?(): Promise<void>;
  /** Writes the snapshot where other local tools can read it. Desktop only. */
  exportSnapshot?(homeRelativePath: string, json: string): Promise<void>;

  notify(title: string, body: string, job?: { jobId: string; alertId: string }): Promise<void>;
  ledgerCall?(method: string, params?: unknown): Promise<unknown>;
  watchLedger?(since: string, change: (cursor: string) => void, closed: () => void): Promise<{ close(): void }>;
  onJobNotification?(open: (jobId: string) => void): () => void;
  openUrl(url: string): Promise<void>;

  /** Pixel size the tray wants for its icon at the current display scale. Desktop only. */
  trayIconSize?(): Promise<number>;
  setTray?(update: TrayUpdate): Promise<void>;
  /** Content height in CSS pixels; the shell clamps it to the screen and re-anchors. */
  setPopupHeight?(cssPixels: number): Promise<void>;
  /** Width and height in CSS pixels, for switching between one and two columns. */
  setPopupSize?(cssWidth: number, cssHeight: number): Promise<void>;
  /** Usable screen height in CSS pixels for the monitor the popup opens on. */
  maxPopupHeight?(): Promise<number>;
  hidePopup?(): Promise<void>;
  /** Desktop only: shows the panel at the tray, as a click on the tray icon does. */
  showPopup?(): Promise<void>;
  /** Desktop only: whether the panel is pinned, so it stays up when it loses focus. */
  popupPinned?(): Promise<boolean>;
  /** Desktop only: pins the panel where it is, or unpins it. The pin and the spot survive a restart. */
  setPopupPinned?(pinned: boolean): Promise<void>;
  /** Desktop only: starts moving the pinned panel with the mouse. */
  startPopupDrag?(): Promise<void>;
  getAutostart?(): Promise<boolean>;
  setAutostart?(on: boolean): Promise<void>;
  /** Desktop only: whether the Claude Code mod and the Claude Desktop MCP entry are installed. */
  claudeStatus?(): Promise<ClaudeStatus>;
  /** Desktop only: installs the Claude Code mod (pointed at the usage file at exportPath) or the Claude Desktop MCP entry, or refreshes it. */
  claudeInstall?(target: ClaudeTarget, exportPath: string): Promise<void>;
  /** Desktop only: removes exactly what claudeInstall added. */
  claudeRemove?(target: ClaudeTarget): Promise<void>;
  /** Desktop only: the global shortcut that opens and closes the panel. Null turns it off; rejects if it cannot be registered. */
  setHotkey?(accelerator: string | null): Promise<void>;
  /** Opens a window to sign in to a site that webSession reads. */
  openSignIn?(site: string): Promise<void>;
  /**
   * Runs one allowed `augur` command against the dispatch service the installer carries, with --json where the command has it.
   * Desktop only; undefined on the phone. It rejects a command outside the read, cancel and service-control set.
   */
  dispatch?(args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Desktop only: saves the Ask command after the owner confirms it in a native dialog. Resolves to null when the owner declines. */
  setAskCommand?(value: string): Promise<{ code: number; stdout: string; stderr: string } | null>;
  /**
   * Desktop only: starts the link to the usage engine in the background service, replacing one already running. Each JSON line the link
   * prints goes to onLine, and send writes one line to it.
   */
  engineLink?(onLine: (line: string) => void): Promise<{ send(line: string): Promise<void> }>;
  /** The running app's version. */
  appVersion?(): Promise<string>;
  /** Looks for a newer release; null means this is the latest. */
  checkUpdate?(channel?: UpdateChannel): Promise<UpdateInfo | null>;
  /** Downloads and installs the newer release, then restarts the app. */
  installUpdate?(channel?: UpdateChannel): Promise<void>;

  /**
   * Fires when the popup is shown, when the tray menu asks for a refresh or for settings, and when a
   * sign-in window first shows a signed-in account page.
   */
  on(event: 'popup-shown' | 'refresh-requested' | 'settings-requested' | 'web-session-ready' | 'web-session-interrupted', handler: (payload?: WebSessionInterrupted) => void): () => void;
}
