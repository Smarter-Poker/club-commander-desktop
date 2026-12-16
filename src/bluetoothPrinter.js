'use strict';

/**
 * Native Bluetooth Thermal Receipt Printer Support (Star TSP100III / TSP143IIIBI)
 * for Club Commander Desktop.
 *
 * Uses the OS-native Star Bluetooth print transport (macOS/Linux CUPS `-o raw`
 * backed by `starbluetooth://` + Apple IOBluetooth `StarBluetoothHelper`, and
 * Windows paired Bluetooth Star queues) so Club Commander sends exact 576-dot
 * Star Graphic Mode bytes, cash drawer DK kick pulses, and buzzer tones over
 * Bluetooth without macOS DriverKit `/dev/cu.*` reconnect stalls.
 *
 * Security boundaries (fail-closed):
 *  - Zero shell execution: every OS command uses `execFile` / `spawn` with fixed
 *    executable paths and static argument arrays.
 *  - Strict queue name allowlist (`^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$`, no leading
 *    dash, no whitespace, no path separators).
 *  - Every raw print, status query, and drawer kick verifies the target queue is
 *    an installed Star / thermal Bluetooth receipt printer (never an office inkjet,
 *    Brother QL label printer, NIIMBOT, PDF driver, or arbitrary system queue).
 *  - Enforces the same 2 MB single / 4 MB batch payload limits and FIFO per-printer
 *    serialization mutex as `src/lanPrinter.js`.
 */

const { execFile, spawn } = require('node:child_process');
const lanPrinter = require('./lanPrinter');

const STAR_BLUETOOTH_OUIS = Object.freeze([
  '00:11:62', // Star Micronics Co., Ltd.
  '00:12:f3', // Star Micronics Bluetooth (TSP100III / SM series)
  '00:15:0e', // Star Micronics
  '1c:b8:57', // Star Micronics
  '34:81:f4', // Star Micronics
  '8c:de:52', // Star Micronics
]);

const CUPS_QUEUE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$/;
const STAR_MODEL_RE = /TSP\s*100|TSP\s*143|Star\s*TSP|Star_TSP|Star\s*Micronics|StarPRNT|Star\s*PRNT|FuturePRNT|SM-[LST]\d|mC-Print|mPOP/i;
const THERMAL_RECEIPT_RE = /TM-T|Epson\s*TM|Bixolon|SRP-|Citizen|CT-S|Thermal|Receipt|POS-?80/i;
const EXCLUDED_NON_RECEIPT_RE = /Brother|QL-?(?:820|810|800|700)|Canon|HP\s|LaserJet|OfficeJet|DeskJet|NIIMBOT|M3-I|AirPrint|PDF|OneNote|Fax|XPS|E-Seek|ES_M280|Socket\s*S740/i;

const DEFAULT_EXEC_TIMEOUT_MS = 4000;
const DEFAULT_PRINT_TIMEOUT_MS = 15000;

function sanitizeTitle(raw) {
  if (typeof raw !== 'string') return 'Club Commander Receipt';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 120) : 'Club Commander Receipt';
}

function isValidQueueNameSyntax(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return false;
  if (!CUPS_QUEUE_NAME_RE.test(trimmed)) return false;
  if (EXCLUDED_NON_RECEIPT_RE.test(trimmed)) return false;
  return true;
}

function normalizeMacAddress(raw) {
  if (typeof raw !== 'string') return '';
  const hex = raw.trim().replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length !== 12) return '';
  return `${hex.slice(0, 2)}:${hex.slice(2, 4)}:${hex.slice(4, 6)}:${hex.slice(6, 8)}:${hex.slice(8, 10)}:${hex.slice(10, 12)}`;
}

function formatMacForStarUri(mac) {
  const normalized = normalizeMacAddress(mac);
  return normalized ? normalized.toLowerCase().replace(/:/g, '-') : '';
}

