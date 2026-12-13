'use strict';

/**
 * Club Commander Desktop: Local-network (router / LAN / Wi-Fi) thermal receipt
 * printer discovery and raw TCP port-9100 printing for Star Micronics TSP100III
 * (TSP143IIILAN / TSP143IIIW) and standard ESC/POS LAN thermal printers.
 *
 * Pure Node.js (net, http, os) with zero external dependencies so it is unit
 * tested directly by `npm test` without an Electron display.
 *
 * Security boundaries (enforced here AND behind policy.isAppUrl() in main.js):
 *  - Only RFC1918 private LAN IPv4 addresses (10/8, 172.16/12, 192.168/16) are
 *    allowed. Public IPs, DNS hostnames, IPv6, loopback (127/8), and link-local
 *    cloud metadata addresses (169.254/16) are refused outright.
 *  - Only standard raw receipt printer TCP ports (9100..9109) are allowed.
 *  - Raw print payloads are bounded to 2 MiB maximum.
 *  - HTTP model banner probes read port 80 with zero redirects, 600ms timeout,
 *    and a 16 KiB response ceiling.
 */

const net = require('net');
const http = require('http');
const dgram = require('dgram');
const os = require('os');

const DEFAULT_PRINTER_PORT = 9100;
const MIN_PRINTER_PORT = 9100;
const MAX_PRINTER_PORT = 9109;
const STAR_UDP_DISCOVERY_PORT = 22222;
const MAX_RAW_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_SILENT_HTML_BYTES = 512 * 1024; // 512 KiB
const MIN_PAGE_SIZE_MICRONS = 10000; // 10 mm
const MAX_PAGE_SIZE_MICRONS = 500000; // 500 mm
const MIN_SILENT_COPIES = 1;
const MAX_SILENT_COPIES = 5;
const MAX_BANNER_BYTES = 16 * 1024; // 16 KiB
const DEFAULT_SCAN_CONCURRENCY = 32;
const DEFAULT_SCAN_CONNECT_TIMEOUT_MS = 350;
const DEFAULT_UDP_DISCOVERY_TIMEOUT_MS = 650;
const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_BANNER_TIMEOUT_MS = 600;
const DEFAULT_PRINT_TIMEOUT_MS = 8000;
const MAX_SUBNETS_TO_SCAN = 4;

const STRICT_IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Parse a strict dotted-quad IPv4 string (no leading zeros, no whitespace, no CIDR).
 * Returns [a, b, c, d] or null.
 */
