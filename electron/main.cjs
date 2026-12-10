const { app, BrowserWindow, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const selfsigned = require('selfsigned');

const APP_PORT = 41731;
const LAN_BRIDGE_PORT = 41732;
const LAN_HTTPS_PORT = 41733;
const DIST_DIR = path.join(__dirname, '..', 'dist');
let SESSION_PIN = String(crypto.randomInt(100000, 999999));

async function loadOrCreateSessionPin() {
  try {
    const pinFile = path.join(app.getPath('userData'), 'lan-scanner-pin.txt');
    if (fs.existsSync(pinFile)) {
      const saved = (await fs.promises.readFile(pinFile, 'utf8')).trim();
      if (/^\d{6}$/.test(saved)) {
        SESSION_PIN = saved;
        return SESSION_PIN;
      }
    }
    await fs.promises.mkdir(app.getPath('userData'), { recursive: true });
    await fs.promises.writeFile(pinFile, SESSION_PIN, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // fallback to in-memory random pin
  }
  return SESSION_PIN;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.cer': 'application/pkix-cert',
};

let server = null;
let lanServer = null;
let lanHttpsServer = null;
let activeLanPort = null;
let activeLanHttpsPort = null;
let activeAppPort = null;
let lastPhonePingAt = 0;
let totalLanScans = 0;
const sseClients = new Set();
let mainWindow = null;
let caCertificate = null;
let caPrivateKey = null;
let caFingerprint = null;
let serverCertificate = null;
let serverCertificateIps = [];
let updatePromptOpen = false;
let updateWindow = null;
let mandatoryUpdateActive = false;
let updateDownloadStarted = false;
let updateReadyToInstall = false;
let updateTargetVersion = '';
let lastUpdateUiPayload = null;
let activeAdbPath = null;
let pendingLegacyMigrationJson = null;
let legacyMigrationResolve = null;

function getMigrationFlagPath() {
  return path.join(app.getPath('userData'), 'migrated-localhost-v1.flag');
}

function isAllowedAuthPopupUrl(rawUrl) {
  if (!rawUrl || rawUrl === 'about:blank') return true;
  if (
    rawUrl.startsWith('http://localhost:') ||
    rawUrl.startsWith('http://127.0.0.1:') ||
    rawUrl.startsWith('blob:') ||
    rawUrl.startsWith('data:')
  ) {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'biblioteca-inatec.firebaseapp.com' ||
      host === 'accounts.google.com' ||
      host.endsWith('.accounts.google.com') ||
      host === 'apis.google.com' ||
      host === 'www.google.com' ||
      host === 'accounts.youtube.com'
    );
  } catch {
    return false;
  }
}

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;

function formatBytesToMb(bytes) {
  const num = Number(bytes || 0);
  if (!Number.isFinite(num) || num <= 0) return '0.0 MB';
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDownloadSpeed(bytesPerSecond) {
  const speed = Number(bytesPerSecond || 0);
  if (!Number.isFinite(speed) || speed <= 0) return '';
  if (speed >= 1024 * 1024) {
    return `${(speed / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${Math.round(speed / 1024)} KB/s`;
}

function buildMandatoryUpdateHtml(version) {
  const safeVersion = String(version || '').replace(/[<>&"']/g, '');
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<title>Actualizando TECNOVA</title>
<style>
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #0f172a; color: #f8fafc; overflow: hidden; user-select: none; }
  .wrap { height: 100%; padding: 24px 26px; display: flex; flex-direction: column; justify-content: space-between; background: radial-gradient(circle at top right, rgba(37, 99, 235, 0.22), transparent 55%), #0f172a; }
  .badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: rgba(59, 130, 246, 0.16); border: 1px solid rgba(96, 165, 250, 0.35); color: #93c5fd; font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; width: fit-content; }
  h1 { margin: 12px 0 6px; font-size: 18px; font-weight: 700; color: #ffffff; }
  .sub { margin: 0; font-size: 12.5px; color: #94a3b8; line-height: 1.45; }
  .progress-card { margin-top: 18px; background: rgba(15, 23, 42, 0.7); border: 1px solid rgba(148, 163, 184, 0.22); border-radius: 14px; padding: 14px 16px; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 12px; margin-bottom: 8px; }
  .pct { font-weight: 700; font-size: 14px; color: #60a5fa; font-variant-numeric: tabular-nums; }
  .status { color: #e2e8f0; font-weight: 600; }
  .track { width: 100%; height: 10px; border-radius: 999px; background: #1e293b; overflow: hidden; }
  .fill { height: 100%; width: 0%; border-radius: 999px; background: linear-gradient(90deg, #2563eb, #38bdf8); transition: width 0.2s ease; }
  .meta { margin-top: 8px; display: flex; justify-content: space-between; font-size: 11px; color: #94a3b8; font-variant-numeric: tabular-nums; }
  .error-box { display: none; margin-top: 12px; padding: 10px 12px; border-radius: 10px; background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(248, 113, 113, 0.4); color: #fecaca; font-size: 12px; line-height: 1.4; }
  .actions { display: none; margin-top: 14px; gap: 8px; justify-content: flex-end; }
  .btn { border: 0; border-radius: 10px; padding: 9px 14px; font-size: 12px; font-weight: 600; cursor: pointer; }
  .btn-primary { background: #2563eb; color: #ffffff; }
  .btn-primary:hover { background: #1d4ed8; }
  .btn-ghost { background: #1e293b; color: #cbd5e1; border: 1px solid #334155; }
  .btn-ghost:hover { background: #334155; color: #ffffff; }
</style>
</head>
<body>
  <div class="wrap">
    <div>
      <div class="badge">Actualización Obligatoria · v${safeVersion}</div>
      <h1 id="title">Descargando nueva versión de TECNOVA</h1>
      <p class="sub" id="subtitle">TECNOVA se cerrará automáticamente al completar la descarga e instalar la actualización. Ábrelo de nuevo cuando termine.</p>

      <div class="progress-card">
        <div class="row">
          <span class="status" id="status">Iniciando descarga...</span>
          <span class="pct" id="pct">0%</span>
        </div>
        <div class="track"><div class="fill" id="fill"></div></div>
        <div class="meta">
          <span id="bytes">0.0 MB / -- MB</span>
          <span id="speed"></span>
        </div>
      </div>

      <div class="error-box" id="errorBox"></div>
    </div>

    <div class="actions" id="actions">
      <button type="button" class="btn btn-ghost" id="btnQuit" onclick="window.location.hash='quit-' + Date.now()">Salir</button>
      <button type="button" class="btn btn-primary" id="btnRetry" onclick="window.location.hash='retry-' + Date.now()">Reintentar descarga</button>
      <button type="button" class="btn btn-primary" id="btnInstall" style="display:none" onclick="window.location.hash='install-' + Date.now()">Instalar y cerrar</button>
    </div>
  </div>
<script>
  window.__setUpdateUi = function(payload) {
    var pct = Math.max(0, Math.min(100, Number(payload.percent || 0)));
    document.getElementById('pct').textContent = Math.round(pct) + '%';
    document.getElementById('fill').style.width = pct.toFixed(1) + '%';
    if (payload.status) document.getElementById('status').textContent = payload.status;
    if (payload.bytesText) document.getElementById('bytes').textContent = payload.bytesText;
    if (payload.speedText !== undefined) document.getElementById('speed').textContent = payload.speedText;
    var errBox = document.getElementById('errorBox');
    var actions = document.getElementById('actions');
    var btnRetry = document.getElementById('btnRetry');
    var btnQuit = document.getElementById('btnQuit');
    var btnInstall = document.getElementById('btnInstall');
    if (payload.state === 'error') {
      errBox.style.display = 'block';
      errBox.textContent = payload.error || 'No se pudo descargar la actualización. Verifica tu conexión a internet.';
      actions.style.display = 'flex';
      btnRetry.style.display = 'inline-block';
      btnQuit.style.display = 'inline-block';
      btnInstall.style.display = 'none';
    } else if (payload.state === 'ready') {
      errBox.style.display = 'none';
      actions.style.display = 'flex';
      btnRetry.style.display = 'none';
      btnQuit.style.display = 'none';
      btnInstall.style.display = 'inline-block';
    } else {
      errBox.style.display = 'none';
      actions.style.display = 'none';
    }
  };
</script>
</body>
</html>`;
}

function pushUpdateWindowState(payload) {
  lastUpdateUiPayload = payload;
  if (!updateWindow || updateWindow.isDestroyed()) return;
  const serialized = JSON.stringify(payload);
  void updateWindow.webContents
    .executeJavaScript(`window.__setUpdateUi && window.__setUpdateUi(${serialized});`)
    .catch(() => {
      // ignore if window is closing
    });
}

function destroyMandatoryUpdateWindow() {
  if (updateWindow && !updateWindow.isDestroyed()) {
    try {
      updateWindow.setClosable(true);
    } catch {
      // ignore
    }
    updateWindow.destroy();
  }
  updateWindow = null;
}

function triggerQuitAndInstall() {
  mandatoryUpdateActive = true;
  updateDownloadStarted = false;
  destroyMandatoryUpdateWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setProgressBar(-1);
    mainWindow.setEnabled(false);
    mainWindow.setSkipTaskbar(true);
    mainWindow.hide();
  }
  autoUpdater.quitAndInstall(true, false);
}

function openMandatoryUpdateWindow(version) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  updateTargetVersion = String(version || updateTargetVersion || '');
  mandatoryUpdateActive = true;

  try {
    mainWindow.setEnabled(false);
    mainWindow.setSkipTaskbar(true);
    mainWindow.hide();
  } catch (error) {
    console.error('No se pudo ocultar la ventana principal al actualizar:', error);
  }

  if (updateWindow && !updateWindow.isDestroyed()) {
    updateWindow.focus();
    return;
  }

  const iconPath = path.join(DIST_DIR, 'pwa-512x512.png');
  updateWindow = new BrowserWindow({
    width: 480,
    height: 310,
    show: false,
    closable: false,
    minimizable: false,
    maximizable: false,
    resizable: false,
    autoHideMenuBar: true,
    title: 'Actualizando TECNOVA',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#0f172a',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  updateWindow.setMenuBarVisibility(false);

  updateWindow.webContents.on('did-finish-load', () => {
    if (lastUpdateUiPayload) {
      pushUpdateWindowState(lastUpdateUiPayload);
    }
    if (updateWindow && !updateWindow.isDestroyed()) {
      updateWindow.show();
      updateWindow.focus();
    }
  });

  updateWindow.webContents.on('did-navigate-in-page', (_event, url) => {
    const hash = (url.split('#')[1] || '').trim();
    if (hash.startsWith('retry-')) {
      if (!updateDownloadStarted && !updateReadyToInstall) {
        updateDownloadStarted = true;
        pushUpdateWindowState({
          state: 'downloading',
          percent: 0,
          status: 'Reintentando descarga...',
          bytesText: '0.0 MB / -- MB',
          speedText: '',
        });
        void autoUpdater.downloadUpdate().catch(() => {
          updateDownloadStarted = false;
          void autoUpdater.checkForUpdates().catch((err) => {
            pushUpdateWindowState({
              state: 'error',
              percent: 0,
              status: 'Error al descargar',
              error: err instanceof Error ? err.message : 'Error de red al descargar.',
            });
          });
        });
      }
    } else if (hash.startsWith('quit-')) {
      mandatoryUpdateActive = false;
      destroyMandatoryUpdateWindow();
      app.quit();
    } else if (hash.startsWith('install-')) {
      triggerQuitAndInstall();
    }
  });

  updateWindow.on('close', (event) => {
    if (mandatoryUpdateActive) {
      event.preventDefault();
    }
  });

  updateWindow.on('closed', () => {
    updateWindow = null;
  });

  const html = buildMandatoryUpdateHtml(updateTargetVersion);
  void updateWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

autoUpdater.on('update-available', (info) => {
  if (!mainWindow || updatePromptOpen) return;
  updatePromptOpen = true;
  updateReadyToInstall = false;
  openMandatoryUpdateWindow(info.version);

  if (!updateDownloadStarted) {
    updateDownloadStarted = true;
    pushUpdateWindowState({
      state: 'downloading',
      percent: 0,
      status: `Descargando v${info.version}...`,
      bytesText: 'Preparando paquetes...',
      speedText: '',
    });
    void autoUpdater.downloadUpdate().catch((error) => {
      updateDownloadStarted = false;
      console.error('No se pudo iniciar la descarga de la actualización:', error);
      pushUpdateWindowState({
        state: 'error',
        percent: 0,
        status: 'Descarga interrumpida',
        error: 'No se pudo iniciar la descarga. Revisa tu conexión a internet e intenta de nuevo.',
      });
    });
  }
  updatePromptOpen = false;
});

autoUpdater.on('download-progress', (progressObj) => {
  if (!mandatoryUpdateActive) return;
  const percent = Math.max(0, Math.min(100, Number(progressObj.percent || 0)));
  const transferred = formatBytesToMb(progressObj.transferred);
  const total = formatBytesToMb(progressObj.total);
  const speedText = formatDownloadSpeed(progressObj.bytesPerSecond);

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setProgressBar(percent / 100);
  }
  if (updateWindow && !updateWindow.isDestroyed()) {
    updateWindow.setProgressBar(percent / 100);
  }

  pushUpdateWindowState({
    state: 'downloading',
    percent,
    status: `Descargando v${updateTargetVersion}...`,
    bytesText: `${transferred} / ${total}`,
    speedText,
  });
});

autoUpdater.on('update-downloaded', (info) => {
  updateDownloadStarted = false;
  updateReadyToInstall = true;
  updateTargetVersion = String(info.version || updateTargetVersion || '');

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setProgressBar(1);
  }
  if (updateWindow && !updateWindow.isDestroyed()) {
    updateWindow.setProgressBar(1);
  }

  pushUpdateWindowState({
    state: 'ready',
    percent: 100,
    status: `v${updateTargetVersion} lista · Cerrando TECNOVA e instalando...`,
    bytesText: 'Descarga completada al 100%',
    speedText: '',
  });

  setTimeout(() => {
    triggerQuitAndInstall();
  }, 900);
});

autoUpdater.on('error', (error) => {
  console.error('Error al comprobar o descargar actualizaciones:', error);
  updateDownloadStarted = false;
  if (mandatoryUpdateActive && updateWindow && !updateWindow.isDestroyed()) {
    pushUpdateWindowState({
      state: 'error',
      percent: 0,
      status: 'Error al descargar actualización',
      error:
        'No se pudo completar la descarga de la nueva versión. Verifica tu conexión a internet y pulsa Reintentar.',
    });
  }
});

function scheduleUpdateChecks() {
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_DIR) return;
  const checkForUpdates = () => {
    if (updateDownloadStarted || updateReadyToInstall) return;
    void autoUpdater.checkForUpdates().catch((error) => {
      console.error('No se pudo comprobar si hay actualizaciones:', error);
    });
  };
  setTimeout(checkForUpdates, 1500);
  setInterval(checkForUpdates, 6 * 60 * 60 * 1000);
}

function isPrivate172(addr) {
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  const second = Number(parts[1]);
  return parts[0] === '172' && second >= 16 && second <= 31;
}

function isUsbTetherAdapter(name, addr) {
  if (
    /\b(rndis|remote ndis|usb.*ethernet|usb.*network|apple mobile device|android.*tether|tethering|usblan)\b/i.test(
      name
    )
  ) {
    return true;
  }
  if (addr.startsWith('192.168.42.') || addr.startsWith('172.20.10.')) {
    return true;
  }
  return false;
}

function isVirtualOrVpnAdapter(name, addr) {
  if (isUsbTetherAdapter(name, addr)) {
    return false;
  }
  if (
    /virtual|vmware|vbox|virtualbox|hyper-v|vethernet|docker|wsl|tailscale|zerotier|hamachi|radmin|wireguard|nordlynx|proton|openvpn|\btun\b|\btap\b|wintun|npcap|bluetooth|loopback|local area connection\*/i.test(
      name
    )
  ) {
    return true;
  }
  if (addr.startsWith('192.168.56.') || addr.startsWith('192.168.137.')) {
    return true;
  }
  if (addr.startsWith('25.') || addr.startsWith('26.')) {
    return true;
  }
  if (addr.startsWith('100.')) {
    const second = Number(addr.split('.')[1]);
    if (second >= 64 && second <= 127) return true;
  }
  return false;
}

function getLanInterfaceList() {
  const interfaces = os.networkInterfaces();
  const seenIps = new Set();
  const candidates = [];

  for (const [name, list] of Object.entries(interfaces)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || item.family !== 'IPv4' || item.internal) continue;
      const addr = item.address;
      if (!addr || addr.startsWith('169.254.') || addr === '0.0.0.0') continue;

      const usb = isUsbTetherAdapter(name, addr);
      const virtual = isVirtualOrVpnAdapter(name, addr);
      let score = 10;
      if (addr.startsWith('192.168.')) score = 100;
      else if (addr.startsWith('10.')) score = 85;
      else if (isPrivate172(addr)) score = 70;

      if (/wi-?fi|wlan|wireless|inal[aá]mbric/i.test(name)) score += 30;
      else if (usb) score += 22;
      else if (/ethernet|lan|red/i.test(name)) score += 20;

      if (virtual) score -= 120;

      candidates.push({ ip: addr, name, virtual, usb, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const unique = [];
  for (const candidate of candidates) {
    if (seenIps.has(candidate.ip)) continue;
    seenIps.add(candidate.ip);
    unique.push({
      ip: candidate.ip,
      name: candidate.name,
      virtual: candidate.virtual,
      usb: candidate.usb,
      recommended: !candidate.virtual && unique.every((item) => item.virtual),
    });
  }
  return unique;
}

function getLanIpv4Addresses() {
  return getLanInterfaceList().map((item) => item.ip);
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(payload));
}

async function loadOrCreateLocalCa() {
  const certificateDirectory = path.join(app.getPath('userData'), 'lan-scanner-certificates');
  await fs.promises.mkdir(certificateDirectory, { recursive: true });
  const certificatePath = path.join(certificateDirectory, 'ca-cert.pem');
  const privateKeyPath = path.join(certificateDirectory, 'ca-key.pem');

  if (fs.existsSync(certificatePath) && fs.existsSync(privateKeyPath)) {
    caCertificate = await fs.promises.readFile(certificatePath, 'utf8');
    caPrivateKey = await fs.promises.readFile(privateKeyPath, 'utf8');
  } else {
    const notAfterDate = new Date();
    notAfterDate.setFullYear(notAfterDate.getFullYear() + 10);
    const ca = await selfsigned.generate(
      [{ name: 'commonName', value: 'TECNOVA Local Scanner CA' }],
      {
        keySize: 2048,
        algorithm: 'sha256',
        notAfterDate,
        extensions: [
          { name: 'basicConstraints', cA: true, critical: true },
          {
            name: 'keyUsage',
            keyCertSign: true,
            cRLSign: true,
            critical: true,
          },
        ],
      }
    );
    caCertificate = ca.cert;
    caPrivateKey = ca.private;
    await fs.promises.writeFile(certificatePath, caCertificate, { encoding: 'utf8', mode: 0o600 });
    await fs.promises.writeFile(privateKeyPath, caPrivateKey, { encoding: 'utf8', mode: 0o600 });
  }

  caFingerprint = new crypto.X509Certificate(caCertificate).fingerprint256;
}

async function updateServerCertificate(ips) {
  const certificateIps = Array.from(new Set(ips));
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...certificateIps.map((ip) => ({ type: 7, ip })),
  ];
  const notAfterDate = new Date();
  notAfterDate.setFullYear(notAfterDate.getFullYear() + 2);
  const leaf = await selfsigned.generate(
    [{ name: 'commonName', value: certificateIps[0] || 'localhost' }],
    {
      keySize: 2048,
      algorithm: 'sha256',
      notAfterDate,
      ca: { key: caPrivateKey, cert: caCertificate },
      extensions: [
        { name: 'basicConstraints', cA: false, critical: true },
        {
          name: 'keyUsage',
          digitalSignature: true,
          keyEncipherment: true,
          critical: true,
        },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    }
  );
  serverCertificate = { key: leaf.private, cert: leaf.cert };
  serverCertificateIps = certificateIps;
  if (lanHttpsServer) {
    lanHttpsServer.setSecureContext(serverCertificate);
  }
}

async function refreshServerCertificateForLanIps() {
  const ips = getLanIpv4Addresses();
  if (
    ips.length !== serverCertificateIps.length ||
    ips.some((ip, index) => ip !== serverCertificateIps[index])
  ) {
    await updateServerCertificate(ips);
  }
  return ips;
}

function serveCaCertificate(res) {
  const certificate = new crypto.X509Certificate(caCertificate);
  res.writeHead(200, {
    'Content-Type': 'application/pkix-cert',
    'Content-Length': certificate.raw.length,
    'Content-Disposition': 'attachment; filename="tecnova-local-scanner-ca.cer"',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(certificate.raw);
}

function broadcastScanEvent(eventPayload) {
  const serialized = `event: scan\ndata: ${JSON.stringify(eventPayload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(serialized);
    } catch {
      sseClients.delete(client);
    }
  }
}

function execFileAsync(command, args, timeoutMs = 3500) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 512 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      }
    );
  });
}

function isValidImei15(value) {
  if (!/^\d{15}$/.test(value)) return false;
  if (/^0{15}$/.test(value)) return false;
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

function extractImeisFromText(rawText) {
  const matches = String(rawText || '').match(/\d{15}/g) || [];
  const valid = [];
  const seen = new Set();
  for (const token of matches) {
    if (!seen.has(token) && isValidImei15(token)) {
      seen.add(token);
      valid.push(token);
    }
  }
  return valid;
}

function decodeAdbParcelString(rawText) {
  const text = String(rawText || '');
  const lines = text.split(/\r?\n/);
  let decoded = '';
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx < 0) continue;
    const afterColon = line.slice(colonIdx + 1);
    const quoteIdx = afterColon.indexOf("'");
    const hexPart = quoteIdx >= 0 ? afterColon.slice(0, quoteIdx) : afterColon;
    const words = hexPart.trim().match(/\b[0-9a-fA-F]{8}\b/g);
    if (!words) continue;
    for (const word of words) {
      const val = parseInt(word, 16);
      const c1 = val & 0xffff;
      const c2 = (val >>> 16) & 0xffff;
      if (c1 >= 0x20 && c1 <= 0x7e) decoded += String.fromCharCode(c1);
      if (c2 >= 0x20 && c2 <= 0x7e) decoded += String.fromCharCode(c2);
    }
  }
  const direct = extractImeisFromText(decoded);
  if (direct.length > 0) return direct[0];
  const quoted = text.replace(/[^0-9]/g, '');
  const fallback = extractImeisFromText(quoted);
  return fallback[0] || '';
}

async function resolveExecutable(binaryNames, extraPaths) {
  for (const candidate of extraPaths) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
  for (const bin of binaryNames) {
    const res = await execFileAsync(lookupCmd, [bin], 1500);
    if (res.ok) {
      const firstLine = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (firstLine && fs.existsSync(firstLine)) {
        return firstLine;
      }
    }
  }
  return null;
}

function getUserToolsDir() {
  return path.join(app.getPath('userData'), 'tools');
}

function getAdbSearchPaths() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const userProfile = process.env.USERPROFILE || '';
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const resources = process.resourcesPath || '';
  return [
    resources ? path.join(resources, 'tools', 'adb.exe') : '',
    path.join(getUserToolsDir(), 'adb.exe'),
    path.join(__dirname, '..', 'electron-tools', 'adb.exe'),
    path.join(__dirname, 'tools', 'adb.exe'),
    localAppData ? path.join(localAppData, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : '',
    userProfile ? path.join(userProfile, 'platform-tools', 'adb.exe') : '',
    userProfile ? path.join(userProfile, 'scoop', 'shims', 'adb.exe') : '',
    localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'adb.exe') : '',
    path.join(programFiles, 'Android', 'platform-tools', 'adb.exe'),
    'C:\\platform-tools\\adb.exe',
    'C:\\adb\\adb.exe',
  ];
}

async function installOfficialWindowsAdb() {
  if (process.platform !== 'win32') {
    return {
      ok: false,
      error: 'La descarga automática de adb.exe aplica únicamente en Windows.',
    };
  }
  const targetDir = getUserToolsDir();
  await fs.promises.mkdir(targetDir, { recursive: true });
  const psScript = `
$ErrorActionPreference = 'Stop'
$zipPath = Join-Path $env:TEMP ('tecnova-pt-' + [guid]::NewGuid().ToString('N') + '.zip')
$extractDir = Join-Path $env:TEMP ('tecnova-pt-' + [guid]::NewGuid().ToString('N'))
$targetDir = '${targetDir.replace(/'/g, "''")}'
try {
  Invoke-WebRequest -Uri 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip' -OutFile $zipPath -UseBasicParsing
  Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
  New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
  Copy-Item (Join-Path $extractDir 'platform-tools\\adb.exe') (Join-Path $targetDir 'adb.exe') -Force
  Copy-Item (Join-Path $extractDir 'platform-tools\\AdbWinApi.dll') (Join-Path $targetDir 'AdbWinApi.dll') -Force
  Copy-Item (Join-Path $extractDir 'platform-tools\\AdbWinUsbApi.dll') (Join-Path $targetDir 'AdbWinUsbApi.dll') -Force
} finally {
  Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
  Remove-Item $extractDir -Recurse -Force -ErrorAction SilentlyContinue
}
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const res = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    90000
  );
  const installedAdb = path.join(targetDir, 'adb.exe');
  if (!res.ok || !fs.existsSync(installedAdb)) {
    return {
      ok: false,
      error:
        'No se pudo descargar Android Platform-Tools. Verifica tu conexión a internet.',
    };
  }
  activeAdbPath = installedAdb;
  return {
    ok: true,
    path: installedAdb,
    message: 'Android ADB oficial instalado correctamente en TECNOVA.',
  };
}

function getIosToolSearchPaths(exeName) {
  const localAppData = process.env.LOCALAPPDATA || '';
  const userProfile = process.env.USERPROFILE || '';
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const resources = process.resourcesPath || '';
  return [
    resources ? path.join(resources, 'tools', exeName) : '',
    path.join(__dirname, 'tools', exeName),
    userProfile ? path.join(userProfile, 'scoop', 'shims', exeName) : '',
    localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Links', exeName) : '',
    path.join(programFiles, 'libimobiledevice', exeName),
    path.join(programFilesX86, 'libimobiledevice', exeName),
    'C:\\libimobiledevice\\' + exeName,
  ];
}

async function detectAndroidViaAdb(adbPath) {
  if (!adbPath) return [];
  activeAdbPath = adbPath;
  const listRes = await execFileAsync(adbPath, ['devices', '-l'], 3000);
  if (!listRes.ok && !listRes.stdout) return [];
  const lines = listRes.stdout.split(/\r?\n/).slice(1);
  const devices = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || !state) continue;

    const modelMatch = line.match(/model:([^\s]+)/);
    const rawModel = modelMatch ? modelMatch[1].replace(/_/g, ' ') : '';

    if (state !== 'device') {
      devices.push({
        id: `adb:${serial}`,
        platform: 'android',
        source: 'adb',
        name: rawModel || `Android (${serial})`,
        manufacturer: '',
        model: rawModel,
        serial,
        imei: '',
        imei2: '',
        status: state === 'unauthorized' ? 'unauthorized' : 'offline',
        statusMessage:
          state === 'unauthorized'
            ? 'Desbloquea el teléfono y acepta "Permitir depuración USB" en la pantalla.'
            : 'Teléfono Android detectado pero sin respuesta aún por ADB.',
      });
      continue;
    }

    const [mfgRes, modelRes, marketRes, slot1Res, slot2Res, slot2AltRes, dumpRes] =
      await Promise.all([
        execFileAsync(adbPath, ['-s', serial, 'shell', 'getprop', 'ro.product.manufacturer'], 2500),
        execFileAsync(adbPath, ['-s', serial, 'shell', 'getprop', 'ro.product.model'], 2500),
        execFileAsync(adbPath, ['-s', serial, 'shell', 'getprop', 'ro.product.marketname'], 2500),
        execFileAsync(adbPath, ['-s', serial, 'shell', 'service', 'call', 'iphonesubinfo', '1'], 2500),
        execFileAsync(adbPath, ['-s', serial, 'shell', 'service', 'call', 'iphonesubinfo', '3', 'i32', '1'], 2500),
        execFileAsync(adbPath, ['-s', serial, 'shell', 'service', 'call', 'iphonesubinfo', '4', 'i32', '1'], 2500),
        execFileAsync(adbPath, ['-s', serial, 'shell', 'dumpsys', 'iphonesubinfo'], 2500),
      ]);

    const manufacturer = mfgRes.stdout.trim();
    const model = marketRes.stdout.trim() || modelRes.stdout.trim() || rawModel;
    const displayName = [manufacturer, model].filter(Boolean).join(' ').trim() || `Android (${serial})`;

    const imeiCandidates = [];
    const pushCandidate = (candidate) => {
      if (candidate && isValidImei15(candidate) && !imeiCandidates.includes(candidate)) {
        imeiCandidates.push(candidate);
      }
    };

    pushCandidate(decodeAdbParcelString(slot1Res.stdout));
    pushCandidate(decodeAdbParcelString(slot2Res.stdout));
    pushCandidate(decodeAdbParcelString(slot2AltRes.stdout));
    for (const found of extractImeisFromText(dumpRes.stdout)) {
      pushCandidate(found);
    }

    const imei = imeiCandidates[0] || '';
    const imei2 = imeiCandidates[1] || '';

    devices.push({
      id: `adb:${serial}`,
      platform: 'android',
      source: 'adb',
      name: displayName,
      manufacturer,
      model,
      serial,
      imei,
      imei2,
      status: imei ? 'ready' : 'no_imei',
      statusMessage: imei
        ? `IMEI leído por USB (${displayName}).`
        : 'Android conectado por ADB, pero el fabricante ocultó el IMEI por este puerto. Usa *#06# con cámara.',
    });
  }

  return devices;
}

async function detectIosViaLibimobiledevice(ideviceIdPath, ideviceInfoPath) {
  if (!ideviceIdPath || !ideviceInfoPath) return [];
  const idRes = await execFileAsync(ideviceIdPath, ['-l'], 2500);
  if (!idRes.ok && !idRes.stdout) return [];
  const udids = Array.from(
    new Set(
      idRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    )
  );
  const devices = [];

  for (const udid of udids) {
    const infoRes = await execFileAsync(ideviceInfoPath, ['-u', udid], 3000);
    const out = infoRes.stdout || '';
    const errOut = infoRes.stderr || '';
    if (!infoRes.ok && /trust|pair|lockdownd/i.test(errOut)) {
      devices.push({
        id: `ios:${udid}`,
        platform: 'ios',
        source: 'ideviceinfo',
        name: 'iPhone / iPad conectado',
        manufacturer: 'Apple',
        model: '',
        serial: udid,
        imei: '',
        imei2: '',
        status: 'unauthorized',
        statusMessage: 'Desbloquea el iPhone y toca "Confiar en esta computadora".',
      });
      continue;
    }

    const readKey = (key) => {
      const m = out.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'));
      return m ? m[1].trim() : '';
    };

    const deviceName = readKey('DeviceName') || 'iPhone';
    const productType = readKey('ProductType');
    const serial = readKey('SerialNumber') || udid;
    const imei = extractImeisFromText(readKey('InternationalMobileEquipmentIdentity'))[0] || '';
    const imei2 = extractImeisFromText(readKey('InternationalMobileEquipmentIdentity2'))[0] || '';

    devices.push({
      id: `ios:${udid}`,
      platform: 'ios',
      source: 'ideviceinfo',
      name: productType ? `${deviceName} (${productType})` : deviceName,
      manufacturer: 'Apple',
      model: productType,
      serial,
      imei,
      imei2,
      status: imei ? 'ready' : 'no_imei',
      statusMessage: imei
        ? `IMEI leído desde iPhone (${deviceName}).`
        : 'iPhone conectado sin IMEI reportado (posiblemente iPad Wi-Fi).',
    });
  }

  return devices;
}

async function detectWindowsUsbPhonesAndModems() {
  if (process.platform !== 'win32') return [];
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$pnp = @()
Get-CimInstance Win32_PnPEntity -Filter "Present = TRUE" | Where-Object {
  $_.PNPClass -in @('WPD','AndroidUsbDeviceClass','USBDevice','Modem') -or
  $_.Name -match 'Apple Mobile Device|iPhone|Android|ADB|SAMSUNG Mobile|Xiaomi|Redmi|POCO|Motorola|Huawei|HONOR|OPPO|Realme|OnePlus|MTP'
} | ForEach-Object {
  if ($_.Name -and $_.Name -notmatch 'Root Hub|Host Controller|Audio|Composite Device') {
    $pnp += [pscustomobject]@{
      Name = [string]$_.Name
      Manufacturer = [string]$_.Manufacturer
      Class = [string]$_.PNPClass
      DeviceId = [string]$_.PNPDeviceID
    }
  }
}

$modems = @()
Get-CimInstance Win32_SerialPort | Where-Object {
  $_.Name -match 'Modem|Samsung|Motorola|Qualcomm|Android|Mobile|MediaTek|Huawei|Xiaomi|USB Serial'
} | Select-Object -First 4 | ForEach-Object {
  $portName = [string]$_.DeviceID
  $imeiOut = ''
  if ($portName) {
    try {
      $sp = New-Object System.IO.Ports.SerialPort($portName, 115200, 'None', 8, 'One')
      $sp.ReadTimeout = 450
      $sp.WriteTimeout = 450
      $sp.Open()
      $sp.DiscardInBuffer()
      $sp.Write("AT+CGSN\`r\`n")
      Start-Sleep -Milliseconds 180
      $imeiOut = $sp.ReadExisting()
      $sp.Close()
    } catch {
      if ($sp -and $sp.IsOpen) { $sp.Close() }
    }
  }
  $modems += [pscustomobject]@{
    Port = $portName
    Name = [string]$_.Name
    DeviceId = [string]$_.PNPDeviceID
    Raw = [string]$imeiOut
  }
}

[pscustomobject]@{ pnp = $pnp; modems = $modems } | ConvertTo-Json -Depth 4 -Compress
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const res = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    4200
  );
  if (!res.ok || !res.stdout.trim()) return [];
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout.trim());
  } catch {
    return [];
  }

  const devices = [];
  const modems = Array.isArray(parsed?.modems) ? parsed.modems : [];
  for (const m of modems) {
    const imeis = extractImeisFromText(m.Raw);
    if (imeis.length > 0) {
      devices.push({
        id: `modem:${m.Port || m.DeviceId}`,
        platform: 'usb',
        source: 'modem',
        name: m.Name || `Módem USB (${m.Port})`,
        manufacturer: '',
        model: m.Name || '',
        serial: m.Port || '',
        imei: imeis[0],
        imei2: imeis[1] || '',
        status: 'ready',
        statusMessage: `IMEI leído desde puerto USB (${m.Port}).`,
      });
    }
  }

  const pnpList = Array.isArray(parsed?.pnp) ? parsed.pnp : [];
  const seenNames = new Set();
  for (const item of pnpList) {
    const name = String(item.Name || '').trim();
    if (!name || seenNames.has(name.toLowerCase())) continue;
    seenNames.add(name.toLowerCase());
    const isApple = /apple|iphone|ipad/i.test(name) || /apple/i.test(String(item.Manufacturer || ''));
    devices.push({
      id: `pnp:${item.DeviceId || name}`,
      platform: isApple ? 'ios' : 'android',
      source: 'pnp',
      name,
      manufacturer: String(item.Manufacturer || '').trim(),
      model: name,
      serial: String(item.DeviceId || '').split('\\').pop() || '',
      imei: '',
      imei2: '',
      status: isApple ? 'needs_ios_tool' : 'needs_adb',
      statusMessage: isApple
        ? 'iPhone conectado por USB. Para leer el IMEI automáticamente por cable instala libimobiledevice (o marca *#06# para escanearlo con cámara).'
        : 'Teléfono conectado por USB (modo archivos). Para leer el IMEI por cable activa Depuración USB (con ADB), o marca *#06# en el teléfono y escanéalo con cámara.',
    });
  }

  return devices;
}

async function detectConnectedUsbPhones() {
  const [adbPath, ideviceIdPath, ideviceInfoPath] = await Promise.all([
    resolveExecutable(['adb.exe', 'adb'], getAdbSearchPaths()),
    resolveExecutable(['idevice_id.exe', 'idevice_id'], getIosToolSearchPaths('idevice_id.exe')),
    resolveExecutable(['ideviceinfo.exe', 'ideviceinfo'], getIosToolSearchPaths('ideviceinfo.exe')),
  ]);

  const [androidDevices, iosDevices, windowsDevices] = await Promise.all([
    detectAndroidViaAdb(adbPath),
    detectIosViaLibimobiledevice(ideviceIdPath, ideviceInfoPath),
    detectWindowsUsbPhonesAndModems(),
  ]);

  const merged = [...androidDevices, ...iosDevices];
  const hasAdbReady = androidDevices.length > 0;
  const hasIosReady = iosDevices.length > 0;

  for (const winDev of windowsDevices) {
    if (winDev.source === 'modem' && winDev.imei) {
      if (!merged.some((d) => d.imei === winDev.imei)) {
        merged.push(winDev);
      }
      continue;
    }
    if (winDev.platform === 'android' && hasAdbReady) continue;
    if (winDev.platform === 'ios' && hasIosReady) continue;
    merged.push(winDev);
  }

  return {
    ok: true,
    supported: true,
    platform: process.platform,
    tools: {
      adb: Boolean(adbPath),
      ideviceinfo: Boolean(ideviceIdPath && ideviceInfoPath),
    },
    devices: merged,
    scannedAt: Date.now(),
  };
}

async function startUsbPhoneScanner({ serial = '', mode = 'pos' } = {}) {
  const adbPath = await resolveExecutable(['adb.exe', 'adb'], getAdbSearchPaths());
  if (!adbPath) {
    return {
      ok: false,
      needsAdbInstall: true,
      error:
        'Falta instalar Android ADB oficial en TECNOVA para usar el escáner por cable USB.',
    };
  }
  activeAdbPath = adbPath;

  const listRes = await execFileAsync(adbPath, ['devices', '-l'], 3000);
  if (!listRes.ok && !listRes.stdout) {
    return {
      ok: false,
      noDevice: true,
      error: 'No se pudo consultar dispositivos ADB por cable USB.',
    };
  }

  const parsedDevices = [];
  for (const rawLine of listRes.stdout.split(/\r?\n/).slice(1)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('*')) continue;
    const parts = line.split(/\s+/);
    const devSerial = parts[0];
    const state = parts[1];
    if (!devSerial || !state) continue;
    const modelMatch = line.match(/model:([^\s]+)/);
    const rawModel = modelMatch ? modelMatch[1].replace(/_/g, ' ') : '';
    parsedDevices.push({ serial: devSerial, state, rawModel });
  }

  if (parsedDevices.length === 0) {
    return {
      ok: false,
      noDevice: true,
      error:
        'No se detectó ningún Android por USB. Conecta el cable y activa Depuración USB en el teléfono.',
    };
  }

  const cleanRequestedSerial = String(serial || '').trim();
  const target = cleanRequestedSerial
    ? parsedDevices.find((d) => d.serial === cleanRequestedSerial) || parsedDevices[0]
    : parsedDevices.find((d) => d.state === 'device') || parsedDevices[0];

  if (target.state === 'unauthorized') {
    return {
      ok: false,
      unauthorized: true,
      serial: target.serial,
      error:
        'Desbloquea el teléfono y toca "Permitir depuración USB" en su pantalla.',
    };
  }

  if (target.state !== 'device') {
    return {
      ok: false,
      serial: target.serial,
      error:
        'El teléfono está conectado pero ADB aún no responde. Desconecta y vuelve a conectar el cable USB.',
    };
  }

  const httpPort = Number(activeLanPort || LAN_BRIDGE_PORT);
  const httpsPort = Number(activeLanHttpsPort || LAN_HTTPS_PORT);

  const [revHttp] = await Promise.all([
    execFileAsync(
      adbPath,
      ['-s', target.serial, 'reverse', `tcp:${httpPort}`, `tcp:${httpPort}`],
      3500
    ),
    execFileAsync(
      adbPath,
      ['-s', target.serial, 'reverse', `tcp:${httpsPort}`, `tcp:${httpsPort}`],
      2500
    ),
  ]);

  if (!revHttp.ok) {
    return {
      ok: false,
      serial: target.serial,
      error:
        'No se pudo crear el túnel USB (adb reverse). Revisa el cable o acepta la depuración USB en el teléfono.',
    };
  }

  const [mfgRes, modelRes, marketRes] = await Promise.all([
    execFileAsync(
      adbPath,
      ['-s', target.serial, 'shell', 'getprop', 'ro.product.manufacturer'],
      2000
    ),
    execFileAsync(
      adbPath,
      ['-s', target.serial, 'shell', 'getprop', 'ro.product.model'],
      2000
    ),
    execFileAsync(
      adbPath,
      ['-s', target.serial, 'shell', 'getprop', 'ro.product.marketname'],
      2000
    ),
  ]);

  const manufacturer = mfgRes.stdout.trim();
  const model = marketRes.stdout.trim() || modelRes.stdout.trim() || target.rawModel;
  const deviceName =
    [manufacturer, model].filter(Boolean).join(' ').trim() || `Android (${target.serial})`;

  const safeMode = mode === 'inventory' ? 'inventory' : 'pos';
  const usbUrl = `http://127.0.0.1:${httpPort}/?mobile-scanner=1&pin=${SESSION_PIN}&mode=${safeMode}&transport=usb`;

  const openRes = await execFileAsync(
    adbPath,
    [
      '-s',
      target.serial,
      'shell',
      'am',
      'start',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      usbUrl,
    ],
    4000
  );

  return {
    ok: true,
    serial: target.serial,
    deviceName,
    httpPort,
    url: usbUrl,
    openedOnPhone: openRes.ok,
  };
}

function resolveAssetPath(requestUrl) {
  const cleanUrl = (requestUrl || '/').split('?')[0].split('#')[0];
  let decoded = '/';
  try {
    decoded = decodeURIComponent(cleanUrl);
  } catch {
    decoded = '/';
  }
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const candidate = path.resolve(DIST_DIR, relative);

  if (!candidate.startsWith(DIST_DIR)) {
    return path.join(DIST_DIR, 'index.html');
  }

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return candidate;
  }

  return path.join(DIST_DIR, 'index.html');
}

function serveStaticFile(req, res) {
  const filePath = resolveAssetPath(req.url);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Archivo no encontrado');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000',
    });
    res.end(content);
  });
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const httpServer = http.createServer((req, res) => {
      serveStaticFile(req, res);
    });

    httpServer.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        httpServer.listen(0, '127.0.0.1', () => {
          const address = httpServer.address();
          resolve({ server: httpServer, port: address.port });
        });
        return;
      }
      reject(err);
    });

    httpServer.listen(APP_PORT, '127.0.0.1', () => {
      const address = httpServer.address();
      resolve({ server: httpServer, port: address.port });
    });
  });
}

function createLanRequestHandler() {
  return async (req, res) => {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;

      if (pathname === '/api/lan-scanner/ca.cer' && req.method === 'GET') {
        serveCaCertificate(res);
        return;
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        res.end();
        return;
      }

      const isAllowedLocalOrigin = () => {
        const remoteAddress = req.socket.remoteAddress;
        const origin = req.headers.origin;
        const isLoopback =
          remoteAddress === '127.0.0.1' ||
          remoteAddress === '::1' ||
          remoteAddress === '::ffff:127.0.0.1';
        if (!isLoopback) return false;
        if (!origin) return true;
        return (
          origin === `http://127.0.0.1:${activeAppPort}` ||
          origin === `http://localhost:${activeAppPort}`
        );
      };

      if (pathname === '/api/lan-scanner/ping' && req.method === 'GET') {
        sendJson(res, 200, {
          ok: true,
          appName: 'TECNOVA',
          port: activeLanPort || LAN_BRIDGE_PORT,
          httpsPort: activeLanHttpsPort || LAN_HTTPS_PORT,
        });
        return;
      }

      if (pathname === '/api/lan-scanner/open-firewall' && req.method === 'POST') {
        if (!isAllowedLocalOrigin()) {
          sendJson(res, 403, { ok: false, error: 'Acceso local requerido' });
          return;
        }
        if (process.platform !== 'win32') {
          sendJson(res, 200, {
            ok: true,
            message: 'Solo es necesario abrir puertos en Windows Firewall.',
          });
          return;
        }
        const httpPort = Number(activeLanPort || LAN_BRIDGE_PORT);
        const httpsPort = Number(activeLanHttpsPort || LAN_HTTPS_PORT);
        const portsArg = `${httpPort},${httpsPort}`;
        const netshCommands = [
          `netsh advfirewall firewall delete rule name="TECNOVA Escaner Wi-Fi"`,
          `netsh advfirewall firewall add rule name="TECNOVA Escaner Wi-Fi" dir=in action=allow protocol=TCP localport=${portsArg} profile=any`,
        ].join(' & ');
        const escapedArgs = `/c ${netshCommands}`.replace(/'/g, "''");
        execFile(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `Start-Process -FilePath 'cmd.exe' -ArgumentList '${escapedArgs}' -Verb RunAs -WindowStyle Hidden -Wait`,
          ],
          { windowsHide: true },
          (err) => {
            if (err) {
              sendJson(res, 500, {
                ok: false,
                error:
                  'No se concedió permiso de administrador para abrir los puertos en Firewall de Windows.',
              });
              return;
            }
            sendJson(res, 200, {
              ok: true,
              message: `Puertos TCP ${portsArg} permitidos en el Firewall de Windows.`,
            });
          }
        );
        return;
      }

      if (pathname === '/api/lan-scanner/info' && req.method === 'GET') {
        if (!isAllowedLocalOrigin()) {
          sendJson(res, 403, { ok: false, error: 'Acceso local requerido' });
          return;
        }
        const [interfaces, ips, adbPath] = await Promise.all([
          Promise.resolve(getLanInterfaceList()),
          refreshServerCertificateForLanIps(),
          resolveExecutable(['adb.exe', 'adb'], getAdbSearchPaths()),
        ]);
        const port = activeLanPort || LAN_BRIDGE_PORT;
        const httpsPort = activeLanHttpsPort || LAN_HTTPS_PORT;
        const httpUrls = ips.map(
          (ip) => `http://${ip}:${port}/?mobile-scanner=1&pin=${SESSION_PIN}`
        );
        const urls = ips.map(
          (ip) => `https://${ip}:${httpsPort}/?mobile-scanner=1&pin=${SESSION_PIN}`
        );
        const caUrls = ips.map(
          (ip) => `http://${ip}:${port}/api/lan-scanner/ca.cer`
        );
        const usbUrl = `http://127.0.0.1:${port}/?mobile-scanner=1&pin=${SESSION_PIN}&mode=pos&transport=usb`;
        const phoneConnected = Date.now() - lastPhonePingAt < 25000;
        sendJson(res, 200, {
          ok: true,
          platform: process.platform,
          port,
          httpsPort,
          pin: SESSION_PIN,
          ips,
          interfaces,
          httpUrls,
          urls,
          caUrls,
          caFingerprint,
          usbToolsReady: Boolean(adbPath),
          usbUrl,
          phoneConnected,
          totalScans: totalLanScans,
          clients: sseClients.size,
        });
        return;
      }

      if (pathname === '/api/usb-phone/detect' && req.method === 'GET') {
        if (!isAllowedLocalOrigin()) {
          sendJson(res, 403, { ok: false, error: 'Acceso local requerido' });
          return;
        }
        const report = await detectConnectedUsbPhones();
        sendJson(res, 200, report);
        return;
      }

      if (pathname === '/api/usb-phone/install-adb' && req.method === 'POST') {
        if (!isAllowedLocalOrigin()) {
          sendJson(res, 403, { ok: false, error: 'Acceso local requerido' });
          return;
        }
        const result = await installOfficialWindowsAdb();
        sendJson(res, result.ok ? 200 : 500, result);
        return;
      }

      if (pathname === '/api/usb-phone/start-scanner' && req.method === 'POST') {
        if (!isAllowedLocalOrigin()) {
          sendJson(res, 403, { ok: false, error: 'Acceso local requerido' });
          return;
        }
        let rawBody = '';
        let aborted = false;
        req.on('data', (chunk) => {
          rawBody += chunk;
          if (rawBody.length > 4096) {
            aborted = true;
            sendJson(res, 413, { ok: false, error: 'Solicitud demasiado grande' });
            req.destroy();
          }
        });
        req.on('end', () => {
          if (aborted) return;
          let parsed = {};
          try {
            parsed = rawBody ? JSON.parse(rawBody) : {};
          } catch {
            sendJson(res, 400, { ok: false, error: 'JSON inválido' });
            return;
          }
          void startUsbPhoneScanner({
            serial: typeof parsed.serial === 'string' ? parsed.serial : '',
            mode: parsed.mode === 'inventory' ? 'inventory' : 'pos',
          })
            .then((result) => {
              sendJson(res, result.ok ? 200 : 400, result);
            })
            .catch((err) => {
              console.error('Error al iniciar escáner USB:', err);
              sendJson(res, 500, {
                ok: false,
                error: 'Error al configurar el túnel USB del escáner.',
              });
            });
        });
        return;
      }

      if (pathname === '/api/lan-scanner/verify' && req.method === 'GET') {
        const pin = (parsedUrl.searchParams.get('pin') || '').trim();
        if (pin !== SESSION_PIN) {
          sendJson(res, 401, { ok: false, error: 'PIN incorrecto' });
          return;
        }
        lastPhonePingAt = Date.now();
        sendJson(res, 200, {
          ok: true,
          appName: 'TECNOVA',
          totalScans: totalLanScans,
        });
        return;
      }

      if (pathname === '/api/lan-scanner/stream' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);

        const heartbeat = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(heartbeat);
            sseClients.delete(res);
          }
        }, 15000);

        req.on('close', () => {
          clearInterval(heartbeat);
          sseClients.delete(res);
        });
        return;
      }

      if (pathname === '/api/lan-scanner/push' && req.method === 'POST') {
        let rawBody = '';
        let aborted = false;
        req.on('data', (chunk) => {
          rawBody += chunk;
          if (rawBody.length > 4096) {
            aborted = true;
            sendJson(res, 413, { ok: false, error: 'Solicitud demasiado grande' });
            req.destroy();
          }
        });
        req.on('end', () => {
          if (aborted) return;
          try {
            const parsed = JSON.parse(rawBody || '{}');
            const pin = String(parsed.pin || '').trim();
            const code = String(parsed.code || '').trim().slice(0, 128);
            const mode = parsed.mode === 'pos' ? 'pos' : 'inventory';
            if (pin !== SESSION_PIN) {
              sendJson(res, 401, { ok: false, error: 'PIN de enlace inválido' });
              return;
            }
            if (!code) {
              sendJson(res, 400, { ok: false, error: 'Código vacío' });
              return;
            }
            lastPhonePingAt = Date.now();
            totalLanScans += 1;
            const eventPayload = {
              code,
              mode,
              timestamp: Date.now(),
              id: totalLanScans,
            };
            broadcastScanEvent(eventPayload);
            if (mainWindow && mainWindow.isMinimized()) {
              mainWindow.restore();
            }
            sendJson(res, 200, {
              ok: true,
              delivered: sseClients.size,
              event: eventPayload,
            });
          } catch {
            sendJson(res, 400, { ok: false, error: 'JSON inválido' });
          }
        });
        return;
      }

      if (pathname === '/api/migration/save-legacy' && req.method === 'POST') {
        if (!isAllowedLocalOrigin()) {
          sendJson(res, 403, { ok: false, error: 'Acceso local requerido' });
          return;
        }
        let rawBody = '';
        let aborted = false;
        req.on('data', (chunk) => {
          rawBody += chunk;
          if (rawBody.length > 50 * 1024 * 1024) {
            aborted = true;
            sendJson(res, 413, { ok: false, error: 'Respaldo demasiado grande' });
            req.destroy();
          }
        });
        req.on('end', () => {
          if (aborted) return;
          pendingLegacyMigrationJson = rawBody;
          if (legacyMigrationResolve) {
            const done = legacyMigrationResolve;
            legacyMigrationResolve = null;
            done(true);
          }
          sendJson(res, 200, { ok: true });
        });
        return;
      }

      if (pathname === '/api/migration/consume-legacy' && req.method === 'GET') {
        if (!isAllowedLocalOrigin()) {
          sendJson(res, 403, { ok: false, error: 'Acceso local requerido' });
          return;
        }
        const jsonText = pendingLegacyMigrationJson;
        pendingLegacyMigrationJson = null;
        try {
          await fs.promises.writeFile(getMigrationFlagPath(), String(Date.now()), 'utf8');
        } catch {
          // ignore flag write errors
        }
        sendJson(res, 200, {
          ok: Boolean(jsonText),
          jsonText: jsonText || null,
        });
        return;
      }

      serveStaticFile(req, res);
  };
}