function isStarBluetoothOui(mac) {
  const normalized = normalizeMacAddress(mac);
  if (!normalized) return false;
  return STAR_BLUETOOTH_OUIS.includes(normalized.slice(0, 8).toLowerCase());
}

function parseStarBluetoothUri(deviceUri) {
  const uri = typeof deviceUri === 'string' ? deviceUri.trim() : '';
  if (!uri) {
    return { scheme: '', address: '', isBluetooth: false, isStarBluetooth: false };
  }
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)/i.exec(uri);
  if (!m) {
    return { scheme: '', address: '', isBluetooth: false, isStarBluetooth: false };
  }
  const scheme = m[1].toLowerCase();
  const hostPart = decodeURIComponent(m[2] || '').trim();
  const address = normalizeMacAddress(hostPart);
  const isStarScheme = scheme === 'starbluetooth' || scheme === 'starmobilebluetooth';
  const isGenericBt = scheme === 'bluetooth' || scheme === 'btspp' || scheme === 'rfcomm';
  const isBluetooth = isStarScheme || isGenericBt;
  const isStarBluetooth = isStarScheme || (isGenericBt && isStarBluetoothOui(address));
  return {
    scheme,
    address,
    isBluetooth,
    isStarBluetooth,
  };
}

function parseLpstatOutput(raw) {
  const devices = new Map();
  const states = new Map();
  const text = typeof raw === 'string' ? raw : '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // `device for Star_TSP100IIIBI: starbluetooth://00-11-62-60-fb-99`
    const devMatch = /^device\s+for\s+([^\s:]+):\s*(\S.*)$/i.exec(line);
    if (devMatch) {
      const q = devMatch[1].trim();
      const uri = devMatch[2].trim();
      if (q && uri) devices.set(q, uri);
      continue;
    }

    // `printer Star_TSP100IIIBI is idle.  enabled since ...`
    // `printer Star_TSP100IIIBI now printing Star_TSP100IIIBI-271.  enabled since ...`
    // `printer Star_TSP100IIIBI disabled since ...`
    const stateMatch = /^printer\s+([^\s]+)\s+(is\s+idle|now\s+printing|disabled)\b(.*)$/i.exec(line);
    if (stateMatch) {
      const q = stateMatch[1].trim();
      const verb = stateMatch[2].toLowerCase();
      const rest = stateMatch[3] || '';
      const disabled = verb === 'disabled' || /\bdisabled\b/i.test(rest);
      const printing = verb.startsWith('now printing');
      states.set(q, {
        state: disabled ? 'stopped' : (printing ? 'printing' : 'idle'),
        enabled: !disabled,
        summary: line,
      });
    }
  }
  return { devices, states };
}

function parseLpoptionsOutput(raw) {
  const out = {};
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return out;

  // Tokenize `key=value` and `key='quoted value with spaces'` pairs cleanly
  const re = /([A-Za-z0-9_.-]+)=('([^']*)'|"([^"]*)"|(\S*))/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const key = match[1];
    const value = match[3] !== undefined
      ? match[3]
      : (match[4] !== undefined ? match[4] : (match[5] || ''));
    out[key] = value;
  }
  return out;
}

function parseCupsStateReasons(rawReasons, stateCode, acceptingJobs) {
  const raw = typeof rawReasons === 'string' ? rawReasons.trim() : '';
  const reasons = raw && raw.toLowerCase() !== 'none'
    ? raw.split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter((s) => s && s !== 'none')
    : [];

  const has = (patterns) => reasons.some((r) => patterns.some((p) => r.includes(p)));
  const coverOpen = has(['cover-open', 'door-open', 'interlock-open']);
  const paperOut = has(['paper_out', 'paper-out', 'media-empty', 'media-needed']);
  const paperLow = has(['paper_low', 'paper-low', 'media-low']);
  const cutterError = has(['cutter-error', 'cutter_error', 'jam']);
  const explicitlyOffline = has(['offline-report', 'paused', 'shutdown', 'timed-out']);
  const numericState = Number(stateCode);
  const stopped = numericState === 5;
  const notAccepting = acceptingJobs === false || String(acceptingJobs).toLowerCase() === 'false';
  const offline = Boolean(stopped || notAccepting || explicitlyOffline);

  return {
    online: !offline,
    offline,
    coverOpen,
    paperOut,
    paperLow,
    cutterError,
    stateReasons: reasons,
  };
}

