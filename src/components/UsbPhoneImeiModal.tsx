import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertCircle,
  Camera,
  CheckCircle2,
  Download,
  Plus,
  RefreshCw,
  Smartphone,
  Usb,
  X,
} from 'lucide-react';
import { formatCurrency, type Product } from '../types/store';
import {
  extractCodeToken,
  getLanBridgeBaseUrl,
  playScannerBeep,
} from './BarcodeQrToolkit';

export interface UsbDetectedPhone {
  id: string;
  platform: 'android' | 'ios' | 'usb';
  source: 'adb' | 'ideviceinfo' | 'modem' | 'pnp' | 'webserial';
  name: string;
  manufacturer: string;
  model: string;
  serial: string;
  imei: string;
  imei2: string;
  status:
    | 'ready'
    | 'unauthorized'
    | 'needs_adb'
    | 'needs_ios_tool'
    | 'no_imei'
    | 'offline';
  statusMessage: string;
}

export interface UsbPhoneScanReport {
  ok: boolean;
  supported: boolean;
  platform?: string;
  tools?: {
    adb: boolean;
    ideviceinfo: boolean;
  };
  devices: UsbDetectedPhone[];
  scannedAt?: number;
}

export function isValidImei15(value: string): boolean {
  if (!/^\d{15}$/.test(value) || /^0{15}$/.test(value)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    let digit = Number(value[i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(value[14]);
}

export function extractImeiToken(raw: string): string {
  const cleaned = extractCodeToken(raw);
  const matches = cleaned.match(/\d{15}/g) || [];
  const valid = matches.find((m) => isValidImei15(m));
  if (valid) return valid;
  if (matches[0]) return matches[0];
  return cleaned;
}

export async function detectUsbPhonesFromBridge(
  signal?: AbortSignal
): Promise<UsbPhoneScanReport | null> {
  const bridgeBase = getLanBridgeBaseUrl();
  if (!bridgeBase) return null;
  const res = await fetch(`${bridgeBase}/api/usb-phone/detect`, {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) {
    throw new Error('No se pudo consultar los teléfonos USB en esta PC.');
  }
  return (await res.json()) as UsbPhoneScanReport;
}

interface SerialPortLike {
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
}

export async function probePhoneViaWebSerial(): Promise<UsbDetectedPhone | null> {
  const nav = navigator as Navigator & {
    serial?: {
      requestPort(): Promise<SerialPortLike>;
    };
  };
  if (!nav.serial) {
    throw new Error(
      'Este navegador no soporta lectura USB directa (usa Google Chrome o Edge, o abre la app de escritorio).'
    );
  }

  const port = await nav.serial.requestPort();
  await port.open({ baudRate: 115200 });
  const writer = port.writable?.getWriter();
  const reader = port.readable?.getReader();
  let collected = '';

  try {
    if (writer) {
      await writer.write(new TextEncoder().encode('AT+CGSN\r\n'));
      writer.releaseLock();
    }
    if (reader) {
      const deadline = Date.now() + 900;
      while (Date.now() < deadline) {
        const readPromise = reader.read();
        const timeoutPromise = new Promise<{ value?: Uint8Array; done: boolean }>(
          (resolve) => setTimeout(() => resolve({ done: true }), 350)
        );
        const chunk = await Promise.race([readPromise, timeoutPromise]);
        if (chunk.value) {
          collected += new TextDecoder().decode(chunk.value);
          if (/\d{15}/.test(collected)) break;
        }
        if (chunk.done) break;
      }
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } finally {
    await port.close().catch(() => undefined);
  }

  const matches = collected.match(/\d{15}/g) || [];
  const imei = matches.find((m) => isValidImei15(m)) || matches[0] || '';
  if (!imei) {
    throw new Error(
      'El puerto seleccionado no respondió con un IMEI válido (AT+CGSN).'
    );
  }

  return {
    id: `webserial:${imei}`,
    platform: 'usb',
    source: 'webserial',
    name: 'Teléfono USB (Puerto Serial)',
    manufacturer: '',
    model: '',
    serial: '',
    imei,
    imei2: matches.find((m) => m !== imei && isValidImei15(m)) || '',
    status: 'ready',
    statusMessage: 'IMEI leído por puerto serial USB.',
  };
}

export function UsbPhoneImeiModal({
  isOpen,
  onClose,
  targetProductName,
  hasCartTarget,
  catalogPhones,
  onApplyImeiToTarget,
  onAddProductWithImei,
  onOpenCameraImeiScan,
}: {
  isOpen: boolean;
  onClose: () => void;
  targetProductName?: string;
  hasCartTarget: boolean;
  catalogPhones: Product[];
  onApplyImeiToTarget: (imei: string, device?: UsbDetectedPhone) => void;
  onAddProductWithImei: (
    product: Product,
    imei: string,
    device?: UsbDetectedPhone
  ) => void;
  onOpenCameraImeiScan: () => void;
}) {
  const [bridgeAvailable] = useState<boolean>(() =>
    Boolean(getLanBridgeBaseUrl())
  );
  const [scanning, setScanning] = useState(false);
  const [report, setReport] = useState<UsbPhoneScanReport | null>(null);
  const [webSerialDevices, setWebSerialDevices] = useState<UsbDetectedPhone[]>(
    []
  );
  const [error, setError] = useState<string | null>(null);
  const [selectedCatalogId, setSelectedCatalogId] = useState<string>('');
  const [manualFallbackImei, setManualFallbackImei] = useState('');
  const [installingAdb, setInstallingAdb] = useState(false);

  const runScan = useCallback(async () => {
    if (!bridgeAvailable) return;
    setScanning(true);
    setError(null);
    try {
      const data = await detectUsbPhonesFromBridge();
      if (data) {
        setReport(data);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'No se pudo consultar los puertos USB.'
      );
    } finally {
      setScanning(false);
    }
  }, [bridgeAvailable]);

  const handleInstallAdb = async () => {
    const bridgeBase = getLanBridgeBaseUrl();
    if (!bridgeBase || installingAdb) return;
    setInstallingAdb(true);
    setError(null);
    try {
      const res = await fetch(`${bridgeBase}/api/usb-phone/install-adb`, {
        method: 'POST',
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setError(
          data.error || 'No se pudo descargar Android ADB oficial.'
        );
      } else {
        await runScan();
      }
    } catch {
      setError('No se pudo conectar con el servicio local para instalar ADB.');
    } finally {
      setInstallingAdb(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setManualFallbackImei('');
    if (bridgeAvailable) {
      void runScan();
      const timer = setInterval(() => {
        void runScan();
      }, 4000);
      return () => clearInterval(timer);
    }
  }, [isOpen, bridgeAvailable, runScan]);

  const devices = useMemo(() => {
    const list = [...(report?.devices || []), ...webSerialDevices];
    return list;
  }, [report?.devices, webSerialDevices]);

  const readyDevice = useMemo(
    () => devices.find((d) => Boolean(d.imei)),
    [devices]
  );

  const suggestedCatalogProduct = useMemo(() => {
    if (catalogPhones.length === 0) return undefined;
    if (selectedCatalogId) {
      const explicit = catalogPhones.find((p) => p.id === selectedCatalogId);
      if (explicit) return explicit;
    }
    if (readyDevice) {
      const needle =
        `${readyDevice.manufacturer} ${readyDevice.model} ${readyDevice.name}`.toLowerCase();
      const match = catalogPhones.find((p) => {
        const hay = `${p.brand} ${p.model} ${p.name}`.toLowerCase();
        return (
          (readyDevice.model &&
            hay.includes(readyDevice.model.toLowerCase())) ||
          (readyDevice.manufacturer &&
            hay.includes(readyDevice.manufacturer.toLowerCase()) &&
            needle.split(/\s+/).some((w) => w.length > 2 && hay.includes(w)))
        );
      });
      if (match) return match;
    }
    return catalogPhones[0];
  }, [catalogPhones, readyDevice, selectedCatalogId]);

  if (!isOpen) return null;

  const handleUseImei = (imeiValue: string, device?: UsbDetectedPhone) => {
    const clean = extractImeiToken(imeiValue);
    if (!clean) return;
    playScannerBeep('ok');
    if (hasCartTarget) {
      onApplyImeiToTarget(clean, device);
      onClose();
      return;
    }
    if (suggestedCatalogProduct) {
      onAddProductWithImei(suggestedCatalogProduct, clean, device);
      onClose();
    }
  };

  const handleWebSerialScan = async () => {
    setError(null);
    setScanning(true);
    try {
      const detected = await probePhoneViaWebSerial();
      if (detected) {
        playScannerBeep('ok');
        setWebSerialDevices((prev) => [
          detected,
          ...prev.filter((d) => d.imei !== detected.imei),
        ]);
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'NotFoundError') {
        return;
      }
      setError(
        err instanceof Error
          ? err.message
          : 'No se pudo leer el puerto serial USB.'
      );
    } finally {
      setScanning(false);
    }
  };

  const supportsWebSerial =
    typeof navigator !== 'undefined' && 'serial' in navigator;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-3 sm:p-4 overflow-y-auto">
      <motion.div
        initial={{ opacity: 0, scale: 0.97, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
        className="bg-white border border-slate-200 rounded-xl max-w-xl w-full overflow-hidden shadow-2xl my-auto max-h-[92vh] flex flex-col"
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-blue-50 text-blue-700 flex items-center justify-center shrink-0">
              <Usb className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-slate-900 truncate">
                Detectar IMEI de Teléfono Conectado (USB)
              </h2>
              <p className="text-xs text-slate-500 truncate">
                {hasCartTarget && targetProductName
                  ? `Asignar IMEI a: ${targetProductName}`
                  : 'Conecta el teléfono encendido por cable USB para leer su IMEI'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 transition-colors shrink-0"
            aria-label="Cerrar detector USB"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {bridgeAvailable && (
                <button
                  type="button"
                  disabled={scanning}
                  onClick={() => void runScan()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg disabled:opacity-50"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`}
                  />
                  {scanning ? 'Buscando USB...' : 'Detectar USB ahora'}
                </button>
              )}
              {supportsWebSerial && (
                <button
                  type="button"
                  disabled={scanning}
                  onClick={() => void handleWebSerialScan()}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg disabled:opacity-50"
                >
                  <Usb className="w-3.5 h-3.5 text-blue-700" />
                  Leer puerto COM / Módem
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenCameraImeiScan();
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-blue-800 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-lg"
            >
              <Camera className="w-3.5 h-3.5" />
              Escanear *#06# con cámara
            </button>
          </div>

          {!bridgeAvailable && (
            <div className="p-3 rounded-xl border border-amber-200 bg-amber-50 text-xs text-amber-900 space-y-1">
              <p className="font-semibold">
                Lectura automática ADB/iOS disponible en la app de Windows (.exe)
              </p>
              <p>
                En el navegador web puedes leer el IMEI desde un puerto Módem USB (Chrome/Edge) o tocando{' '}
                <strong className="font-semibold">Escanear *#06# con cámara</strong> para leer el código de barras en la pantalla del teléfono.
              </p>
            </div>
          )}

          {error && (
            <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {!hasCartTarget && catalogPhones.length > 0 && (
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-700">
                Producto smartphone al que se agregará el IMEI al venderlo
              </span>
              <select
                value={suggestedCatalogProduct?.id || ''}
                onChange={(e) => setSelectedCatalogId(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800"
              >
                {catalogPhones.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} — {formatCurrency(p.salePrice)} ({p.stock} disp.)
                  </option>
                ))}
              </select>
            </label>
          )}

          {devices.length === 0 ? (
            <div className="p-6 rounded-xl border border-dashed border-slate-200 bg-slate-50 text-center space-y-2">
              <Smartphone className="w-8 h-8 text-slate-300 mx-auto" />
              <p className="text-xs font-semibold text-slate-700">
                {scanning
                  ? 'Buscando teléfonos conectados por cable USB...'
                  : 'No se detectó ningún teléfono conectado por USB'}
              </p>
              <p className="text-[11px] text-slate-500 max-w-md mx-auto leading-relaxed">
                Conecta el teléfono encendido con un cable USB de datos. Para Android activa{' '}
                <strong className="text-slate-700">Depuración USB</strong> (ADB) para leer el IMEI al instante; si es un equipo sellado o sin depuración, marca{' '}
                <span className="font-mono font-semibold text-slate-700">*#06#</span> en el teclado del teléfono y usa{' '}
                <strong className="text-slate-700">Escanear *#06# con cámara</strong>.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {devices.map((device) => (
                <div
                  key={device.id}
                  className={`p-3.5 rounded-xl border space-y-2.5 ${
                    device.imei
                      ? 'bg-emerald-50/70 border-emerald-200'
                      : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <Smartphone
                          className={`w-4 h-4 shrink-0 ${
                            device.imei ? 'text-emerald-700' : 'text-slate-500'
                          }`}
                        />
                        <h3 className="text-sm font-semibold text-slate-900 truncate">
                          {device.name}
                        </h3>
                      </div>
                      <p className="text-[11px] text-slate-600 mt-0.5">
                        {device.statusMessage}
                      </p>
                      {device.serial && (
                        <p className="text-[10px] font-mono text-slate-500 mt-0.5">
                          Serie / Puerto: {device.serial}
                        </p>
                      )}
                    </div>
                    <span
                      className={`px-2 py-0.5 text-[10px] font-semibold rounded border shrink-0 ${
                        device.imei
                          ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                          : 'bg-amber-100 text-amber-800 border-amber-200'
                      }`}
                    >
                      {device.imei ? 'IMEI listo' : 'Requiere acción'}
                    </span>
                  </div>

                  {device.imei && (
                    <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-emerald-200/70">
                      <div className="flex-1 min-w-[180px] space-y-1">
                        <div className="flex items-center gap-1.5 text-xs font-mono font-bold text-emerald-950">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span>IMEI 1: {device.imei}</span>
                        </div>
                        {device.imei2 && (
                          <div className="text-[11px] font-mono text-emerald-900 pl-5">
                            IMEI 2: {device.imei2}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={!hasCartTarget && !suggestedCatalogProduct}
                          onClick={() => handleUseImei(device.imei, device)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg disabled:opacity-50"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          {hasCartTarget
                            ? 'Agregar IMEI 1 al carrito'
                            : 'Vender con IMEI 1'}
                        </button>
                        {device.imei2 && (
                          <button
                            type="button"
                            disabled={!hasCartTarget && !suggestedCatalogProduct}
                            onClick={() => handleUseImei(device.imei2, device)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-emerald-900 bg-white border border-emerald-300 hover:bg-emerald-100 rounded-lg disabled:opacity-50"
                          >
                            Usar IMEI 2
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {bridgeAvailable && report?.tools && (
            <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-600 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-semibold text-slate-800">
                  Estado de controladores locales para lectura automática por cable
                </p>
                {!report.tools.adb && (
                  <button
                    type="button"
                    disabled={installingAdb}
                    onClick={() => void handleInstallAdb()}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md disabled:opacity-50"
                  >
                    <Download className="w-3 h-3" />
                    {installingAdb
                      ? 'Descargando ADB oficial...'
                      : 'Instalar ADB oficial en TECNOVA'}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-3">
                <span>
                  Android (ADB):{' '}
                  <strong
                    className={
                      report.tools.adb ? 'text-emerald-700' : 'text-amber-700'
                    }
                  >
                    {report.tools.adb
                      ? 'Incluido y listo en TECNOVA'
                      : 'No encontrado en esta PC'}
                  </strong>
                </span>
                <span>
                  iPhone (libimobiledevice):{' '}
                  <strong
                    className={
                      report.tools.ideviceinfo
                        ? 'text-emerald-700'
                        : 'text-slate-700'
                    }
                  >
                    {report.tools.ideviceinfo
                      ? 'Detectado en la PC'
                      : 'Opcional para iOS por cable'}
                  </strong>
                </span>
              </div>
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleUseImei(manualFallbackImei);
            }}
            className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200"
          >
            <input
              type="text"
              maxLength={40}
              value={manualFallbackImei}
              onChange={(e) => setManualFallbackImei(e.target.value)}
              placeholder="O pega/escribe el IMEI manualmente (15 dígitos)..."
              className="flex-1 min-w-[200px] px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-700"
            />
            <button
              type="submit"
              disabled={
                !manualFallbackImei.trim() ||
                (!hasCartTarget && !suggestedCatalogProduct)
              }
              className="px-3.5 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg disabled:opacity-50"
            >
              Aplicar IMEI
            </button>
          </form>
        </div>
      </motion.div>
    </div>
  );
}