function parseStrictIpv4(host) {
  if (typeof host !== 'string') return null;
  const match = STRICT_IPV4_RE.exec(host);
  if (!match) return null;
  const octets = [];
  for (let i = 1; i <= 4; i += 1) {
    const part = match[i];
    if (part.length > 1 && part.startsWith('0')) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/**
 * True strictly for unicast RFC1918 private LAN IPv4 addresses:
 *  - 10.0.0.0/8
 *  - 172.16.0.0/12
 *  - 192.168.0.0/16
 * Refuses loopback (127/8), link-local/metadata (169.254/16), public IPs,
 * broadcast/network edge addresses on /24 192.168 subnets, hostnames, and IPv6.
 */
function isPrivateLanIpv4(host) {
  const octets = parseStrictIpv4(host);
  if (!octets) return false;
  const [a, b, c, d] = octets;
  if (a === 192 && b === 168) {
    return d >= 1 && d <= 254;
  }
  if (a === 10) {
    if (b === 0 && c === 0 && d === 0) return false;
    if (b === 255 && c === 255 && d === 255) return false;
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    if (b === 16 && c === 0 && d === 0) return false;
    if (b === 31 && c === 255 && d === 255) return false;
    return true;
  }
  return false;
}

function isLoopbackIpv4(host) {
  return host === '127.0.0.1';
}

function validateHost(host, options) {
  const allowLoopback = Boolean(options && options._allowLoopbackForTest);
  if (typeof host !== 'string') return null;
  const trimmed = host.trim();
  if (isPrivateLanIpv4(trimmed)) return trimmed;
  if (allowLoopback && isLoopbackIpv4(trimmed)) return trimmed;
  return null;
}

function normalizePrinterPort(port, options) {
  const allowAnyPort = Boolean(options && options._allowAnyPortForTest);
  if (port === undefined || port === null || port === '') return DEFAULT_PRINTER_PORT;
  const num = typeof port === 'number' ? port : Number(String(port).trim());
  if (!Number.isInteger(num)) return null;
  if (allowAnyPort && num >= 1 && num <= 65535) return num;
  if (num < MIN_PRINTER_PORT || num > MAX_PRINTER_PORT) return null;
  return num;
}

function normalizePayloadBytes(raw) {
  let buf = null;
  if (Buffer.isBuffer(raw)) {
    buf = raw;
  } else if (raw instanceof Uint8Array) {
    buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  } else if (raw instanceof ArrayBuffer) {
    buf = Buffer.from(raw);
  } else if (ArrayBuffer.isView(raw)) {
    buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  } else if (Array.isArray(raw)) {
    if (raw.length === 0 || raw.length > MAX_RAW_PAYLOAD_BYTES) return null;
    for (let i = 0; i < raw.length; i += 1) {
      const v = raw[i];
      if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    }
    buf = Buffer.from(raw);
  } else {
    return null;
  }
  if (!buf || buf.length === 0 || buf.length > MAX_RAW_PAYLOAD_BYTES) return null;
  return buf;
}

/**
 * Classify a LAN printer from its optional port-80 HTTP status page / server banner.
 * Star TSP100III LAN/Wi-Fi models (TSP143IIILAN / TSP143IIIW) default to
 * Star Graphic Mode ('star-graphic'); standard ESC/POS printers default to 'escpos'.
 * Office/laser printers (HP LaserJet, Canon, Brother) are flagged
 * isThermalReceiptPrinter=false so auto-discovery never selects them over a receipt printer.
 */
function identifyLanPrinterBanner(bannerText, host, port) {
  const text = typeof bannerText === 'string' ? bannerText : '';
  const safePort = port || DEFAULT_PRINTER_PORT;

  if (/TSP143IIILAN/i.test(text)) {
    return {
      host,
      port: safePort,
      transport: 'lan',
      name: 'Star TSP100III (TSP143IIILAN)',
      manufacturer: 'Star Micronics',
      model: 'TSP143IIILAN',
      protocol: 'star-graphic',
      isStarTsp100: true,
      isThermalReceiptPrinter: true,
    };
  }
  if (/TSP143IIIW/i.test(text)) {
    return {
      host,
      port: safePort,
      transport: 'lan',
      name: 'Star TSP100III (TSP143IIIW)',
      manufacturer: 'Star Micronics',
      model: 'TSP143IIIW',
      protocol: 'star-graphic',
      isStarTsp100: true,
      isThermalReceiptPrinter: true,
    };
  }
  if (/TSP100III|TSP143III|TSP100\b|TSP143\b/i.test(text)) {
    return {
      host,
      port: safePort,
      transport: 'lan',
      name: 'Star TSP100III',
      manufacturer: 'Star Micronics',
      model: 'TSP100III',
      protocol: 'star-graphic',
      isStarTsp100: true,
      isThermalReceiptPrinter: true,
    };
  }
  if (/Star\s*Micronics|StarPRNT|Star\s*Web\s*Config|IFBD-/i.test(text)) {
    return {
      host,
      port: safePort,
      transport: 'lan',
      name: 'Star Network Thermal Printer',
      manufacturer: 'Star Micronics',
      model: 'Star LAN',
      protocol: 'star-graphic',
      isStarTsp100: true,
      isThermalReceiptPrinter: true,
    };
  }
  if (/TM-T88|TM-T20|TM-M30|TM-U220|EPSON/i.test(text)) {
    const modelMatch = text.match(/TM-[A-Z0-9-]+/i);
    return {
      host,
      port: safePort,
      transport: 'lan',
      name: modelMatch ? `Epson ${modelMatch[0].toUpperCase()}` : 'Epson Thermal Printer',
      manufacturer: 'Epson',
      model: modelMatch ? modelMatch[0].toUpperCase() : 'Epson LAN',
      protocol: 'escpos',
      isStarTsp100: false,
      isThermalReceiptPrinter: true,
    };
  }
  if (/BIXOLON|SRP-350|SRP-330|SRP-Q300/i.test(text)) {
    return {
      host,
      port: safePort,
      transport: 'lan',
      name: 'Bixolon Thermal Printer',
      manufacturer: 'Bixolon',
      model: 'Bixolon LAN',
      protocol: 'escpos',
      isStarTsp100: false,
      isThermalReceiptPrinter: true,
    };
  }
  if (/CITIZEN|CT-S310|CT-S651|CT-S801/i.test(text)) {
    return {
      host,
      port: safePort,
      transport: 'lan',
      name: 'Citizen Thermal Printer',
      manufacturer: 'Citizen',
      model: 'Citizen LAN',
      protocol: 'escpos',
      isStarTsp100: false,
      isThermalReceiptPrinter: true,
    };
  }
  if (
    /HP\s+(?:Color\s+)?LaserJet|OfficeJet|DeskJet|HP-ChaiSOE|Canon\s+(?:TS|MX|PIXMA|imageCLASS)|CANON_HTTP_Server|Canon-HTTP|Brother\s+(?:QL-|HL-|MFC-|DCP-)|\bdebut\/\d|\/general\/status\.html|Lexmark|Xerox|Ricoh|Kyocera/i.test(text)
  ) {
    const isBrother = /Brother|\bdebut\/\d|\/general\/status\.html/i.test(text);
    const isCanon = /Canon/i.test(text);
    const isHp = /HP\s+(?:Color\s+)?LaserJet|OfficeJet|DeskJet|HP-ChaiSOE/i.test(text);
    const brandMatch = text.match(/HP\s+(?:Color\s+)?LaserJet[^\n<]{0,24}|Brother\s+[A-Z0-9-]+|Canon\s+[A-Z0-9-]+/i);
    const fallbackName = isBrother
      ? `Brother Network Printer (${host})`
      : isCanon
        ? `Canon Network Printer (${host})`
        : isHp
          ? `HP Network Printer (${host})`
          : `Office Network Printer (${host})`;
    return {
      host,
      port: safePort,
      transport: 'lan',
      name: brandMatch ? brandMatch[0].trim() : fallbackName,
      manufacturer: isBrother ? 'Brother' : isCanon ? 'Canon' : isHp ? 'HP' : 'Office',
      model: 'Office / Label Printer',
      protocol: 'escpos',
      isStarTsp100: false,
      isThermalReceiptPrinter: false,
    };
  }
  return {
    host,
    port: safePort,
    transport: 'lan',
    name: `LAN Thermal Printer (${host})`,
    manufacturer: 'LAN',
    model: `TCP ${safePort}`,
    protocol: 'escpos',
    isStarTsp100: false,
    isThermalReceiptPrinter: true,
  };
}

/**
 * Extract active private RFC1918 /24 subnet prefixes from local network interfaces.
 */
function localLanSubnets(interfacesMap) {
  const ifaces = interfacesMap || os.networkInterfaces();
  const seen = new Set();
  const subnets = [];
  for (const entries of Object.values(ifaces || {})) {
    if (!Array.isArray(entries)) continue;
    for (const addr of entries) {
      if (!addr || addr.internal) continue;
      if (addr.family !== 'IPv4' && addr.family !== 4) continue;
      if (!isPrivateLanIpv4(addr.address)) continue;
      const parts = addr.address.split('.');
      const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      subnets.push({ prefix, selfAddress: addr.address });
      if (subnets.length >= MAX_SUBNETS_TO_SCAN) return subnets;
    }
  }
  return subnets;
}

function testTcpPort(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function probeHttpBanner(host, options, _hopsRemaining) {
  const hops = typeof _hopsRemaining === 'number' ? _hopsRemaining : 1;
  const httpPort = (options && Number.isInteger(options._httpBannerPortForTest))
    ? options._httpBannerPortForTest
    : 80;
  const timeoutMs = (options && Number.isFinite(options.bannerTimeoutMs))
    ? options.bannerTimeoutMs
    : DEFAULT_BANNER_TIMEOUT_MS;
  const reqPath = (options && typeof options._httpPath === 'string' && options._httpPath.startsWith('/'))
    ? options._httpPath
    : '/';

  return new Promise((resolve) => {
    let settled = false;
    const finish = (text) => {
      if (settled) return;
      settled = true;
      resolve(text);
    };
    const req = http.request(
      {
        host,
        port: httpPort,
        path: reqPath,
        method: 'GET',
        timeout: timeoutMs,
        headers: { 'User-Agent': 'ClubCommanderDesktop/1.1', Connection: 'close' },
      },
      (res) => {
        const location = res.headers && res.headers.location ? String(res.headers.location) : '';
        const headerBits = [
          res.headers && res.headers.server ? String(res.headers.server) : '',
          res.headers && res.headers['www-authenticate'] ? String(res.headers['www-authenticate']) : '',
          location,
        ].join(' ');

        // Follow at most 1 same-host relative redirect (common on Star Web Config pages).
        if (
          hops > 0 &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          location.startsWith('/') &&
          !location.startsWith('//')
        ) {
          res.resume();
          probeHttpBanner(host, Object.assign({}, options, { _httpPath: location }), hops - 1)
            .then((nextText) => finish(`${headerBits}\n${nextText}`))
            .catch(() => finish(headerBits));
          return;
        }

        let total = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          if (total >= MAX_BANNER_BYTES) return;
          const remaining = MAX_BANNER_BYTES - total;
          chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
          total += Math.min(chunk.length, remaining);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          finish(`${headerBits}\n${body}`);
        });
        res.on('error', () => finish(headerBits));
      }
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      finish('');
    });
    req.on('error', () => finish(''));
    req.end();
  });
}