function parseMacBluetoothPersistentPorts(plistJson) {
  const out = [];
  if (!plistJson || typeof plistJson !== 'object') return out;
  const ports = plistJson.PersistentPorts;
  if (!ports || typeof ports !== 'object') return out;

  for (const [rawAddr, meta] of Object.entries(ports)) {
    if (!meta || typeof meta !== 'object') continue;
    const bsdName = typeof meta.BSDName === 'string' ? meta.BSDName.trim() : '';
    const address = normalizeMacAddress(rawAddr);
    if (!bsdName || !address) continue;
    if (EXCLUDED_NON_RECEIPT_RE.test(bsdName)) continue;
    const isStar = isStarBluetoothOui(address) || STAR_MODEL_RE.test(bsdName);
    if (!isStar && !THERMAL_RECEIPT_RE.test(bsdName)) continue;
    const uriAddr = formatMacForStarUri(address);
    out.push({
      bsdName,
      address,
      rfcommChannel: Number.isInteger(Number(meta.RFCOMMChannel)) ? Number(meta.RFCOMMChannel) : 1,
      isStarTsp100: Boolean(isStar),
      suggestedUri: uriAddr ? `starbluetooth://${uriAddr}` : '',
    });
  }
  return out;
}

function runExecFile(bin, args, options = {}) {
  const execImpl = typeof options._execFileForTest === 'function' ? options._execFileForTest : execFile;
  const timeout = Number.isFinite(options.timeout) ? options.timeout : DEFAULT_EXEC_TIMEOUT_MS;
  return new Promise((resolve) => {
    try {
      execImpl(bin, args, { encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err && typeof err.code !== 'undefined' ? err.code : 0,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          error: err ? (err.message || String(err)) : '',
        });
      });
    } catch (err) {
      resolve({
        ok: false,
        code: -1,
        stdout: '',
        stderr: '',
        error: (err && err.message) || String(err),
      });
    }
  });
}

function runSpawnWithStdin(bin, args, inputBuffer, options = {}) {
  if (typeof options._spawnRawForTest === 'function') {
    return Promise.resolve(options._spawnRawForTest(bin, args, inputBuffer));
  }
  const timeout = Number.isFinite(options.timeout) ? options.timeout : DEFAULT_PRINT_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    const stdoutChunks = [];
    const stderrChunks = [];

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (child && !child.killed) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
      finish({ ok: false, code: -1, stdout: '', stderr: '', error: 'Bluetooth Print Command Timed Out.' });
    }, timeout);

    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      finish({ ok: false, code: -1, stdout: '', stderr: '', error: (err && err.message) || 'Spawn Failed.' });
      return;
    }

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      finish({ ok: false, code: -1, stdout: '', stderr: '', error: (err && err.message) || 'Print Spawn Error.' });
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      finish({
        ok: code === 0,
        code: typeof code === 'number' ? code : -1,
        stdout,
        stderr,
        error: code === 0 ? '' : (stderr.trim() || `Print Command Exited With Status ${code}.`),
      });
    });

    child.stdin.on('error', () => {
      // Handled via child close/error
    });
    child.stdin.end(inputBuffer);
  });
}

function parseLpJobId(stdout) {
  const m = /request\s+id\s+is\s+([A-Za-z0-9._-]+-\d+)/i.exec(String(stdout || ''));
  return m ? m[1] : '';
}

