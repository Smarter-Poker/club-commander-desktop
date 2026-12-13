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
const fs = require('fs');
const { execFile } = require('child_process');

const DEFAULT_PRINTER_PORT = 9100;
const MIN_PRINTER_PORT = 9100;
const MAX_PRINTER_PORT = 9109;
const STAR_UDP_DISCOVERY_PORT = 22222;
const STAR_MAC_OUIS = Object.freeze(['00:11:62', '00:1d:12']);
const STAR_CASH_DRAWER_KICK_BYTES = Buffer.from([0x07]);
const STAR_ASB_STATUS_REQUEST_BYTES = Buffer.from([0x1b, 0x1e, 0x61, 0x01, 0x05]);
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
const FAST_UDP_DISCOVERY_TIMEOUT_MS = 180;
const FAST_UDP_SETTLE_MS = 60;
const DEFAULT_ARP_TIMEOUT_MS = 500;
const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_STATUS_CONNECT_TIMEOUT_MS = 1500;
const DEFAULT_STATUS_READ_TIMEOUT_MS = 700;
const DEFAULT_BANNER_TIMEOUT_MS = 600;
const DEFAULT_PRINT_TIMEOUT_MS = 8000;
const MAX_SUBNETS_TO_SCAN = 4;
const MAX_PRINTER_QUEUE_DEPTH = 8;

// Per-printer FIFO task queues keyed by `host:port` (or `silent:<device>`).
// Prevents simultaneous print jobs, cash-drawer kicks, and status checks from
// colliding on single-session (`9100 Multi Session: DISABLE`) Star TSP100IIIW
// printers, while bounding pending tasks per printer so hung hardware cannot
// cause unbounded queue buildup.
const printerTaskQueues = new Map();
const printerTaskCounts = new Map();

/**
 * Serialize async operations per printer key in strict FIFO order with a hard
 * per-printer pending depth cap (default 8). Settled entries are removed
 * automatically to prevent unbounded map growth.
 */