function listenWithFallback(serverToStart, preferredPort, host) {
  return new Promise((resolve, reject) => {
    const listen = (port) => {
      const onError = (err) => {
        serverToStart.removeListener('listening', onListening);
        if (err && err.code === 'EADDRINUSE' && port !== 0) {
          listen(0);
          return;
        }
        reject(err);
      };
      const onListening = () => {
        serverToStart.removeListener('error', onError);
        const address = serverToStart.address();
        if (!address || typeof address === 'string') {
          reject(new Error('No se pudo determinar el puerto del puente LAN.'));
          return;
        }
        resolve(address.port);
      };
      serverToStart.once('error', onError);
      serverToStart.once('listening', onListening);
      serverToStart.listen(port, host);
    };
    listen(preferredPort);
  });
}

async function startLanBridgeServer() {
  await loadOrCreateLocalCa();
  await updateServerCertificate(getLanIpv4Addresses());
  const handler = createLanRequestHandler();
  const bridge = http.createServer((req, res) => {
    void handler(req, res).catch((err) => {
      console.error('Error en el puente HTTP del escáner:', err);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Error del puente local' });
      else res.destroy(err);
    });
  });
  const secureBridge = https.createServer(serverCertificate, (req, res) => {
    void handler(req, res).catch((err) => {
      console.error('Error en el puente HTTPS del escáner:', err);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Error del puente local' });
      else res.destroy(err);
    });
  });

  activeLanPort = await listenWithFallback(bridge, LAN_BRIDGE_PORT, '0.0.0.0');
  activeLanHttpsPort = await listenWithFallback(secureBridge, LAN_HTTPS_PORT, '0.0.0.0');
  return { bridge, secureBridge };
}