function buildBluetoothPrinterDescriptor(queueName, deviceUri, lpState, lpOpts) {
  const uriInfo = parseStarBluetoothUri(deviceUri);
  const infoName = String(lpOpts['printer-info'] || '').trim();
  const makeModel = String(lpOpts['printer-make-and-model'] || '').trim();
  const location = String(lpOpts['printer-location'] || '').trim();
  const combined = `${queueName} ${infoName} ${makeModel} ${location} ${deviceUri}`;

  if (EXCLUDED_NON_RECEIPT_RE.test(`${queueName} ${infoName} ${makeModel}`)) {
    return null;
  }

  const isStarTsp100 = Boolean(
    uriInfo.isStarBluetooth ||
    STAR_MODEL_RE.test(combined)
  );
  const isThermalReceiptPrinter = Boolean(
    isStarTsp100 ||
    (uriInfo.isBluetooth && THERMAL_RECEIPT_RE.test(combined))
  );

  if (!uriInfo.isBluetooth && !isStarTsp100) {
    return null;
  }
  // Only include Bluetooth queues here (LAN socket:// queues belong to lanPrinter)
  if (!uriInfo.isBluetooth) {
    return null;
  }
  if (!isThermalReceiptPrinter) {
    return null;
  }

  const stateCode = lpOpts['printer-state']
    ? Number(lpOpts['printer-state'])
    : (lpState && lpState.state === 'stopped' ? 5 : (lpState && lpState.state === 'printing' ? 4 : 3));
  const acceptingJobs = lpOpts['printer-is-accepting-jobs'] !== undefined
    ? String(lpOpts['printer-is-accepting-jobs']).toLowerCase() !== 'false'
    : (lpState ? lpState.enabled !== false : true);
  const statusInfo = parseCupsStateReasons(lpOpts['printer-state-reasons'] || '', stateCode, acceptingJobs);

  const model = /TSP\s*100|TSP\s*143/i.test(combined)
    ? 'TSP100IIIBI'
    : (makeModel || (isStarTsp100 ? 'Star Bluetooth Thermal' : 'Bluetooth Thermal'));

  return {
    id: `cups:${queueName}`,
    queueName,
    deviceUri,
    address: uriInfo.address || '',
    name: infoName || (isStarTsp100 ? `Star TSP100III Bluetooth (${queueName})` : queueName),
    manufacturer: isStarTsp100 ? 'Star Micronics' : 'Thermal',
    model,
    location,
    transport: 'bluetooth',
    backend: 'cups-raw',
    protocol: isStarTsp100 ? 'star-graphic' : 'escpos',
    isStarTsp100,
    isThermalReceiptPrinter: true,
    online: statusInfo.online,
    offline: statusInfo.offline,
    acceptingJobs,
    coverOpen: statusInfo.coverOpen,
    paperOut: statusInfo.paperOut,
    paperLow: statusInfo.paperLow,
    cutterError: statusInfo.cutterError,
    stateReasons: statusInfo.stateReasons,
    statusSupported: true,
    statusSource: 'cups-starbluetooth',
    printerState: stateCode === 4 ? 'printing' : (stateCode === 5 ? 'stopped' : 'idle'),
  };
}