/**
 * Probe a single router/LAN printer IP on port 9100 (or 9100..9109) and inspect
 * its optional HTTP status banner to recognize Star TSP100III models.
 */
async function probeLanPrinter(params, options) {
  const host = validateHost(params && params.host, options);
  if (!host) {
    return {
      ok: false,
      reachable: false,
      error: 'Enter A Valid Local Network IPv4 Address (192.168.x.x, 10.x.x.x, Or 172.16-31.x.x).',
    };
  }
  const port = normalizePrinterPort(params && params.port, options);
  if (port === null) {
    return {
      ok: false,
      reachable: false,
      error: 'Printer Port Must Be Between 9100 And 9109.',
    };
  }
  const timeoutMs = (options && Number.isFinite(options.timeoutMs))
    ? options.timeoutMs
    : DEFAULT_PROBE_TIMEOUT_MS;

  const reachable = await testTcpPort(host, port, timeoutMs);
  if (!reachable) {
    return {
      ok: false,
      reachable: false,
      error: `Could Not Reach Printer At ${host}:${port}. Verify The Printer Is Powered On And On The Same Router.`,
    };
  }

  const banner = await probeHttpBanner(host, options);
  const printer = identifyLanPrinterBanner(banner, host, port);
  return { ok: true, reachable: true, printer };
}

