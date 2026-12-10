const LAN_BRIDGE_STORAGE_KEY = 'tecnova_lan_bridge_port';

export type ScannerContextMode = 'general' | 'pos' | 'inventory';

export function getLanBridgeBaseUrl(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get('lanBridgePort');
    if (fromQuery && /^\d+$/.test(fromQuery)) {
      sessionStorage.setItem(LAN_BRIDGE_STORAGE_KEY, fromQuery);
      return `http://127.0.0.1:${fromQuery}`;
    }
    const stored = sessionStorage.getItem(LAN_BRIDGE_STORAGE_KEY);
    if (stored && /^\d+$/.test(stored)) {
      return `http://127.0.0.1:${stored}`;
    }
    if (
      /Electron/i.test(navigator.userAgent) &&
      (window.location.port === '41731' || window.location.protocol === 'file:')
    ) {
      return 'http://127.0.0.1:41732';
    }
  } catch {
    // ignore storage/URL errors
  }
  return null;
}

export function isMobileOrTouchDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const mobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  const coarsePointer =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
  return mobileUa || coarsePointer || window.innerWidth < 768;
}

export function playScannerBeep(kind: 'ok' | 'error' = 'ok') {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(kind === 'ok' ? 70 : [70, 40, 70]);
    }
  } catch {
    // ignore vibration errors
  }

  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = kind === 'ok' ? 'sine' : 'triangle';
    osc.frequency.value = kind === 'ok' ? 1046 : 320;
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(
      0.001,
      ctx.currentTime + (kind === 'ok' ? 0.12 : 0.2)
    );
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + (kind === 'ok' ? 0.13 : 0.21));
  } catch {
    // ignore audio errors
  }
}

export function extractCodeToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('TECNOVA:') || trimmed.startsWith('NEXOCELL:')) {
    const barMatch = trimmed.match(/BAR=([^|]+)/);
    if (barMatch && barMatch[1]) return barMatch[1].trim();
    const skuMatch = trimmed.match(/SKU=([^|]+)/);
    if (skuMatch && skuMatch[1]) return skuMatch[1].trim();
  }
  return trimmed;
}