async function discoverCupsBluetoothPrinters(options = {}) {
  const startedAt = Date.now();
  const platform = options._platformForTest || process.platform;

  const lpstatRes = await runExecFile('/usr/bin/lpstat', ['-v', '-p'], options);
  const parsed = parseLpstatOutput(lpstatRes.stdout);
  const printers = [];

  for (const [queueName, deviceUri] of parsed.devices.entries()) {
    if (!isValidQueueNameSyntax(queueName)) continue;
    const uriInfo = parseStarBluetoothUri(deviceUri);
    if (!uriInfo.isBluetooth) continue;

    // Fetch per-queue CUPS attributes for Bluetooth queues only
    // eslint-disable-next-line no-await-in-loop
    const optRes = await runExecFile('/usr/bin/lpoptions', ['-p', queueName], options);
    const lpOpts = parseLpoptionsOutput(optRes.stdout);
    const desc = buildBluetoothPrinterDescriptor(queueName, deviceUri, parsed.states.get(queueName), lpOpts);
    if (desc) printers.push(desc);
  }

  printers.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.isStarTsp100 !== b.isStarTsp100) return a.isStarTsp100 ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  // On macOS, also check Bluetooth PersistentPorts so we can surface any paired
  // Star Bluetooth printer that has not yet been bound to a CUPS queue.
  let pairedUnconfigured = [];
  if (platform === 'darwin') {
    const plistRes = await runExecFile(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', '/Library/Preferences/com.apple.Bluetooth.plist'],
      options
    );
    if (plistRes.ok && plistRes.stdout) {
      try {
        const parsedPlist = JSON.parse(plistRes.stdout);
        const configuredAddrs = new Set(printers.map((p) => p.address).filter(Boolean));
        pairedUnconfigured = parseMacBluetoothPersistentPorts(parsedPlist)
          .filter((item) => !configuredAddrs.has(item.address));
      } catch {
        pairedUnconfigured = [];
      }
    }
  }

  return {
    ok: true,
    printers,
    pairedUnconfigured,
    durationMs: Date.now() - startedAt,
  };
}

async function discoverWindowsBluetoothPrinters(options = {}) {
  const startedAt = Date.now();
  // Read-only Windows printer enumeration via PowerShell (no user input interpolated)
  const psScript = 'Get-Printer | Select-Object Name,DriverName,PortName,PrinterStatus | ConvertTo-Json -Compress';
  const res = await runExecFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    options
  );
  if (!res.ok || !res.stdout.trim()) {
    return { ok: true, printers: [], pairedUnconfigured: [], durationMs: Date.now() - startedAt };
  }
  let rows = [];
  try {
    const parsed = JSON.parse(res.stdout.trim());
    rows = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
  } catch {
    rows = [];
  }
  const printers = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const name = String(row.Name || '').trim();
    const driver = String(row.DriverName || '').trim();
    const portName = String(row.PortName || '').trim();
    if (!name || EXCLUDED_NON_RECEIPT_RE.test(`${name} ${driver}`)) continue;
    const combined = `${name} ${driver} ${portName}`;
    const isBtPort = /^(?:COM\d+|BTH|BLUETOOTH)/i.test(portName) || /bluetooth|tsp100.*bi|tsp143.*bi/i.test(combined);
    const isStarTsp100 = STAR_MODEL_RE.test(combined);
    if (!isBtPort || (!isStarTsp100 && !THERMAL_RECEIPT_RE.test(combined))) continue;
    const statusNum = Number(row.PrinterStatus);
    const offline = statusNum === 7 || statusNum === 2 || /offline|error/i.test(String(row.PrinterStatus || ''));
    printers.push({
      id: `win:${name}`,
      queueName: name,
      deviceUri: portName || name,
      address: '',
      name,
      manufacturer: isStarTsp100 ? 'Star Micronics' : 'Thermal',
      model: isStarTsp100 ? 'TSP100IIIBI' : (driver || 'Bluetooth Thermal'),
      location: portName,
      transport: 'bluetooth',
      backend: 'win32-raw',
      protocol: isStarTsp100 ? 'star-graphic' : 'escpos',
      isStarTsp100,
      isThermalReceiptPrinter: true,
      online: !offline,
      offline,
      acceptingJobs: !offline,
      coverOpen: false,
      paperOut: false,
      paperLow: false,
      cutterError: false,
      stateReasons: [],
      statusSupported: false,
      statusSource: 'windows-spooler',
      printerState: offline ? 'stopped' : 'idle',
    });
  }
  return {
    ok: true,
    printers,
    pairedUnconfigured: [],
    durationMs: Date.now() - startedAt,
  };
}