/**
 * Validate and normalize an optional RFC1918 /24 subnet prefix string such as
 * "10.1.10", "10.1.10.0/24", or "192.168.1.50" -> "10.1.10" / "192.168.1".
 * Refuses public, loopback, link-local, and malformed inputs.
 */
function normalizePrivateSubnetPrefix(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/24$/, '');
  const threeOctet = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  let candidateIp = null;
  if (threeOctet) {
    candidateIp = `${threeOctet[1]}.${threeOctet[2]}.${threeOctet[3]}.1`;
  } else if (parseStrictIpv4(trimmed)) {
    const parts = trimmed.split('.');
    candidateIp = `${parts[0]}.${parts[1]}.${parts[2]}.1`;
  } else {
    return null;
  }
  if (!isPrivateLanIpv4(candidateIp)) return null;
  const parts = candidateIp.split('.');
  return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

/**
 * Broadcast Star Micronics official UDP discovery packet ("STR_BCAST", 28 bytes)
 * to port 22222 to rapidly locate Star TSP100III LAN/Wi-Fi printers on the local
 * broadcast domain even when port-80 HTTP banners are disabled or slow.
 */
function discoverStarUdpPrinters(broadcastTargets, options) {
  const udpPort = (options && Number.isInteger(options._udpPortForTest))
    ? options._udpPortForTest
    : STAR_UDP_DISCOVERY_PORT;
  const timeoutMs = (options && Number.isFinite(options.udpTimeoutMs))
    ? options.udpTimeoutMs
    : DEFAULT_UDP_DISCOVERY_TIMEOUT_MS;
  const targets = Array.isArray(broadcastTargets) && broadcastTargets.length > 0
    ? [...new Set(broadcastTargets)]
    : ['255.255.255.255'];

  return new Promise((resolve) => {
    const foundByIp = new Map();
    let settled = false;
    let sock = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (sock) {
        try { sock.close(); } catch { /* ignore */ }
      }
      resolve(foundByIp);
    };

    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      finish();
      return;
    }

    const timer = setTimeout(finish, timeoutMs);

    sock.on('error', () => {
      clearTimeout(timer);
      finish();
    });

    sock.on('message', (msg, rinfo) => {
      const senderIp = validateHost(rinfo && rinfo.address, options);
      if (!senderIp) return;
      const ascii = Buffer.isBuffer(msg)
        ? msg.toString('ascii').replace(/[^\x20-\x7e]+/g, ' ').trim()
        : '';
      // Any reply on Star's discovery port 22222 containing Star/TSP/STR tokens identifies a Star printer.
      if (/STR_|STAR|TSP\s*100|TSP\s*143|IFBD/i.test(ascii)) {
        foundByIp.set(senderIp, ascii);
      }
    });

    sock.bind(0, () => {
      try { sock.setBroadcast(true); } catch { /* ignore */ }
      const pkt = Buffer.alloc(28, 0);
      pkt.write('STR_BCAST', 0, 'ascii');
      for (const target of targets) {
        try {
          sock.send(pkt, udpPort, target);
        } catch { /* ignore per-target send errors */ }
      }
    });
  });
}