async function captureLegacyIndexedDb(port, lanPort) {
  const legacyDir = path.join(
    app.getPath('userData'),
    'IndexedDB',
    `http_127.0.0.1_${port}.indexeddb.leveldb`
  );
  const flagPath = getMigrationFlagPath();
  if (!fs.existsSync(legacyDir) || fs.existsSync(flagPath)) {
    return false;
  }

  return new Promise((resolve) => {
    let settled = false;
    let hiddenWin = null;
    const finish = (migrated) => {
      if (settled) return;
      settled = true;
      legacyMigrationResolve = null;
      if (hiddenWin && !hiddenWin.isDestroyed()) {
        hiddenWin.close();
      }
      if (!migrated) {
        try {
          fs.writeFileSync(flagPath, String(Date.now()), 'utf8');
        } catch {
          // ignore flag errors
        }
      }
      resolve(migrated);
    };

    legacyMigrationResolve = () => finish(true);
    const timer = setTimeout(() => finish(false), 7000);

    try {
      hiddenWin = new BrowserWindow({
        show: false,
        width: 480,
        height: 360,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false,
        },
      });
      hiddenWin.on('closed', () => {
        clearTimeout(timer);
        if (!settled) finish(Boolean(pendingLegacyMigrationJson));
      });
      const exportUrl = lanPort
        ? `http://127.0.0.1:${port}/?export-migration=1&lanBridgePort=${lanPort}`
        : `http://127.0.0.1:${port}/?export-migration=1`;
      void hiddenWin.loadURL(exportUrl).catch(() => {
        clearTimeout(timer);
        finish(false);
      });
    } catch {
      clearTimeout(timer);
      finish(false);
    }
  });
}