async function discoverBluetoothPrinters(options = {}) {
  if (typeof options._discoverForTest === 'function') {
    return options._discoverForTest(options);
  }
  const platform = options._platformForTest || process.platform;
  if (platform === 'darwin' || platform === 'linux') {
    return discoverCupsBluetoothPrinters(options);
  }
  if (platform === 'win32') {
    return discoverWindowsBluetoothPrinters(options);
  }
  return { ok: true, printers: [], pairedUnconfigured: [], durationMs: 0 };
}

async function resolveAllowedBluetoothQueue(requestedQueueName, options = {}) {
  const discovered = await discoverBluetoothPrinters(options);
  const list = Array.isArray(discovered && discovered.printers) ? discovered.printers : [];
  const rawName = typeof requestedQueueName === 'string' ? requestedQueueName.trim() : '';

  if (!rawName) {
    const preferred = list.find((p) => p && p.online && p.isStarTsp100)
      || list.find((p) => p && p.isStarTsp100)
      || list.find((p) => p && p.online)
      || list[0]
      || null;
    if (!preferred) {
      return { ok: false, error: 'No Star TSP100III Bluetooth Printer Is Configured On This Workstation.' };
    }
    return { ok: true, printer: preferred };
  }

  const platform = options._platformForTest || process.platform;
  if (platform !== 'win32' && !isValidQueueNameSyntax(rawName)) {
    return { ok: false, error: 'Invalid Bluetooth Printer Queue Name.' };
  }
  if (EXCLUDED_NON_RECEIPT_RE.test(rawName)) {
    return { ok: false, error: 'Target Queue Is Not A Thermal Receipt Printer.' };
  }

  const match = list.find((p) => p && p.queueName === rawName);
  if (!match) {
    return {
      ok: false,
      error: `Bluetooth Thermal Printer Queue "${rawName}" Was Not Found. Reconnect Or Re-Scan Bluetooth Printers.`,
    };
  }
  return { ok: true, printer: match };
}

async function probeBluetoothPrinter(params = {}, options = {}) {
  const resolved = await resolveAllowedBluetoothQueue(params && params.queueName, options);
  if (!resolved.ok) {
    return {
      ok: false,
      reachable: false,
      error: resolved.error,
    };
  }
  const printer = resolved.printer;
  return {
    ok: true,
    reachable: Boolean(printer.online),
    printer,
    status: {
      ok: true,
      online: Boolean(printer.online),
      offline: Boolean(printer.offline),
      coverOpen: Boolean(printer.coverOpen),
      paperOut: Boolean(printer.paperOut),
      paperLow: Boolean(printer.paperLow),
      cutterError: Boolean(printer.cutterError),
      statusSupported: Boolean(printer.statusSupported),
      statusSource: printer.statusSource || 'cups-starbluetooth',
      queueName: printer.queueName,
      address: printer.address || '',
      printerState: printer.printerState || 'idle',
    },
  };
}

async function queryBluetoothPrinterStatus(params = {}, options = {}) {
  const resolved = await resolveAllowedBluetoothQueue(params && params.queueName, options);
  if (!resolved.ok) {
    return {
      ok: false,
      online: false,
      offline: true,
      coverOpen: false,
      paperOut: false,
      paperLow: false,
      cutterError: false,
      statusSupported: false,
      error: resolved.error,
    };
  }
  const p = resolved.printer;
  return {
    ok: true,
    online: Boolean(p.online),
    offline: Boolean(p.offline),
    coverOpen: Boolean(p.coverOpen),
    paperOut: Boolean(p.paperOut),
    paperLow: Boolean(p.paperLow),
    cutterError: Boolean(p.cutterError),
    statusSupported: Boolean(p.statusSupported),
    statusSource: p.statusSource || 'cups-starbluetooth',
    queueName: p.queueName,
    address: p.address || '',
    name: p.name,
    printerState: p.printerState || 'idle',
    stateReasons: Array.isArray(p.stateReasons) ? p.stateReasons : [],
  };
}