/**
 * Sanitize and classify OS/CUPS/Windows system printers from Electron
 * webContents.getPrintersAsync(), sorting Star TSP100III thermal printers first
 * and flagging office/label printers so auto-selection prefers receipt printers.
 */
function sanitizeSystemPrinterList(rawPrinters) {
  if (!Array.isArray(rawPrinters)) return [];
  const list = rawPrinters
    .filter((p) => p && typeof p.name === 'string' && p.name.trim())
    .map((p) => {
      const name = String(p.name).trim().slice(0, 200);
      const displayName = String(p.displayName || p.name).trim().slice(0, 200);
      const description = String(p.description || '').trim().slice(0, 200);
      const combined = `${name} ${displayName} ${description}`;
      const isStarTsp100 = /TSP\s*100|TSP\s*143|Star\s*TSP|Star\s*Micronics/i.test(combined);
      const isKnownOffice = /Brother|Canon|HP\s|LaserJet|OfficeJet|DeskJet|NIIMBOT|AirPrint|PDF|OneNote|Fax|XPS/i.test(combined);
      const isThermalReceiptPrinter = isStarTsp100 || (
        !isKnownOffice &&
        /TM-T|Epson\s*TM|Bixolon|SRP-|Citizen|CT-S|Thermal|Receipt|POS-?80/i.test(combined)
      );
      return {
        name,
        displayName,
        isDefault: Boolean(p.isDefault),
        status: Number.isFinite(Number(p.status)) ? Number(p.status) : 0,
        isStarTsp100,
        isThermalReceiptPrinter,
      };
    });

  list.sort((a, b) => {
    if (a.isStarTsp100 !== b.isStarTsp100) return a.isStarTsp100 ? -1 : 1;
    if (a.isThermalReceiptPrinter !== b.isThermalReceiptPrinter) {
      return a.isThermalReceiptPrinter ? -1 : 1;
    }
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });
  return list;
}