function enqueuePrinterTask(key, taskFn, options) {
  const queueKey = String(key || '');
  const maxDepth = (options && Number.isInteger(options.maxDepth) && options.maxDepth > 0)
    ? options.maxDepth
    : MAX_PRINTER_QUEUE_DEPTH;
  const currentDepth = printerTaskCounts.get(queueKey) || 0;
  if (currentDepth >= maxDepth) {
    return Promise.resolve({
      ok: false,
      error: 'Printer Queue Full — Please Retry Shortly.',
    });
  }
  printerTaskCounts.set(queueKey, currentDepth + 1);
  const prev = printerTaskQueues.get(queueKey) || Promise.resolve();
  const run = prev.then(
    () => taskFn(),
    () => taskFn()
  );
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  printerTaskQueues.set(queueKey, tail);
  tail.finally(() => {
    const remaining = (printerTaskCounts.get(queueKey) || 1) - 1;
    if (remaining <= 0) {
      printerTaskCounts.delete(queueKey);
    } else {
      printerTaskCounts.set(queueKey, remaining);
    }
    if (printerTaskQueues.get(queueKey) === tail) {
      printerTaskQueues.delete(queueKey);
    }
  });
  return run;
}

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
 * its optional HTTP status banner (plus local ARP Star MAC OUI and Star ASB
 * fallback when port 80 is silent/disabled) so Star TSP100III models entered
 * manually by IP are never misclassified as raw ESC/POS printers.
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

  let banner = await probeHttpBanner(host, options);
  let printer = identifyLanPrinterBanner(banner, host, port);

  // If HTTP port 80 returned nothing useful (generic LAN fallback), check the
  // OS ARP table for a Star Micronics MAC OUI (00:11:62 / 00:1D:12) before
  // defaulting to ESC/POS, so manual IP entry still selects Star Graphic Mode.
  if (
    printer.manufacturer === 'LAN' &&
    !(options && options._skipArpForTest)
  ) {
    const arpEntries = await discoverStarHostsFromArp(options).catch(() => []);
    const arpMatch = Array.isArray(arpEntries)
      ? arpEntries.find((entry) => entry && entry.host === host)
      : null;
    if (arpMatch) {
      banner = [banner, `Star Micronics MAC ${arpMatch.mac || ''}`].filter(Boolean).join('\n');
      printer = identifyLanPrinterBanner(banner, host, port);
    }
  }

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
  const fastStarOnly = Boolean(options && options.fastStarOnly === true);
  const timeoutMs = (options && Number.isFinite(options.udpTimeoutMs))
    ? options.udpTimeoutMs
    : (fastStarOnly ? FAST_UDP_DISCOVERY_TIMEOUT_MS : DEFAULT_UDP_DISCOVERY_TIMEOUT_MS);
  const targets = Array.isArray(broadcastTargets) && broadcastTargets.length > 0
    ? [...new Set(broadcastTargets)]
    : ['255.255.255.255'];

  return new Promise((resolve) => {
    const foundByIp = new Map();
    let settled = false;
    let sock = null;
    let settleTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (settleTimer) clearTimeout(settleTimer);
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
        if (fastStarOnly && !settleTimer) {
          settleTimer = setTimeout(finish, FAST_UDP_SETTLE_MS);
        }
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
 * Parse local ARP table text (macOS `arp -an`, Linux `arp -an` / `/proc/net/arp`,
 * or Windows `arp -a`) and extract validated RFC1918 hosts matching Star Micronics
 * MAC OUIs (`00:11:62` and `00:1d:12`, including macOS dropped-zero octets such as
 * `0:11:62:*` and `0:1d:12:*`).
 */
function parseArpStarHosts(arpOutput, options) {
  if (typeof arpOutput !== 'string' || arpOutput.length === 0) return [];
  const results = [];
  const seenHosts = new Set();
  const lines = arpOutput.split(/\r?\n/);

  for (const line of lines) {
    const macMatch = line.match(
      /(?:^|[\s(])([0-9a-f]{1,2})[:-]([0-9a-f]{1,2})[:-]([0-9a-f]{1,2})[:-]([0-9a-f]{1,2})[:-]([0-9a-f]{1,2})[:-]([0-9a-f]{1,2})(?=$|[\s)\]])/i
    );
    if (!macMatch) continue;
    const normalizedOctets = macMatch.slice(1, 7).map((oct) => oct.toLowerCase().padStart(2, '0'));
    const oui = `${normalizedOctets[0]}:${normalizedOctets[1]}:${normalizedOctets[2]}`;
    if (!STAR_MAC_OUIS.includes(oui)) continue;

    const ipMatch = line.match(/(?:^|[\s(])(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(?=$|[\s)])/);
    if (!ipMatch) continue;
    const host = validateHost(ipMatch[1], options);
    if (!host || seenHosts.has(host)) continue;

    seenHosts.add(host);
    results.push({
      host,
      mac: normalizedOctets.join(':'),
    });
  }

  return results;
}

/**
 * Read the OS local ARP cache (read-only, non-blocking, short timeout) and return
 * RFC1918 Star Micronics LAN hosts matching OUIs `00:11:62` or `00:1d:12`.
 */
function discoverStarHostsFromArp(options) {
  if (options && typeof options._arpOutputForTest === 'string') {
    return Promise.resolve(parseArpStarHosts(options._arpOutputForTest, options));
  }
  const timeoutMs = (options && Number.isFinite(options.arpTimeoutMs))
    ? options.arpTimeoutMs
    : DEFAULT_ARP_TIMEOUT_MS;
  const args = process.platform === 'win32' ? ['-a'] : ['-an'];

  return new Promise((resolve) => {
    execFile('arp', args, { timeout: timeoutMs, maxBuffer: 256 * 1024, windowsHide: true }, (err, stdout) => {
      if (!err && typeof stdout === 'string' && stdout.length > 0) {
        resolve(parseArpStarHosts(stdout, options));
        return;
      }
      if (process.platform === 'linux') {
        fs.readFile('/proc/net/arp', 'utf8', (fsErr, text) => {
          if (fsErr || typeof text !== 'string') return resolve([]);
          resolve(parseArpStarHosts(text, options));
        });
        return;
      }
      resolve([]);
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
    ...(typeof params.landscape === 'boolean' ? { landscape: params.landscape } : {}),
  };
}

/**
 * Build the exact Electron webContents.print(...) options for silent printing.
 * Always passes silent, printBackground, zero margins, and clamped copies;
 * passes optional landscape boolean when specified, and explicit micron pageSize
 * when supplied or preferCSSPageSize otherwise.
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
    ...(typeof safeOptions.landscape === 'boolean' ? { landscape: safeOptions.landscape } : {}),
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
 * Parse a Star Micronics real-time Automatic Status Back (ASB) response buffer
 * (typically 7 or 9 bytes from TSP100III / Star Line & Graphic Mode printers).
 * Returns normalized boolean flags without mutating or printing paper.
 */
function parseStarAsbStatus(rawBuf) {
  let buf = null;
  if (Buffer.isBuffer(rawBuf)) {
    buf = rawBuf;
  } else if (rawBuf instanceof Uint8Array) {
    buf = Buffer.from(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
  } else if (Array.isArray(rawBuf)) {
    buf = Buffer.from(rawBuf);
  }

  const emptyResult = {
    valid: false,
    statusSupported: false,
    online: true,
    offline: false,
    coverOpen: false,
    paperOut: false,
    paperLow: false,
    cutterError: false,
    drawerOpen: false,
    rawHex: buf ? buf.toString('hex') : '',
  };

  if (!buf || buf.length < 6) {
    return emptyResult;
  }

  // Locate Star ASB frame header using strict Star ASB framing invariants:
  //  - Byte 1 (header): bit 7 = 0, bit 4 = 0, bit 0 = 1 (e.g. 0x23 for 9/11-byte TSP100III ASB, 0x0f for 7-byte)
  //  - Byte 2 (header2): bits 6..4 = 0, bit 0 = 0 (e.g. 0x86 on TSP100IIIW/LAN, 0x06/0x00 on legacy Star Line)
  //  - Bytes 3..6 (status bytes 1..4): bit 7 = 0 and bit 0 = 0 on every Star ASB data byte
  // Rejects plain ASCII responses (e.g. "OK\r\n" or "HTTP/1.1") from non-Star printers.
  let offset = -1;
  for (let i = 0; i <= buf.length - 6; i += 1) {
    const b0 = buf[i];
    const b1 = buf[i + 1];
    if (
      (b0 & 0x91) === 0x01 &&
      (b1 & 0x71) === 0x00 &&
      (buf[i + 2] & 0x81) === 0x00 &&
      (buf[i + 3] & 0x81) === 0x00 &&
      (buf[i + 4] & 0x81) === 0x00 &&
      (buf[i + 5] & 0x81) === 0x00
    ) {
      offset = i;
      break;
    }
  }
  if (offset === -1) {
    return emptyResult;
  }

  const frame = buf.subarray(offset);
  const status1 = frame[2]; // Star Byte 3: bit 2 = drawer/compulsion, bit 3 = offline, bit 5 = coverOpen
  const status2 = frame[3]; // Star Byte 4: bit 3 = cutterError
  const status4 = frame[5]; // Star Byte 6: bit 2 = paperNearEndInner, bit 3 = paperEnd, bit 6 = paperNearEndOuter

  const drawerOpen = (status1 & 0x04) !== 0;
  const offline = (status1 & 0x08) !== 0;
  const coverOpen = (status1 & 0x20) !== 0;
  const cutterError = (status2 & 0x08) !== 0;
  const paperOut = (status4 & 0x08) !== 0;
  const paperLow = ((status4 & 0x04) !== 0) || ((status4 & 0x40) !== 0);

  return {
    valid: true,
    statusSupported: true,
    online: !offline,
    offline,
    coverOpen,
    paperOut,
    paperLow,
    cutterError,
    drawerOpen,
    rawHex: frame.toString('hex'),
  };
}

/**
 * Query real-time Star ASB status over TCP port 9100 without printing paper.
 * Serialized through the per-printer FIFO queue so it never collides with an
 * in-flight receipt print on single-session Star TSP100IIIW printers.
 * Accepts either `(host, port, opts)` or `({ host, port }, opts)`.
 */
function queryStarPrinterStatus(hostOrParams, portOrOptions, maybeOptions) {
  let rawHost;
  let rawPort;
  let options;
  if (hostOrParams && typeof hostOrParams === 'object' && !Array.isArray(hostOrParams)) {
    rawHost = hostOrParams.host;
    rawPort = hostOrParams.port;
    options = portOrOptions && typeof portOrOptions === 'object' ? portOrOptions : maybeOptions;
  } else {
    rawHost = hostOrParams;
    rawPort = portOrOptions;
    options = maybeOptions;
  }

  const host = validateHost(rawHost, options);
  if (!host) {
    return Promise.resolve({
      ok: false,
      online: false,
      error: 'Enter A Valid Local Network IPv4 Address (192.168.x.x, 10.x.x.x, Or 172.16-31.x.x).',
    });
  }
  const port = normalizePrinterPort(rawPort, options);
  if (port === null) {
    return Promise.resolve({
      ok: false,
      online: false,
      error: 'Printer Port Must Be Between 9100 And 9109.',
    });
  }

  const connectTimeoutMs = (options && Number.isFinite(options.connectTimeoutMs))
    ? options.connectTimeoutMs
    : DEFAULT_STATUS_CONNECT_TIMEOUT_MS;
  const readTimeoutMs = (options && Number.isFinite(options.statusTimeoutMs))
    ? options.statusTimeoutMs
    : DEFAULT_STATUS_READ_TIMEOUT_MS;

  return enqueuePrinterTask(`${host}:${port}`, () => new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let readTimer = null;
    let settleTimer = null;
    const chunks = [];
    let totalBytes = 0;
    const socket = net.createConnection({ host, port });

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      if (readTimer) clearTimeout(readTimer);
      if (settleTimer) clearTimeout(settleTimer);
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(result);
    };

    const finalizeConnected = () => {
      if (chunks.length > 0) {
        const parsed = parseStarAsbStatus(Buffer.concat(chunks, totalBytes));
        if (parsed.valid) {
          done({
            ok: true,
            online: parsed.online,
            statusSupported: true,
            offline: parsed.offline,
            coverOpen: parsed.coverOpen,
            paperOut: parsed.paperOut,
            paperLow: parsed.paperLow,
            cutterError: parsed.cutterError,
            drawerOpen: parsed.drawerOpen,
            rawHex: parsed.rawHex,
            host,
            port,
          });
          return;
        }
      }
      done({
        ok: true,
        online: true,
        statusSupported: false,
        offline: false,
        coverOpen: false,
        paperOut: false,
        paperLow: false,
        cutterError: false,
        drawerOpen: false,
        host,
        port,
      });
    };

    const connectTimer = setTimeout(() => {
      done({
        ok: true,
        online: false,
        statusSupported: false,
        offline: true,
        coverOpen: false,
        paperOut: false,
        paperLow: false,
        cutterError: false,
        drawerOpen: false,
        host,
        port,
        error: `Could Not Connect To Printer At ${host}:${port}.`,
      });
    }, connectTimeoutMs);

    socket.setNoDelay(true);

    socket.once('connect', () => {
      connected = true;
      clearTimeout(connectTimer);
      readTimer = setTimeout(finalizeConnected, readTimeoutMs);
      try {
        socket.write(STAR_ASB_STATUS_REQUEST_BYTES);
      } catch {
        finalizeConnected();
      }
    });

    socket.on('data', (chunk) => {
      if (settled || !Buffer.isBuffer(chunk) || chunk.length === 0) return;
      const remaining = 256 - totalBytes;
      if (remaining > 0) {
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(slice);
        totalBytes += slice.length;
      }
      if (totalBytes >= 9) {
        finalizeConnected();
      } else if (totalBytes >= 6 && !settleTimer) {
        settleTimer = setTimeout(finalizeConnected, 40);
      }
    });

    socket.once('end', () => {
      if (connected) finalizeConnected();
    });

    socket.once('close', () => {
      if (connected) finalizeConnected();
    });

    socket.once('error', (err) => {
      if (connected) {
        finalizeConnected();
        return;
      }
      done({
        ok: true,
        online: false,
        statusSupported: false,
        offline: true,
        coverOpen: false,
        paperOut: false,
        paperLow: false,
        cutterError: false,
        drawerOpen: false,
        host,
        port,
        error: `Printer Unreachable (${host}:${port}): ${(err && err.code) || (err && err.message) || 'Connection Error'}`,
      });
    });
  }));
}

function sortDiscoveredPrinters(printers) {
  // Star TSP100III printers first, then other thermal receipt printers, then office printers.
  printers.sort((a, b) => {
    if (a.isStarTsp100 !== b.isStarTsp100) return a.isStarTsp100 ? -1 : 1;
    if (a.isThermalReceiptPrinter !== b.isThermalReceiptPrinter) {
      return a.isThermalReceiptPrinter ? -1 : 1;
    }
    return a.host.localeCompare(b.host);
  });
  return printers;
}

/**
 * Scan active private RFC1918 /24 router subnets (plus any optional validated
 * extra RFC1918 subnets) on TCP port 9100, Star UDP port 22222, and local ARP
 * Star Micronics MAC OUIs (00:11:62 / 00:1d:12), then identify any Star TSP100III
 * or network thermal printers found.
 *
 * Always runs Star UDP 22222 + Star ARP OUI probes first. When `fastStarOnly: true`
 * and Star printers are found, returns immediately without waiting for the /24 sweep.
 */
async function discoverLanPrinters(options) {
  const startedAt = Date.now();
  const fastStarOnly = Boolean(options && options.fastStarOnly === true);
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

  // Phase 1 (fast-path): Star UDP 22222 discovery + local ARP Star OUI lookup.
  const runUdp = !(options && options._skipUdpForTest);
  const runArp = !(options && options._skipArpForTest) && (
    !(options && Array.isArray(options._explicitHostsForTest)) ||
    typeof (options && options._arpOutputForTest) === 'string'
  );
  const [udpStarMap, arpStarEntries] = await Promise.all([
    runUdp ? discoverStarUdpPrinters(broadcastTargets, options) : Promise.resolve(new Map()),
    runArp ? discoverStarHostsFromArp(options) : Promise.resolve([]),
  ]);

  const arpStarMap = new Map();
  for (const entry of arpStarEntries) {
    if (entry && entry.host) arpStarMap.set(entry.host, entry.mac || '');
  }

  const reachableIpSet = new Set();
  for (const udpIp of udpStarMap.keys()) {
    reachableIpSet.add(udpIp);
  }

  // Verify ARP-only Star candidates are actually reachable on TCP 9100 (filters stale ARP entries).
  const arpOnlyIps = [...arpStarMap.keys()].filter((ip) => !reachableIpSet.has(ip));
  if (arpOnlyIps.length > 0) {
    const arpConnectTimeout = fastStarOnly ? Math.min(connectTimeoutMs, 200) : connectTimeoutMs;
    await Promise.all(
      arpOnlyIps.map(async (ip) => {
        const open = await testTcpPort(ip, port, arpConnectTimeout);
        if (open) reachableIpSet.add(ip);
      })
    );
  }

  const identifyHost = async (ip, bannerOptions) => {
    const httpBanner = await probeHttpBanner(ip, bannerOptions);
    const udpBanner = udpStarMap.get(ip) || '';
    const arpMac = arpStarMap.get(ip) || '';
    const arpHint = arpMac ? `Star Micronics MAC ${arpMac}` : '';
    const combinedBanner = [udpBanner, arpHint, httpBanner].filter(Boolean).join('\n');
    return identifyLanPrinterBanner(combinedBanner, ip, port);
  };

  if (fastStarOnly && reachableIpSet.size > 0) {
    const fastBannerOptions = options && Number.isFinite(options.bannerTimeoutMs)
      ? options
      : Object.assign({}, options || {}, { bannerTimeoutMs: 100 });
    const fastPrinters = sortDiscoveredPrinters(
      await Promise.all([...reachableIpSet].map((ip) => identifyHost(ip, fastBannerOptions)))
    );
    return {
      ok: true,
      printers: fastPrinters,
      scannedSubnets,
      fastPath: true,
      durationMs: Date.now() - startedAt,
    };
  }

  // Phase 2: Full /24 TCP sweep (skipping IPs already verified in Phase 1).
  const sweepTargets = targets.filter((ip) => !reachableIpSet.has(ip));
  let cursor = 0;
  async function worker() {
    while (cursor < sweepTargets.length) {
      const idx = cursor;
      cursor += 1;
      const ip = sweepTargets[idx];
      // eslint-disable-next-line no-await-in-loop
      const open = await testTcpPort(ip, port, connectTimeoutMs);
      if (open) reachableIpSet.add(ip);
    }
  }
  const workers = [];
  const workerCount = Math.min(concurrency, Math.max(1, sweepTargets.length));
  for (let i = 0; i < workerCount; i += 1) workers.push(worker());
  await Promise.all(workers);

  const printers = sortDiscoveredPrinters(
    await Promise.all([...reachableIpSet].map((ip) => identifyHost(ip, options)))
  );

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
 * Serialized through the per-printer FIFO queue. Supports `openDrawer: true` to
 * append the Star BEL (0x07) cash-drawer DK pulse within the 2 MiB payload cap.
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
  const basePayload = normalizePayloadBytes(params && params.bytes);
  if (!basePayload) {
    return Promise.resolve({
      ok: false,
      printed: false,
      error: 'Invalid Or Oversized Print Payload.',
    });
  }
  const openDrawer = Boolean(params && params.openDrawer === true);
  let payload = basePayload;
  if (openDrawer) {
    if (basePayload.length + STAR_CASH_DRAWER_KICK_BYTES.length > MAX_RAW_PAYLOAD_BYTES) {
      return Promise.resolve({
        ok: false,
        printed: false,
        error: 'Invalid Or Oversized Print Payload.',
      });
    }
    payload = Buffer.concat([basePayload, STAR_CASH_DRAWER_KICK_BYTES]);
  }

  const timeoutMs = (options && Number.isFinite(options.timeoutMs))
    ? options.timeoutMs
    : DEFAULT_PRINT_TIMEOUT_MS;
  const closeGraceMs = (options && Number.isFinite(options.closeGraceMs))
    ? options.closeGraceMs
    : 400;

  return enqueuePrinterTask(`${host}:${port}`, () => new Promise((resolve) => {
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

    const buildSuccess = () => ({
      ok: true,
      printed: true,
      ...(openDrawer ? { drawerKicked: true } : {}),
      bytesWritten: payload.length,
      host,
      port,
    });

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
    // Drain any unsolicited Star ASB bytes so the socket always observes peer FIN cleanly.
    socket.resume();

    socket.once('connect', () => {
      connected = true;
      socket.end(payload);
    });

    // Wait for TCP FIN flush and a brief clean close grace so Star LAN printers
    // never receive an abrupt TCP RST before reading the trailing raster lines.
    socket.once('finish', () => {
      writeFinished = true;
      graceTimer = setTimeout(() => {
        try { socket.unref(); } catch { /* ignore */ }
        done(buildSuccess(), false);
      }, closeGraceMs);
    });

    socket.once('close', () => {
      if (writeFinished) {
        done(buildSuccess(), false);
      }
    });

    socket.once('error', (err) => {
      if (writeFinished) {
        done(buildSuccess(), false);
        return;
      }
      done({
        ok: false,
        printed: false,
        error: `LAN Print Failed (${host}:${port}): ${(err && err.code) || (err && err.message) || 'Connection Error'}`,
      }, true);
    });
  }));
}

/**
 * Trigger the Star cash-drawer DK pulse (BEL / 0x07) over raw TCP port 9100
 * through the same RFC1918 + port 9100..9109 checks and serialized FIFO queue.
 * Accepts either `(host, port, opts)` or `({ host, port }, opts)`.
 */
async function kickCashDrawer(hostOrParams, portOrOptions, maybeOptions) {
  let rawHost;
  let rawPort;
  let options;
  if (hostOrParams && typeof hostOrParams === 'object' && !Array.isArray(hostOrParams)) {
    rawHost = hostOrParams.host;
    rawPort = hostOrParams.port;
    options = portOrOptions && typeof portOrOptions === 'object' ? portOrOptions : maybeOptions;
  } else {
    rawHost = hostOrParams;
    rawPort = portOrOptions;
    options = maybeOptions;
  }

  const host = validateHost(rawHost, options);
  if (!host) {
    return {
      ok: false,
      kicked: false,
      error: 'Invalid Local Network Printer Address.',
    };
  }
  const port = normalizePrinterPort(rawPort, options);
  if (port === null) {
    return {
      ok: false,
      kicked: false,
      error: 'Invalid Printer Port (Allowed: 9100-9109).',
    };
  }

  const res = await sendRawToLanPrinter(
    { host, port, bytes: STAR_CASH_DRAWER_KICK_BYTES },
    options
  );
  if (!res || !res.ok) {
    return {
      ok: false,
      kicked: false,
      host,
      port,
      error: (res && res.error) || 'Cash Drawer Kick Failed.',
    };
  }
  return {
    ok: true,
    kicked: true,
    bytesWritten: res.bytesWritten,
    host,
    port,
  };
}

module.exports = {
  DEFAULT_PRINTER_PORT,
  MIN_PRINTER_PORT,
  MAX_PRINTER_PORT,
  STAR_UDP_DISCOVERY_PORT,
  STAR_MAC_OUIS,
  STAR_CASH_DRAWER_KICK_BYTES,
  STAR_ASB_STATUS_REQUEST_BYTES,
  MAX_RAW_PAYLOAD_BYTES,
  MAX_SILENT_HTML_BYTES,
  MIN_PAGE_SIZE_MICRONS,
  MAX_PAGE_SIZE_MICRONS,
  MIN_SILENT_COPIES,
  MAX_SILENT_COPIES,
  MAX_PRINTER_QUEUE_DEPTH,
  enqueuePrinterTask,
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
  parseArpStarHosts,
  discoverStarHostsFromArp,
  parseStarAsbStatus,
  queryStarPrinterStatus,
  probeLanPrinter,
  discoverLanPrinters,
  sendRawToLanPrinter,
  kickCashDrawer,
};