function createMainWindow(port, lanPort, importMigration = false) {
  activeAppPort = port;
  const iconPath = path.join(DIST_DIR, 'pwa-512x512.png');

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    title: 'TECNOVA',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    backgroundColor: '#f8fafc',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedAuthPopupUrl(url)) {
      if (!url || url === 'about:blank' || url.startsWith('https://')) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 520,
            height: 680,
            autoHideMenuBar: true,
            parent: mainWindow || undefined,
          },
        };
      }
      return { action: 'allow' };
    }
    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  const targetParams = new URLSearchParams();
  targetParams.set('fresh-login', '1');
  if (lanPort) targetParams.set('lanBridgePort', String(lanPort));
  if (importMigration) targetParams.set('import-migration', '1');
  const queryString = targetParams.toString();
  const targetUrl = queryString
    ? `http://localhost:${port}/?${queryString}`
    : `http://localhost:${port}/`;

  let readyToShow = false;
  let shown = false;
  const showMainWindowWhenReady = () => {
    if (
      !readyToShow ||
      shown ||
      mandatoryUpdateActive ||
      !mainWindow ||
      mainWindow.isDestroyed()
    ) {
      return;
    }

    try {
      if (new URL(mainWindow.webContents.getURL()).searchParams.has('import-migration')) {
        return;
      }
    } catch (error) {
      console.error('No se pudo verificar el estado de carga de TECNOVA:', error);
      return;
    }

    shown = true;
    mainWindow.show();
  };

  mainWindow.once('ready-to-show', () => {
    readyToShow = true;
    showMainWindowWhenReady();
  });
  mainWindow.webContents.on('did-finish-load', showMainWindowWhenReady);
  void mainWindow.loadURL(targetUrl);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mandatoryUpdateActive || updateReadyToInstall) {
      if (updateWindow && !updateWindow.isDestroyed()) {
        updateWindow.show();
        updateWindow.focus();
      }
      return;
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      await loadOrCreateSessionPin();
      const started = await startStaticServer();
      server = started.server;
      activeAppPort = started.port;
      const lanServers = await startLanBridgeServer();
      lanServer = lanServers.bridge;
      lanHttpsServer = lanServers.secureBridge;
      const shouldImportMigration = await captureLegacyIndexedDb(
        started.port,
        activeLanPort
      );
      createMainWindow(started.port, activeLanPort, shouldImportMigration);
      scheduleUpdateChecks();
    } catch (err) {
      console.error('Error al iniciar TECNOVA:', err);
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', () => {
    mandatoryUpdateActive = false;
    destroyMandatoryUpdateWindow();
    if (activeAdbPath) {
      try {
        execFileSync(activeAdbPath, ['kill-server'], {
          windowsHide: true,
          timeout: 1200,
        });
      } catch {
        // ignore adb shutdown errors
      }
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    if (lanServer) {
      lanServer.close();
      lanServer = null;
    }
    if (lanHttpsServer) {
      lanHttpsServer.close();
      lanHttpsServer = null;
    }
    if (server) {
      server.close();
      server = null;
    }
  });
}