/**
 * Normalize optional silent print copy count into a clamped integer 1..5.
 * Returns null if the supplied value is not a valid finite number.
 */
function normalizeSilentCopies(raw) {
  if (raw === undefined || raw === null || raw === '') return MIN_SILENT_COPIES;
  if (typeof raw === 'boolean' || typeof raw === 'object') return null;
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num)) return null;
  const intVal = Math.trunc(num);
  return Math.max(MIN_SILENT_COPIES, Math.min(MAX_SILENT_COPIES, intVal));
}

/**
 * Validate optional pageSizeMicrons ({ width, height } in microns, 10mm..500mm).
 * Returns { ok: true, value: null | { width, height } } or { ok: false, error }.
 */
function normalizePageSizeMicrons(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Invalid Page Size Microns Object.' };
  }
  const w = typeof raw.width === 'number' ? raw.width : Number(raw.width);
  const h = typeof raw.height === 'number' ? raw.height : Number(raw.height);
  if (
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w < MIN_PAGE_SIZE_MICRONS ||
    w > MAX_PAGE_SIZE_MICRONS ||
    h < MIN_PAGE_SIZE_MICRONS ||
    h > MAX_PAGE_SIZE_MICRONS
  ) {
    return {
      ok: false,
      error: `Invalid Page Size Microns (Allowed: ${MIN_PAGE_SIZE_MICRONS}-${MAX_PAGE_SIZE_MICRONS}).`,
    };
  }
  return {
    ok: true,
    value: {
      width: Math.round(w),
      height: Math.round(h),
    },
  };
}

/**
 * Validate a silent HTML receipt/label print request before handing to main.js.
 */
function validateSilentPrintPayload(params) {
  if (!params || typeof params !== 'object') {
    return { ok: false, error: 'Invalid Silent Print Request.' };
  }
  if (typeof params.html !== 'string' || !params.html.trim()) {
    return { ok: false, error: 'Receipt HTML Is Required.' };
  }
  if (Buffer.byteLength(params.html, 'utf8') > MAX_SILENT_HTML_BYTES) {
    return { ok: false, error: 'Receipt HTML Exceeds 512 KiB Limit.' };
  }
  let deviceName = '';
  if (params.deviceName !== undefined && params.deviceName !== null && params.deviceName !== '') {
    if (typeof params.deviceName !== 'string' || params.deviceName.length > 200 || /[\x00-\x1f\x7f]/.test(params.deviceName)) {
      return { ok: false, error: 'Invalid System Printer Name.' };
    }
    deviceName = params.deviceName.trim();
  }
  const pageSizeCheck = normalizePageSizeMicrons(params.pageSizeMicrons);
  if (!pageSizeCheck.ok) {
    return { ok: false, error: pageSizeCheck.error };
  }
  const copies = normalizeSilentCopies(params.copies);
  if (copies === null) {
    return { ok: false, error: 'Invalid Silent Print Copy Count.' };
  }
  return {
    ok: true,
    html: params.html,
    deviceName,
    pageSizeMicrons: pageSizeCheck.value,
    copies,
  };
}

/**
 * Build the exact Electron webContents.print(...) options for silent printing.
 * Always passes silent, printBackground, zero margins, and clamped copies;
 * passes explicit micron pageSize when supplied or preferCSSPageSize otherwise.
 */
function buildSilentPrintOptions(deviceName, options) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const copies = normalizeSilentCopies(safeOptions.copies) || MIN_SILENT_COPIES;
  const pageSizeCheck = normalizePageSizeMicrons(safeOptions.pageSizeMicrons);
  const pageSizeMicrons = pageSizeCheck.ok ? pageSizeCheck.value : null;

  const printOpts = {
    silent: true,
    printBackground: true,
    margins: { marginType: 'none' },
    copies,
    ...(deviceName ? { deviceName } : {}),
  };

  if (pageSizeMicrons) {
    printOpts.pageSize = {
      width: pageSizeMicrons.width,
      height: pageSizeMicrons.height,
    };
  } else {
    printOpts.preferCSSPageSize = true;
  }

  return printOpts;
}