async function sendRawToBluetoothPrinter(params = {}, options = {}) {
  const resolved = await resolveAllowedBluetoothQueue(params && params.queueName, options);
  if (!resolved.ok) {
    return {
      ok: false,
      printed: false,
      safeToRetry: false,
      error: resolved.error,
    };
  }
  const printer = resolved.printer;

  const basePayload = lanPrinter.normalizePayloadBytes(params && params.bytes);
  if (!basePayload) {
    return {
      ok: false,
      printed: false,
      safeToRetry: false,
      error: 'Receipt Payload Is Empty Or Exceeds 2 MB Limit.',
    };
  }

  const openDrawer = Boolean(params && params.openDrawer === true);
  const buzzer = Boolean(params && params.buzzer === true);
  const parts = [basePayload];
  if (openDrawer) parts.push(lanPrinter.STAR_CASH_DRAWER_KICK_BYTES);
  if (buzzer) parts.push(lanPrinter.STAR_BUZZER_BYTES);
  const finalPayload = parts.length === 1 ? basePayload : Buffer.concat(parts);
  if (finalPayload.length > lanPrinter.MAX_RAW_PAYLOAD_BYTES) {
    return {
      ok: false,
      printed: false,
      safeToRetry: false,
      error: 'Receipt Payload Exceeds 2 MB Limit.',
    };
  }

  const title = sanitizeTitle(params && params.title);
  const queueKey = `bt:${printer.queueName.toLowerCase()}`;
  const platform = options._platformForTest || process.platform;

  return lanPrinter.enqueuePrinterTask(queueKey, async () => {
    if (platform === 'darwin' || platform === 'linux') {
      const lpRes = await runSpawnWithStdin(
        '/usr/bin/lp',
        ['-d', printer.queueName, '-o', 'raw', '-t', title],
        finalPayload,
        options
      );
      if (!lpRes || !lpRes.ok) {
        return {
          ok: false,
          printed: false,
          safeToRetry: true,
          transport: 'bluetooth',
          queueName: printer.queueName,
          address: printer.address || '',
          error: (lpRes && lpRes.error) || 'Bluetooth Receipt Print Failed.',
        };
      }
      return {
        ok: true,
        printed: true,
        transport: 'bluetooth',
        queueName: printer.queueName,
        address: printer.address || '',
        name: printer.name,
        jobId: parseLpJobId(lpRes.stdout),
        bytesWritten: finalPayload.length,
        drawerKicked: openDrawer,
        buzzerFired: buzzer,
      };
    }

    return {
      ok: false,
      printed: false,
      safeToRetry: false,
      transport: 'bluetooth',
      queueName: printer.queueName,
      error: 'Direct Raw Bluetooth Printing Requires macOS Or Linux CUPS; Use Silent OS Print On This Platform.',
    };
  });
}

