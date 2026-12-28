import type { UpdateState } from '@augur/core';

export function showTrayUpdate(update: UpdateState): boolean {
  return update.status === 'available' || update.status === 'installing';
}

export function trayPulseDelay(update: UpdateState, ownsTray: boolean, enabled: boolean, reducedMotion: boolean): number | null {
  return ownsTray && enabled && !reducedMotion && showTrayUpdate(update) ? 125 : null;
}

export function trayPulsePhase(elapsedMs: number): number {
  return (1 + Math.cos(2 * Math.PI * elapsedMs / 1600)) / 2;
}

export function trayTooltip(usage: string, update: UpdateState): string {
  const version = update.available?.version;
  if (!showTrayUpdate(update) || !version) return usage;
  const line = `Update available: ${version}`;
  const warnings = usage.split('\n').filter(entry => /(?:Sign-in required|Browser verification required|need sign-in or browser verification)/.test(entry));
  if (warnings.length && warnings.join('\n').length + line.length + 1 > 127) return usage;
  // Windows caps the tooltip at 127 characters.
  const prefix = usage.slice(0, Math.max(0, 126 - line.length)).trimEnd();
  return prefix ? `${prefix}\n${line}` : line;
}

export function renderTrayIcon(pct: number | null, size: number, lightTaskbar: boolean, update: UpdateState, phase: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d')!;
  const ink = lightTaskbar ? '#141414' : '#ffffff';
  const stroke = Math.max(2, size / 9);
  const r = size / 2 - stroke / 2 - 0.5;
  const cx = size / 2, cy = size / 2;

  g.lineWidth = stroke;
  g.strokeStyle = lightTaskbar ? 'rgba(20,20,20,0.24)' : 'rgba(255,255,255,0.32)';
  g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.stroke();

  let text = '?';
  if (pct != null) {
    g.strokeStyle = pct >= 90 ? '#e66767' : pct >= 75 ? '#fab219' : '#3987e5';
    g.lineCap = 'round';
    g.beginPath();
    g.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * Math.min(100, Math.max(1, pct))) / 100);
    g.stroke();
    text = pct >= 99.5 ? '!' : String(Math.round(pct));
  }
  if (showTrayUpdate(update)) {
    const scale = size * (0.9 + 0.1 * phase);
    g.translate(cx, cy);
    g.scale(scale, scale);
    g.beginPath();
    g.moveTo(0, -0.29);
    g.lineTo(0.26, -0.035);
    g.lineTo(0.17, 0.065);
    g.lineTo(0.09, -0.01);
    g.lineTo(0.09, 0.285);
    g.lineTo(-0.09, 0.285);
    g.lineTo(-0.09, -0.01);
    g.lineTo(-0.17, 0.065);
    g.lineTo(-0.26, -0.035);
    g.closePath();
    g.lineJoin = 'round';
    g.lineWidth = Math.max(1, size / 24) / scale;
    g.strokeStyle = ink;
    g.stroke();
    g.fillStyle = `rgb(${218 + Math.round(32 * phase)}, ${140 + Math.round(38 * phase)}, 25)`;
    g.fill();
  } else {
    g.fillStyle = ink;
    g.font = `700 ${Math.round(size * (text.length >= 2 ? 0.44 : 0.52))}px "Segoe UI", -apple-system, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, cx, cy + size * 0.03);
  }
  return canvas.toDataURL('image/png').split(',')[1]!;
}