/**
 * Scan active private RFC1918 /24 router subnets (plus any optional validated
 * extra RFC1918 subnets) on TCP port 9100 and Star UDP port 22222, then identify
 * any Star TSP100III or network thermal printers found.
 */
async function discoverLanPrinters(options) {
  const startedAt = Date.now();
  const port = normalizePrinterPort(options && options.port, options) || DEFAULT_PRINTER_PORT;
  const connectTimeoutMs = (options && Number.isFinite(options.connectTimeoutMs))
    ? options.connectTimeoutMs
    : DEFAULT_SCAN_CONNECT_TIMEOUT_MS;
  const concurrency = Math.max(
    1,
    Math.min(64, (options && Number.isInteger(options.concurrency)) ? options.concurrency : DEFAULT_SCAN_CONCURRENCY)
  );

  let targets = [];
  let scannedSubnets = [];
  const broadcastTargets = [];
  if (options && Array.isArray(options._explicitHostsForTest)) {
    targets = options._explicitHostsForTest
      .map((h) => validateHost(h, options))
      .filter(Boolean);
    scannedSubnets = ['test'];
    if (options._udpBroadcastTargetsForTest) {
      broadcastTargets.push(...options._udpBroadcastTargetsForTest);
    }
  } else {
    const subnets = localLanSubnets(options && options.interfaces);
    const seenPrefixes = new Set(subnets.map((s) => s.prefix));
    if (options && Array.isArray(options.extraSubnets)) {
      for (const raw of options.extraSubnets) {
        if (subnets.length >= MAX_SUBNETS_TO_SCAN) break;
        const prefix = normalizePrivateSubnetPrefix(raw);
        if (prefix && !seenPrefixes.has(prefix)) {
          seenPrefixes.add(prefix);
          subnets.push({ prefix, selfAddress: null });
        }
      }
    }
    scannedSubnets = subnets.map((s) => `${s.prefix}.0/24`);
    broadcastTargets.push('255.255.255.255');
    for (const subnet of subnets) {
      broadcastTargets.push(`${subnet.prefix}.255`);
      for (let d = 1; d <= 254; d += 1) {
        const ip = `${subnet.prefix}.${d}`;
        if (ip !== subnet.selfAddress) targets.push(ip);
      }
    }
  }

  const reachableIpSet = new Set();
  let cursor = 0;
  async function worker() {
    while (cursor < targets.length) {
      const idx = cursor;
      cursor += 1;
      const ip = targets[idx];
      // eslint-disable-next-line no-await-in-loop
      const open = await testTcpPort(ip, port, connectTimeoutMs);
      if (open) reachableIpSet.add(ip);
    }
  }
  const workers = [];
  const workerCount = Math.min(concurrency, Math.max(1, targets.length));
  for (let i = 0; i < workerCount; i += 1) workers.push(worker());

  const runUdp = !(options && options._skipUdpForTest);
  const [udpStarMap] = await Promise.all([
    runUdp ? discoverStarUdpPrinters(broadcastTargets, options) : Promise.resolve(new Map()),
    Promise.all(workers),
  ]);

  for (const udpIp of udpStarMap.keys()) {
    reachableIpSet.add(udpIp);
  }

  const printers = await Promise.all(
    [...reachableIpSet].map(async (ip) => {
      const httpBanner = await probeHttpBanner(ip, options);
      const udpBanner = udpStarMap.get(ip) || '';
      const combinedBanner = udpBanner ? `${udpBanner}\n${httpBanner}` : httpBanner;
      return identifyLanPrinterBanner(combinedBanner, ip, port);
    })
  );

  // Star TSP100III printers first, then other thermal receipt printers, then office printers.
  printers.sort((a, b) => {
    if (a.isStarTsp100 !== b.isStarTsp100) return a.isStarTsp100 ? -1 : 1;
    if (a.isThermalReceiptPrinter !== b.isThermalReceiptPrinter) {
      return a.isThermalReceiptPrinter ? -1 : 1;
    }
    return a.host.localeCompare(b.host);
  });

  return {
    ok: true,
    printers,
    scannedSubnets,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Send raw Star Graphic Mode or ESC/POS bytes directly over TCP port 9100 to a
 * router-connected thermal printer with zero print dialogs and zero clicks.
 */
function sendRawToLanPrinter(params, options) {
  const host = validateHost(params && params.host, options);
  if (!host) {
    return Promise.resolve({
      ok: false,
      printed: false,
      error: 'Invalid Local Network Printer Address.',
    });
  }
  const port = normalizePrinterPort(params && params.port, options);
  if (port === null) {
    return Promise.resolve({
      ok: false,
      printed: false,
      error: 'Invalid Printer Port (Allowed: 9100-9109).',
    });
  }
  const payload = normalizePayloadBytes(params && params.bytes);
  if (!payload) {
    return Promise.resolve({
      ok: false,
      printed: false,
      error: 'Invalid Or Oversized Print Payload.',
    });
  }

  const timeoutMs = (options && Number.isFinite(options.timeoutMs))
    ? options.timeoutMs
    : DEFAULT_PRINT_TIMEOUT_MS;
  const closeGraceMs = (options && Number.isFinite(options.closeGraceMs))
    ? options.closeGraceMs
    : 400;

  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let writeFinished = false;
    let graceTimer = null;
    const socket = net.createConnection({ host, port });

    const done = (result, destroySocket) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (destroySocket) {
        try { socket.destroy(); } catch { /* ignore */ }
      }
      resolve(result);
    };

    const hardTimer = setTimeout(() => {
      done({
        ok: false,
        printed: false,
        error: connected
          ? `Printer At ${host}:${port} Timed Out While Receiving Receipt.`
          : `Could Not Connect To Printer At ${host}:${port}.`,
      }, true);
    }, timeoutMs);

    socket.setNoDelay(true);

    socket.once('connect', () => {
      connected = true;
      socket.end(payload);
    });

    // Wait for TCP FIN flush and a brief clean close grace so Star LAN printers
    // never receive an abrupt TCP RST before reading the trailing raster lines.
    socket.once('finish', () => {
      writeFinished = true;
      const successPayload = {
        ok: true,
        printed: true,
        bytesWritten: payload.length,
        host,
        port,
      };
      graceTimer = setTimeout(() => {
        try { socket.unref(); } catch { /* ignore */ }
        done(successPayload, false);
      }, closeGraceMs);
    });

    socket.once('close', () => {
      if (writeFinished) {
        done({
          ok: true,
          printed: true,
          bytesWritten: payload.length,
          host,
          port,
        }, false);
      }
    });

    socket.once('error', (err) => {
      if (writeFinished) {
        done({
          ok: true,
          printed: true,
          bytesWritten: payload.length,
          host,
          port,
        }, false);
        return;
      }
      done({
        ok: false,
        printed: false,
        error: `LAN Print Failed (${host}:${port}): ${(err && err.code) || (err && err.message) || 'Connection Error'}`,
      }, true);
    });
  });
}

module.exports = {
  DEFAULT_PRINTER_PORT,
  MIN_PRINTER_PORT,
  MAX_PRINTER_PORT,
  STAR_UDP_DISCOVERY_PORT,
  MAX_RAW_PAYLOAD_BYTES,
  MAX_SILENT_HTML_BYTES,
  MIN_PAGE_SIZE_MICRONS,
  MAX_PAGE_SIZE_MICRONS,
  MIN_SILENT_COPIES,
  MAX_SILENT_COPIES,
  parseStrictIpv4,
  isPrivateLanIpv4,
  validateHost,
  normalizePrivateSubnetPrefix,
  normalizePrinterPort,
  normalizePayloadBytes,
  normalizeSilentCopies,
  normalizePageSizeMicrons,
  identifyLanPrinterBanner,
  sanitizeSystemPrinterList,
  validateSilentPrintPayload,
  buildSilentPrintOptions,
  localLanSubnets,
  discoverStarUdpPrinters,
  probeLanPrinter,
  discoverLanPrinters,
  sendRawToLanPrinter,
};