async function sendRawBatchToBluetoothPrinter(params = {}, options = {}) {
  const rawList = params && Array.isArray(params.payloads) ? params.payloads : null;
  if (!rawList || rawList.length === 0 || rawList.length > lanPrinter.MAX_BATCH_SLIPS) {
    return {
      ok: false,
      printed: false,
      safeToRetry: false,
      error: `Batch Print Requires Between 1 And ${lanPrinter.MAX_BATCH_SLIPS} Slips.`,
    };
  }

  const resolved = await resolveAllowedBluetoothQueue(params && params.queueName, options);
  if (!resolved.ok) {
    return {
      ok: false,
      printed: false,
      safeToRetry: false,
      error: resolved.error,
    };
  }
  const printer = resolved.printer;

  const buffers = [];
  let totalLen = 0;
  for (let i = 0; i < rawList.length; i += 1) {
    const buf = lanPrinter.normalizePayloadBytes(rawList[i]);
    if (!buf) {
      return {
        ok: false,
        printed: false,
        safeToRetry: false,
        error: `Invalid Print Payload At Index ${i}.`,
      };
    }
    totalLen += buf.length;
    buffers.push(buf);
  }

  const openDrawerOnLast = Boolean(params && params.openDrawerOnLast === true);
  const buzzer = Boolean(params && params.buzzer === true);
  if (openDrawerOnLast) {
    buffers.push(lanPrinter.STAR_CASH_DRAWER_KICK_BYTES);
    totalLen += lanPrinter.STAR_CASH_DRAWER_KICK_BYTES.length;
  }
  if (buzzer) {
    buffers.push(lanPrinter.STAR_BUZZER_BYTES);
    totalLen += lanPrinter.STAR_BUZZER_BYTES.length;
  }
  if (totalLen > lanPrinter.MAX_BATCH_PAYLOAD_BYTES) {
    return {
      ok: false,
      printed: false,
      safeToRetry: false,
      error: 'Batch Print Payload Exceeds 4 MB Limit.',
    };
  }

  const combined = Buffer.concat(buffers, totalLen);
  const title = sanitizeTitle((params && params.title) || `Batch (${rawList.length} Slips)`);
  const queueKey = `bt:${printer.queueName.toLowerCase()}`;
  const platform = options._platformForTest || process.platform;

  return lanPrinter.enqueuePrinterTask(queueKey, async () => {
    if (platform === 'darwin' || platform === 'linux') {
      const lpRes = await runSpawnWithStdin(
        '/usr/bin/lp',
        ['-d', printer.queueName, '-o', 'raw', '-t', title],
        combined,
        options
      );
      if (!lpRes || !lpRes.ok) {
        return {
          ok: false,
          printed: false,
          safeToRetry: true,
          transport: 'bluetooth',
          queueName: printer.queueName,
          address: printer.address || '',
          error: (lpRes && lpRes.error) || 'Batch Bluetooth Receipt Print Failed.',
        };
      }
      return {
        ok: true,
        printed: true,
        batch: true,
        count: rawList.length,
        transport: 'bluetooth',
        queueName: printer.queueName,
        address: printer.address || '',
        name: printer.name,
        jobId: parseLpJobId(lpRes.stdout),
        bytesWritten: combined.length,
        drawerKicked: openDrawerOnLast,
        buzzerFired: buzzer,
      };
    }

    return {
      ok: false,
      printed: false,
      safeToRetry: false,
      transport: 'bluetooth',
      queueName: printer.queueName,
      error: 'Direct Raw Bluetooth Batch Printing Requires macOS Or Linux CUPS.',
    };
  });
}

async function kickBluetoothCashDrawer(params = {}, options = {}) {
  const res = await sendRawToBluetoothPrinter(
    {
      queueName: params && params.queueName,
      bytes: lanPrinter.STAR_CASH_DRAWER_KICK_BYTES,
      title: 'Cash Drawer Kick',
    },
    options
  );
  if (!res || !res.ok) {
    return {
      ok: false,
      kicked: false,
      queueName: (res && res.queueName) || (params && params.queueName) || '',
      error: (res && res.error) || 'Bluetooth Cash Drawer Kick Failed.',
    };
  }
  return {
    ok: true,
    kicked: true,
    transport: 'bluetooth',
    queueName: res.queueName,
    address: res.address || '',
    bytesWritten: res.bytesWritten,
  };
}

module.exports = {
  STAR_BLUETOOTH_OUIS,
  CUPS_QUEUE_NAME_RE,
  isValidQueueNameSyntax,
  normalizeMacAddress,
  formatMacForStarUri,
  isStarBluetoothOui,
  parseStarBluetoothUri,
  parseLpstatOutput,
  parseLpoptionsOutput,
  parseCupsStateReasons,
  parseMacBluetoothPersistentPorts,
  discoverBluetoothPrinters,
  probeBluetoothPrinter,
  queryBluetoothPrinterStatus,
  sendRawToBluetoothPrinter,
  sendRawBatchToBluetoothPrinter,
  kickBluetoothCashDrawer,
};
