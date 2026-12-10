import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import {
  Barcode,
  Camera,
  CheckCircle2,
  Download,
  Flashlight,
  KeyRound,
  PackagePlus,
  QrCode,
  Send,
  ShoppingCart,
  Smartphone,
  Usb,
  Video,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  BARCODE_AND_QR_FORMATS,
  decodeBarcodeFromImageFile,
  extractCodeToken,
  playScannerBeep,
} from './BarcodeQrToolkit';
import { usePWAInstall } from '../hooks/usePWAInstall';

const MOBILE_LINK_STORAGE_KEY = 'tecnova_mobile_scanner_link_v1';

interface SavedMobileLink {
  pin: string;
  mode: 'pos' | 'inventory';
  bridgeOrigin: string;
  httpsPort: number;
}

function readSavedMobileLink(): SavedMobileLink | null {
  try {
    const raw = localStorage.getItem(MOBILE_LINK_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedMobileLink>;
    if (typeof parsed.pin === 'string' && parsed.pin.trim()) {
      return {
        pin: parsed.pin.trim(),
        mode: parsed.mode === 'inventory' ? 'inventory' : 'pos',
        bridgeOrigin:
          typeof parsed.bridgeOrigin === 'string' ? parsed.bridgeOrigin : '',
        httpsPort:
          typeof parsed.httpsPort === 'number' &&
          Number.isInteger(parsed.httpsPort) &&
          parsed.httpsPort > 0 &&
          parsed.httpsPort <= 65535
            ? parsed.httpsPort
            : 41733,
      };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeSavedMobileLink(link: SavedMobileLink): void {
  try {
    localStorage.setItem(MOBILE_LINK_STORAGE_KEY, JSON.stringify(link));
  } catch {
    // ignore storage errors
  }
}

interface SentScanItem {
  id: number;
  code: string;
  mode: 'pos' | 'inventory';
  time: string;
  ok: boolean;
  message: string;
}

export function MobileCompanionScanner({
  preview = false,
}: {
  preview?: boolean;
}) {
  const [pin, setPin] = useState<string>(() => {
    if (preview) return '';
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('pin') || '';
      if (fromUrl.trim()) return fromUrl.trim();
      return readSavedMobileLink()?.pin || '';
    } catch {
      return '';
    }
  });
  const [targetMode, setTargetMode] = useState<'pos' | 'inventory'>(() => {
    try {
      const m = new URLSearchParams(window.location.search).get('mode');
      if (m === 'inventory' || m === 'pos') return m;
      return readSavedMobileLink()?.mode || 'pos';
    } catch {
      return 'pos';
    }
  });
  const [httpsPort] = useState<number>(() => {
    try {
      const queryPort = Number(
        new URLSearchParams(window.location.search).get('httpsPort')
      );
      if (Number.isInteger(queryPort) && queryPort > 0 && queryPort <= 65535) {
        return queryPort;
      }
      return readSavedMobileLink()?.httpsPort || 41733;
    } catch {
      return readSavedMobileLink()?.httpsPort || 41733;
    }
  });
  const [isUsbTransport] = useState<boolean>(() => {
    if (preview) return false;
    try {
      const params = new URLSearchParams(window.location.search);
      return (
        params.get('transport') === 'usb' ||
        window.location.hostname === '127.0.0.1' ||
        window.location.hostname === 'localhost'
      );
    } catch {
      return false;
    }
  });
  const [connected, setConnected] = useState<boolean>(preview);
  const [statusMessage, setStatusMessage] = useState<string>(
    preview
      ? 'Vista previa del escáner del teléfono'
      : 'Verificando conexión con TECNOVA PC...'
  );
  const [liveCameraOpen, setLiveCameraOpen] = useState<boolean>(() => {
    if (preview) return true;
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('pin');
      const hasPin = Boolean(fromUrl || readSavedMobileLink()?.pin);
      return hasPin;
    } catch {
      return false;
    }
  });
  const [liveCameraActive, setLiveCameraActive] = useState<boolean>(false);
  const [liveCameraError, setLiveCameraError] = useState<string | null>(null);
  const [torchSupported, setTorchSupported] = useState<boolean>(false);
  const [torchOn, setTorchOn] = useState<boolean>(false);
  const [photoBusy, setPhotoBusy] = useState<boolean>(false);
  const [manualCode, setManualCode] = useState<string>('');
  const [sending, setSending] = useState<boolean>(false);
  const [history, setHistory] = useState<SentScanItem[]>([]);
  const [pairingOpen, setPairingOpen] = useState<boolean>(false);
  const [manualPinInput, setManualPinInput] = useState<string>(() => pin);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairingBusy, setPairingBusy] = useState<boolean>(false);
  const [showInstallGuide, setShowInstallGuide] = useState<boolean>(false);

  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();

  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const pcQrInputRef = useRef<HTMLInputElement | null>(null);
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const lastLiveScanRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });
  const targetModeRef = useRef(targetMode);
  const pinRef = useRef(pin);

  useEffect(() => {
    if (preview) return;
    document.title = 'TECNOVA Escáner POS';
    let manifestLink = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    if (!manifestLink) {
      manifestLink = document.createElement('link');
      manifestLink.rel = 'manifest';
      document.head.appendChild(manifestLink);
    }
    manifestLink.href = '/manifest-scanner.webmanifest';
  }, [preview]);

  useEffect(() => {
    targetModeRef.current = targetMode;
    if (!preview && pin.trim()) {
      writeSavedMobileLink({
        pin: pin.trim(),
        mode: targetMode,
        bridgeOrigin: window.location.origin,
        httpsPort,
      });
    }
  }, [targetMode, pin, preview, httpsPort]);

  useEffect(() => {
    pinRef.current = pin;
  }, [pin]);

  const verifyConnection = useCallback(async (currentPin: string) => {
    if (preview) return true;
    if (!currentPin.trim()) {
      setConnected(false);
      setStatusMessage('Escanea el QR o ingresa el PIN de TECNOVA PC.');
      return false;
    }
    try {
      const res = await fetch(
        `/api/lan-scanner/verify?pin=${encodeURIComponent(currentPin.trim())}`
      );
      if (!res.ok) {
        setConnected(false);
        setStatusMessage('PIN incorrecto o PC desconectada. Vuelve a vincular con el QR o PIN.');
        return false;
      }
      setConnected(true);
      setPairingOpen(false);
      setPairingError(null);
      writeSavedMobileLink({
        pin: currentPin.trim(),
        mode: targetModeRef.current,
        bridgeOrigin: window.location.origin,
        httpsPort,
      });
      setStatusMessage(
        isUsbTransport
          ? 'Conectado a TECNOVA PC por cable USB'
          : 'Conectado a TECNOVA PC por Wi-Fi local'
      );
      return true;
    } catch {
      setConnected(false);
      setStatusMessage(
        isUsbTransport
          ? 'Sin conexión con la PC por USB. Verifica que el cable y TECNOVA sigan activos.'
          : 'Sin conexión con TECNOVA PC. Verifica Wi-Fi o escanea el QR de la PC.'
      );
      return false;
    }
  }, [preview, isUsbTransport, httpsPort]);

  useEffect(() => {
    if (preview) return;
    void verifyConnection(pin);
    const timer = setInterval(() => {
      if (pinRef.current.trim()) {
        void verifyConnection(pinRef.current);
      }
    }, 12000);
    return () => clearInterval(timer);
  }, [pin, preview, verifyConnection]);

  const sendCodeToPc = useCallback(async (rawCode: string, fromLiveCamera = false) => {
    if (preview) return;
    const code = extractCodeToken(rawCode);
    if (!code) return;

    const now = Date.now();
    if (
      fromLiveCamera &&
      lastLiveScanRef.current.code.toLowerCase() === code.toLowerCase() &&
      now - lastLiveScanRef.current.at < 1600
    ) {
      return;
    }
    lastLiveScanRef.current = { code, at: now };

    const activePin = pinRef.current.trim();
    const activeMode = targetModeRef.current;

    if (!activePin) {
      playScannerBeep('error');
      setStatusMessage('Escanea el QR de conexión que aparece en TECNOVA PC.');
      return;
    }

    setSending(true);
    try {
      const res = await fetch('/api/lan-scanner/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin: activePin,
          code,
          mode: activeMode,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      const timeLabel = new Date().toLocaleTimeString('es-MX', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      if (!res.ok || !data.ok) {
        playScannerBeep('error');
        setHistory((prev) => [
          {
            id: now,
            code,
            mode: activeMode,
            time: timeLabel,
            ok: false,
            message: data.error || 'No se pudo enviar',
          },
          ...prev.slice(0, 14),
        ]);
        return;
      }

      playScannerBeep('ok');
      setConnected(true);
      setHistory((prev) => [
        {
          id: now,
          code,
          mode: activeMode,
          time: timeLabel,
          ok: true,
          message:
            activeMode === 'pos'
              ? 'Enviado al carrito POS de la PC'
              : 'Enviado a Registro de Inventario en la PC',
        },
        ...prev.slice(0, 14),
      ]);
    } catch {
      playScannerBeep('error');
      setConnected(false);
      setStatusMessage('Se perdió la conexión con TECNOVA PC.');
    } finally {
      setSending(false);
    }
  }, [preview]);

  useEffect(() => {
    let cancelled = false;
    const stopLive = async () => {
      if (scannerRef.current) {
        try {
          if (scannerRef.current.isScanning) {
            await scannerRef.current.stop();
          }
          scannerRef.current.clear();
        } catch {
          // ignore
        }
        scannerRef.current = null;
      }
      if (!cancelled) {
        setLiveCameraActive(false);
        setTorchSupported(false);
        setTorchOn(false);
      }
    };

    if (preview) {
      setLiveCameraActive(false);
      setTorchSupported(false);
      setTorchOn(false);
      return;
    }

    if (!liveCameraOpen || !connected) {
      void stopLive();
      return;
    }

    const startLive = async () => {
      setLiveCameraError(null);
      if (!window.isSecureContext) {
        setLiveCameraActive(false);
        setLiveCameraError(
          'La cámara en vivo requiere HTTPS. Instala y confía el certificado de TECNOVA, luego abre el enlace HTTPS. No necesitas Depuración USB para conectarte por Wi-Fi o Anclaje USB.'
        );
        return;
      }
      try {
        const scanner = new Html5Qrcode('tecnova-mobile-live-reader', {
          formatsToSupport: BARCODE_AND_QR_FORMATS,
          useBarCodeDetectorIfSupported: true,
          verbose: false,
        });
        scannerRef.current = scanner;
        await scanner.start(
          { facingMode: 'environment' },
          {
            fps: 15,
            qrbox: (vw, vh) => ({
              width: Math.min(340, Math.max(200, Math.floor(vw * 0.86))),
              height: Math.min(180, Math.max(105, Math.floor(vh * 0.42))),
            }),
          },
          (decoded) => {
            if (!cancelled) {
              void sendCodeToPc(decoded, true);
            }
          },
          () => {
            // ignore misses
          }
        );

        if (!cancelled) {
          setLiveCameraActive(true);
          try {
            const caps = scanner.getRunningTrackCameraCapabilities();
            if (caps?.torchFeature?.().isSupported()) {
              setTorchSupported(true);
            }
          } catch {
            // ignore
          }
        }
      } catch (error) {
        if (!cancelled) {
          setLiveCameraActive(false);
          const detail =
            error instanceof DOMException
              ? error.name === 'NotAllowedError'
                ? 'Permiso denegado por el navegador.'
                : error.name === 'NotFoundError'
                  ? 'No se encontró una cámara disponible.'
                  : error.message
              : 'El navegador rechazó el acceso a la cámara.';
          setLiveCameraError(
            `${detail} Permite el acceso a la cámara en los ajustes del navegador y abre la aplicación por HTTPS o cable USB.`
          );
        }
      }
    };

    const timer = setTimeout(() => {
      void startLive();
    }, 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      void stopLive();
    };
  }, [liveCameraOpen, connected, preview, sendCodeToPc]);

  const handleToggleTorch = async () => {
    if (preview) return;
    if (!scannerRef.current || !torchSupported) return;
    try {
      const next = !torchOn;
      await scannerRef.current.getRunningTrackCameraCapabilities().torchFeature().apply(next);
      setTorchOn(next);
    } catch {
      // ignore
    }
  };

  const handlePhotoCapture = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (preview) return;
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPhotoBusy(true);
    setLiveCameraError(null);
    try {
      const token = await decodeBarcodeFromImageFile(file, 'tecnova-mobile-file-reader');
      await sendCodeToPc(token, false);
    } catch (err) {
      playScannerBeep('error');
      setLiveCameraError(
        err instanceof Error
          ? err.message
          : 'No se pudo leer el código de barras en la foto. Intenta acercar más la cámara.'
      );
    } finally {
      setPhotoBusy(false);
    }
  };

  const handleScanPcQrPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (preview) return;
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPairingBusy(true);
    setPairingError(null);
    try {
      const rawValue = await decodeBarcodeFromImageFile(file, 'tecnova-mobile-pairing-reader');
      const trimmed = rawValue.trim();
      if (/^\d{4,8}$/.test(trimmed)) {
        setPin(trimmed);
        setManualPinInput(trimmed);
        const ok = await verifyConnection(trimmed);
        if (!ok) {
          setPairingError('PIN leído, pero esta sesión web no responde en la IP de la PC. Escanea el QR completo de TECNOVA PC.');
        }
        return;
      }
      const parsed = new URL(trimmed);
      const scannedPin = (parsed.searchParams.get('pin') || '').trim();
      const scannedMode =
        parsed.searchParams.get('mode') === 'inventory' ? 'inventory' : 'pos';
      const scannedHttpsPort = Number(
        parsed.searchParams.get('httpsPort')
      );
      if (!scannedPin) {
        setPairingError('El QR escaneado no contiene un PIN válido de TECNOVA PC.');
        return;
      }
      writeSavedMobileLink({
        pin: scannedPin,
        mode: scannedMode,
        bridgeOrigin: parsed.origin,
        httpsPort:
          Number.isInteger(scannedHttpsPort) &&
          scannedHttpsPort > 0 &&
          scannedHttpsPort <= 65535
            ? scannedHttpsPort
            : httpsPort,
      });
      if (parsed.origin === window.location.origin) {
        setTargetMode(scannedMode);
        setPin(scannedPin);
        setManualPinInput(scannedPin);
        await verifyConnection(scannedPin);
      } else {
        window.location.href = parsed.toString();
      }
    } catch (err) {
      setPairingError(
        err instanceof Error
          ? err.message
          : 'No se pudo leer el código QR de la computadora. Acerca más la cámara a la pantalla.'
      );
    } finally {
      setPairingBusy(false);
    }
  };

  const handleInstallApkClick = async () => {
    if (preview) return;
    if (isInstallable) {
      const accepted = await install();
      if (accepted) return;
    }
    setShowInstallGuide(true);
  };

  return (
    <div
      className={`${
        preview ? 'h-full overflow-y-auto' : 'min-h-screen'
      } bg-slate-950 text-slate-100 flex flex-col`}
    >
      <header className="px-4 py-3.5 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-blue-600 text-white flex items-center justify-center shrink-0">
            <Smartphone className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-sm font-bold tracking-tight text-white truncate">
              TECNOVA Escáner POS
            </h1>
            <p className="text-[11px] text-slate-400 truncate">{statusMessage}</p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {!preview && (
            <button
              type="button"
              onClick={() => setPairingOpen((prev) => !prev)}
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
              title="Vincular o cambiar PIN de computadora"
            >
              <QrCode className="w-3.5 h-3.5 text-blue-400" />
              <span className="hidden xs:inline">PC</span>
            </button>
          )}
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded-lg border shrink-0 ${
              connected
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
            }`}
          >
            {preview ? (
              <Smartphone className="w-3.5 h-3.5" />
            ) : connected ? (
              isUsbTransport ? (
                <Usb className="w-3.5 h-3.5" />
              ) : (
                <Wifi className="w-3.5 h-3.5" />
              )
            ) : (
              <WifiOff className="w-3.5 h-3.5" />
            )}
            {preview
              ? 'Vista previa'
              : connected
                ? isUsbTransport
                  ? 'USB en línea'
                  : 'En línea'
                : 'Sin enlace'}
          </span>
        </div>
      </header>

      <main className="flex-1 p-4 max-w-lg w-full mx-auto space-y-4">
        {!preview && !isInstalled && (
          <div className="bg-blue-950/60 border border-blue-800/70 rounded-xl p-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-white truncate">
                App Escáner de Punto de Venta
              </p>
              <p className="text-[11px] text-blue-200/80 truncate">
                Instala solo este escáner en tu teléfono.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleInstallApkClick()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold shrink-0 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Instalar App
            </button>
          </div>
        )}

        {!preview && (!connected || pairingOpen) && (
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-white">
                Vincular con TECNOVA en tu PC
              </p>
              {connected && (
                <button
                  type="button"
                  onClick={() => setPairingOpen(false)}
                  className="p-1 rounded text-slate-400 hover:text-white"
                  aria-label="Cerrar panel de enlace"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <input
              ref={pcQrInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => void handleScanPcQrPhoto(e)}
            />
            <div id="tecnova-mobile-pairing-reader" className="hidden" />

            <button
              type="button"
              disabled={pairingBusy}
              onClick={() => pcQrInputRef.current?.click()}
              className="w-full py-2.5 px-3 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-white inline-flex items-center justify-center gap-2 disabled:opacity-60 cursor-pointer"
            >
              <QrCode className="w-4 h-4 text-blue-400" />
              {pairingBusy ? 'Leyendo QR...' : 'Escanear QR mostrado en la PC'}
            </button>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                const cleanPin = manualPinInput.trim();
                if (!cleanPin) return;
                setPairingError(null);
                setPin(cleanPin);
                void verifyConnection(cleanPin).then((ok) => {
                  if (!ok) {
                    setPairingError(
                      'No se pudo conectar con ese PIN. Si estás fuera de la IP local de la PC, escanea el QR de enlace arriba.'
                    );
                  }
                });
              }}
              className="flex gap-2"
            >
              <div className="relative flex-1">
                <KeyRound className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  inputMode="numeric"
                  value={manualPinInput}
                  onChange={(e) => setManualPinInput(e.target.value)}
                  placeholder="PIN de 6 dígitos en PC..."
                  className="w-full pl-8 pr-3 py-2 text-xs font-mono bg-slate-950 border border-slate-800 rounded-lg text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <button
                type="submit"
                disabled={!manualPinInput.trim()}
                className="px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
              >
                Conectar
              </button>
            </form>

            {pairingError && (
              <p className="text-[11px] text-amber-300 bg-amber-950/50 border border-amber-800/60 rounded-lg p-2.5">
                {pairingError}
              </p>
            )}
          </div>
        )}
        {/* Target Destination on PC */}
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-slate-400">
            Enviar códigos escaneados a:
          </p>
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              aria-disabled={preview || undefined}
              tabIndex={preview ? -1 : undefined}
              onClick={() => {
                if (!preview) setTargetMode('pos');
              }}
              className={`p-3 rounded-xl border text-left transition-colors flex items-center gap-2.5 aria-disabled:cursor-default aria-disabled:opacity-70 ${
                targetMode === 'pos'
                  ? 'bg-blue-600 border-blue-500 text-white shadow-lg shadow-blue-950/50'
                  : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-700'
              }`}
            >
              <ShoppingCart className="w-5 h-5 shrink-0" />
              <div>
                <p className="text-xs font-bold">Punto de Ventas</p>
                <p className="text-[10px] opacity-80">Sumar al carrito POS</p>
              </div>
            </button>

            <button
              type="button"
              aria-disabled={preview || undefined}
              tabIndex={preview ? -1 : undefined}
              onClick={() => {
                if (!preview) setTargetMode('inventory');
              }}
              className={`p-3 rounded-xl border text-left transition-colors flex items-center gap-2.5 aria-disabled:cursor-default aria-disabled:opacity-70 ${
                targetMode === 'inventory'
                  ? 'bg-emerald-600 border-emerald-500 text-white shadow-lg shadow-emerald-950/50'
                  : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-700'
              }`}
            >
              <PackagePlus className="w-5 h-5 shrink-0" />
              <div>
                <p className="text-xs font-bold">Inventario</p>
                <p className="text-[10px] opacity-80">Registrar o editar</p>
              </div>
            </button>
          </div>
        </div>

        {/* Primary Photo Scan Action (works on iOS/Android HTTP LAN) */}
        <input
          ref={photoInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={handlePhotoCapture}
        />
        <div id="tecnova-mobile-file-reader" className="hidden" />

        <button
          type="button"
          aria-disabled={preview || photoBusy || sending || undefined}
          tabIndex={preview ? -1 : undefined}
          onClick={() => {
            if (!preview) photoInputRef.current?.click();
          }}
          className="w-full py-4 px-5 rounded-xl bg-white text-slate-950 hover:bg-slate-100 active:scale-[0.99] transition-all font-bold text-sm flex items-center justify-center gap-2.5 shadow-xl aria-disabled:opacity-60"
        >
          <Camera className="w-5 h-5 text-blue-700" />
          {photoBusy
            ? 'Leyendo código de barras...'
            : 'Escanear Código con Cámara del Teléfono'}
        </button>

        {/* Live Video Stream Option */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-3.5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-slate-300 inline-flex items-center gap-1.5">
              <Video className="w-4 h-4 text-blue-400" />
              Cámara continua en vivo
            </span>
            <button
              type="button"
              aria-disabled={preview || undefined}
              tabIndex={preview ? -1 : undefined}
              onClick={() => {
                if (!preview) setLiveCameraOpen((v) => !v);
              }}
              className="px-3 py-1 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-white aria-disabled:opacity-70"
            >
              {liveCameraOpen ? 'Cerrar cámara' : 'Activar Video'}
            </button>
          </div>

          {liveCameraOpen && (
            <div className="space-y-2">
              <div className="rounded-lg overflow-hidden bg-black border border-slate-800 min-h-[190px] relative flex items-center justify-center">
                <div id="tecnova-mobile-live-reader" className="w-full" />
                {preview ? (
                  <p className="text-xs text-slate-400 absolute">
                    Vista de cámara en vivo
                  </p>
                ) : !liveCameraActive && !liveCameraError ? (
                  <p className="text-xs text-slate-400 absolute">Iniciando video...</p>
                ) : null}
                {liveCameraActive && torchSupported && (
                  <button
                    type="button"
                    onClick={() => void handleToggleTorch()}
                    className={`absolute bottom-2 right-2 px-2.5 py-1 text-[11px] font-medium rounded-lg border inline-flex items-center gap-1 ${
                      torchOn
                        ? 'bg-amber-400 text-slate-950 border-amber-300'
                        : 'bg-slate-900/80 text-white border-slate-700'
                    }`}
                  >
                    <Flashlight className="w-3.5 h-3.5" />
                    {torchOn ? 'Luz ON' : 'Linterna'}
                  </button>
                )}
              </div>
            </div>
          )}

          {liveCameraError && (
            <div className="space-y-2">
              <p className="text-xs text-amber-300 bg-amber-950/50 border border-amber-800/60 rounded-lg p-2.5">
                {liveCameraError}
              </p>
              {!preview && !window.isSecureContext && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1' && (
                <button
                  type="button"
                  onClick={() => {
                    const params = new URLSearchParams(window.location.search);
                    params.set('mobile-scanner', '1');
                    params.set('transport', 'wifi');
                    params.set('httpsPort', String(httpsPort));
                    window.location.href = `https://${window.location.hostname}:${httpsPort}/?${params.toString()}`;
                  }}
                  className="w-full py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white"
                >
                  Abrir modo seguro HTTPS para usar la cámara
                </button>
              )}
            </div>
          )}
        </div>

        {/* Manual / Clipboard Entry */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (preview) return;
            if (!manualCode.trim()) return;
            void sendCodeToPc(manualCode, false);
            setManualCode('');
          }}
          className="flex gap-2"
        >
          <div className="relative flex-1">
            <Barcode className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={manualCode}
              readOnly={preview}
              aria-disabled={preview || undefined}
              tabIndex={preview ? -1 : undefined}
              onChange={(e) => setManualCode(e.target.value)}
              placeholder="Escribir o pegar código manualmente..."
              className="w-full pl-9 pr-3 py-2.5 text-sm font-mono bg-slate-900 border border-slate-800 rounded-xl text-white placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-600"
            />
          </div>
          <button
            type="submit"
            disabled={!preview && (sending || !manualCode.trim())}
            aria-disabled={preview || sending || !manualCode.trim() || undefined}
            tabIndex={preview ? -1 : undefined}
            className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 aria-disabled:opacity-50"
          >
            <Send className="w-3.5 h-3.5" />
            Enviar
          </button>
        </form>

        {/* Sent Scan History */}
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-3.5 space-y-2.5">
          <p className="text-xs font-semibold text-slate-300">
            Últimos códigos enviados ({history.length})
          </p>
          {history.length === 0 ? (
            <p className="text-xs text-slate-500">
              Aún no se han enviado lecturas en esta sesión.
            </p>
          ) : (
            <div className="space-y-2 max-h-60 overflow-y-auto">
              {history.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800"
                >
                  <div className="min-w-0">
                    <p className="text-xs font-mono font-bold text-white truncate">
                      {item.code}
                    </p>
                    <p
                      className={`text-[11px] truncate ${
                        item.ok ? 'text-emerald-400' : 'text-red-400'
                      }`}
                    >
                      {item.message}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <span className="text-[10px] font-mono text-slate-500 block">
                      {item.time}
                    </span>
                    {item.ok && (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 ml-auto mt-0.5" />
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </main>

      {showInstallGuide && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4"
          onClick={() => setShowInstallGuide(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-slate-900 border border-slate-700 p-5 space-y-3.5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-white">
                  Instalar TECNOVA Escáner POS
                </h2>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Crea la app directa del escáner de Punto de Venta en tu teléfono.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowInstallGuide(false)}
                className="p-1 text-slate-400 hover:text-white rounded-lg"
                aria-label="Cerrar guía"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {isIOS ? (
              <ol className="list-decimal pl-4 space-y-2 text-xs text-slate-300 leading-relaxed">
                <li>
                  Toca el botón <strong className="text-white">Compartir</strong> en la barra inferior de Safari.
                </li>
                <li>
                  Selecciona <strong className="text-white">Agregar a pantalla de inicio</strong> para guardar <strong>Escáner POS</strong>.
                </li>
              </ol>
            ) : (
              <ol className="list-decimal pl-4 space-y-2 text-xs text-slate-300 leading-relaxed">
                <li>
                  En Chrome de Android toca el menú <strong className="text-white">⋮</strong> arriba a la derecha.
                </li>
                <li>
                  Pulsa <strong className="text-white">Instalar aplicación</strong> o <strong className="text-white">Agregar a pantalla principal</strong>.
                </li>
                <li>
                  Para Wi-Fi o Anclaje USB, instala y confía el certificado de TECNOVA una vez, luego abre el enlace <strong className="text-white">HTTPS</strong>. No requiere Depuración USB.
                </li>
              </ol>
            )}

            <button
              type="button"
              onClick={() => setShowInstallGuide(false)}
              className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white cursor-pointer"
            >
              Entendido
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
