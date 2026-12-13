'use strict';

/**
 * Localhost Companion Print Bridge for Club Commander Desktop.
 *
 * Binds strictly to IPv4 loopback (127.0.0.1:18100) so ordinary web browsers
 * running https://commander.smarter.poker or https://smarter.poker on the same
 * workstation can use the exact same Star TSP100III Router/LAN discovery,
 * raw TCP port-9100 printing, and zero-dialog silent OS receipt printing
 * available inside the Club Commander Desktop window.
 *
 * Security boundaries (fail-closed):
 *  - Bound strictly to 127.0.0.1 (never reachable from other devices on the LAN)
 *  - DNS-rebinding defense: Host header must match 127.0.0.1:<port> or localhost:<port>
 *  - Strict Origin allowlist via policy.isAppUrl (smarter.poker / commander.smarter.poker only)
 *  - Never emits Access-Control-Allow-Origin: *
 *  - Delegates every LAN operation to src/lanPrinter.js (RFC1918 IPv4 + ports 9100..9109 + 2 MB cap)
 *  - Delegates silent OS print to the caller's JavaScript-disabled hidden print window
 */

const http = require('node:http');
const policy = require('./policy');
const lanPrinter = require('./lanPrinter');
const brotherQlPrinter = require('./brotherQlPrinter');

const LOCAL_BRIDGE_HOST = '127.0.0.1';
const LOCAL_BRIDGE_PORT = 18100;
const MAX_JSON_BODY_BYTES = 3 * 1024 * 1024; // Accommodates 2 MB base64-encoded thermal raster
const REQUEST_TIMEOUT_MS = 60000;

function isTrustedBridgeOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin) return false;
  return policy.isAppUrl(origin);
}

function isValidLoopbackHostHeader(hostHeader, expectedPort) {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) return false;
  const normalized = hostHeader.trim().toLowerCase();
  const port = Number(expectedPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

function setSecurityHeaders(res, trustedOrigin) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Vary', 'Origin, Access-Control-Request-Private-Network');
  if (trustedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', trustedOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
}

function sendJson(res, statusCode, payload, trustedOrigin) {
  setSecurityHeaders(res, trustedOrigin);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.statusCode = status;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        fail(413, 'Request Body Exceeds Maximum Size.');
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (total === 0) {
        resolve({});
        return;
      }
      const raw = Buffer.concat(chunks, total).toString('utf8');
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        const err = new Error('Invalid JSON Payload.');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', () => fail(400, 'Request Stream Failed.'));
  });
}

function createLocalPrintBridge(options = {}) {
  const version = typeof options.version === 'string' && options.version ? options.version : '0.0.0';
  const discoverImpl = typeof options.discover === 'function'
    ? options.discover
    : (params) => lanPrinter.discoverLanPrinters(params);
  const probeImpl = typeof options.probe === 'function'
    ? options.probe
    : (params) => lanPrinter.probeLanPrinter(params);
  const printRawImpl = typeof options.printRaw === 'function'
    ? options.printRaw
    : (params) => lanPrinter.sendRawToLanPrinter(params);
  const statusImpl = typeof options.status === 'function'
    ? options.status
    : (params) => lanPrinter.queryStarPrinterStatus(params);
  const kickDrawerImpl = typeof options.kickDrawer === 'function'
    ? options.kickDrawer
    : (params) => lanPrinter.kickCashDrawer(params);
  const listSystemPrintersImpl = typeof options.listSystemPrinters === 'function'
    ? options.listSystemPrinters
    : async () => ({ ok: true, printers: [] });
  const printSilentImpl = typeof options.printSilent === 'function'
    ? options.printSilent
    : async () => ({ ok: false, printed: false, error: 'Silent OS Printing Unavailable.' });
  const brotherRollStatusImpl = typeof options.brotherRollStatus === 'function'
    ? options.brotherRollStatus
    : (params) => brotherQlPrinter.probeBrotherRollStatus(params);
  const printBrotherQlImpl = typeof options.printBrotherQl === 'function'
    ? options.printBrotherQl
    : async (checked) => {
      const sendResult = await printRawImpl({
        host: checked.host,
        port: checked.port,
        bytes: checked.bytes,
      });
      if (!sendResult || !sendResult.ok) {
        return {
          ok: false,
          printed: false,
          host: checked.host,
          port: checked.port,
          error: (sendResult && sendResult.error) || 'Brother QL Print Failed.',
        };
      }
      return {
        ok: true,
        printed: true,
        host: checked.host,
        port: checked.port,
        bytesWritten: sendResult.bytesWritten || sendResult.bytesSent || checked.bytes.length,
        rasterLines: checked.rasterLines,
        copies: checked.copies,
        mode: checked.mode,
      };
    };

  let boundPort = Number.isInteger(options.port) ? options.port : LOCAL_BRIDGE_PORT;

  const server = http.createServer(async (req, res) => {
    const addr = server.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : boundPort;
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : '';

    if (!isValidLoopbackHostHeader(hostHeader, activePort)) {
      sendJson(res, 403, { ok: false, error: 'Invalid Host Header.' }, null);
      return;
    }

    if (!isTrustedBridgeOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: 'Unauthorized Origin.' }, null);
      return;
    }

    if (req.method === 'OPTIONS') {
      setSecurityHeaders(res, origin);
      res.statusCode = 204;
      res.end();
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${activePort}`);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid Request Path.' }, origin);
      return;
    }
    const pathname = parsedUrl.pathname;

    try {
      if (req.method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'club-commander-print-bridge',
          version,
          capabilities: {
            lanDiscovery: true,
            rawTcp9100: true,
            silentOsPrint: true,
            silentPrintPageSize: true,
            brotherQlRaster: true,
            brotherRollStatus: true,
            starStatus: true,
            cashDrawerKick: true,
            fifoQueue: true,
            trayPersistence: true,
          },
        }, origin);
        return;
      }

      if (req.method === 'GET' && pathname === '/system-printers') {
        const result = await listSystemPrintersImpl();
        const printers = Array.isArray(result?.printers)
          ? lanPrinter.sanitizeSystemPrinterList(result.printers)
          : [];
        sendJson(res, 200, {
          ok: result?.ok !== false,
          printers,
          ...(result?.error ? { error: String(result.error) } : {}),
        }, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/discover') {
        const body = await readJsonBody(req);
        const extraSubnets = Array.isArray(body.extraSubnets)
          ? body.extraSubnets.slice(0, 4).filter((s) => typeof s === 'string')
          : undefined;
        const fastStarOnly = body.fastStarOnly === true;
        const discoverParams = (extraSubnets || fastStarOnly)
          ? {
              ...(extraSubnets ? { extraSubnets } : {}),
              ...(fastStarOnly ? { fastStarOnly: true } : {}),
            }
          : undefined;
        const result = await discoverImpl(discoverParams);
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/probe') {
        const body = await readJsonBody(req);
        const result = await probeImpl({
          host: body.host,
          port: body.port,
        });
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/status') {
        const body = await readJsonBody(req);
        const host = lanPrinter.validateHost(body.host);
        if (!host) {
          sendJson(res, 400, {
            ok: false,
            online: false,
            error: 'Enter A Valid Local Network IPv4 Address (192.168.x.x, 10.x.x.x, Or 172.16-31.x.x).',
          }, origin);
          return;
        }
        const port = lanPrinter.normalizePrinterPort(body.port);
        if (port === null) {
          sendJson(res, 400, {
            ok: false,
            online: false,
            error: 'Printer Port Must Be Between 9100 And 9109.',
          }, origin);
          return;
        }
        const result = await statusImpl({ host, port });
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/kick-drawer') {
        const body = await readJsonBody(req);
        const host = lanPrinter.validateHost(body.host);
        if (!host) {
          sendJson(res, 400, {
            ok: false,
            kicked: false,
            error: 'Enter A Valid Local Network IPv4 Address (192.168.x.x, 10.x.x.x, Or 172.16-31.x.x).',
          }, origin);
          return;
        }
        const port = lanPrinter.normalizePrinterPort(body.port);
        if (port === null) {
          sendJson(res, 400, {
            ok: false,
            kicked: false,
            error: 'Printer Port Must Be Between 9100 And 9109.',
          }, origin);
          return;
        }
        const result = await kickDrawerImpl({ host, port });
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/print-raw') {
        const body = await readJsonBody(req);
        let bytes = null;
        if (typeof body.bytesBase64 === 'string' && body.bytesBase64.length > 0) {
          const compactB64 = body.bytesBase64.replace(/\s+/g, '');
          if (compactB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compactB64)) {
            sendJson(res, 400, { ok: false, printed: false, error: 'Invalid Base64 Print Payload.' }, origin);
            return;
          }
          bytes = Buffer.from(compactB64, 'base64');
        } else if (Array.isArray(body.bytes)) {
          if (body.bytes.length === 0) {
            sendJson(res, 400, { ok: false, printed: false, error: 'Print Payload Is Empty.' }, origin);
            return;
          }
          if (body.bytes.length > lanPrinter.MAX_RAW_PAYLOAD_BYTES) {
            sendJson(res, 413, { ok: false, printed: false, error: 'Print Payload Exceeds 2 MB Limit.' }, origin);
            return;
          }
          bytes = lanPrinter.normalizePayloadBytes(body.bytes);
          if (!bytes) {
            sendJson(res, 400, { ok: false, printed: false, error: 'Invalid Byte Array Print Payload.' }, origin);
            return;
          }
        }
        if (!bytes || bytes.length === 0) {
          sendJson(res, 400, { ok: false, printed: false, error: 'Print Payload Is Empty.' }, origin);
          return;
        }
        const openDrawer = body.openDrawer === true;
        const maxUserBytes = openDrawer
          ? lanPrinter.MAX_RAW_PAYLOAD_BYTES - lanPrinter.STAR_CASH_DRAWER_KICK_BYTES.length
          : lanPrinter.MAX_RAW_PAYLOAD_BYTES;
        if (bytes.length > maxUserBytes) {
          sendJson(res, 413, { ok: false, printed: false, error: 'Print Payload Exceeds 2 MB Limit.' }, origin);
          return;
        }
        const result = await printRawImpl({
          host: body.host,
          port: body.port,
          bytes,
          ...(openDrawer ? { openDrawer: true } : {}),
        });
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/print-silent') {
        const body = await readJsonBody(req);
        const checked = lanPrinter.validateSilentPrintPayload(body);
        if (!checked.ok) {
          sendJson(res, 400, { ok: false, printed: false, error: checked.error }, origin);
          return;
        }
        const result = await printSilentImpl(checked.html, checked.deviceName, {
          pageSizeMicrons: checked.pageSizeMicrons,
          copies: checked.copies,
          ...(typeof checked.landscape === 'boolean' ? { landscape: checked.landscape } : {}),
        });
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === 'GET' && pathname === '/brother-roll-status') {
        const rawHost = parsedUrl.searchParams.get('host');
        const host = lanPrinter.validateHost(rawHost);
        if (!host) {
          const msg = 'Enter A Valid Local Network IPv4 Address (192.168.x.x, 10.x.x.x, Or 172.16-31.x.x).';
          sendJson(res, 400, {
            ok: false,
            loadedWidthMm: null,
            loadedLengthMm: null,
            isContinuousRoll: false,
            is62mm: false,
            mediaReady: [],
            warning: msg,
            error: msg,
          }, origin);
          return;
        }
        const result = await brotherRollStatusImpl({ host });
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/print-brother-ql') {
        const body = await readJsonBody(req);
        const checked = brotherQlPrinter.validateBrotherQlPayload(body);
        if (!checked.ok) {
          const status = /2 MiB/i.test(checked.error) ? 413 : 400;
          sendJson(res, status, { ok: false, printed: false, error: checked.error }, origin);
          return;
        }
        const result = await printBrotherQlImpl(checked, body);
        sendJson(res, 200, result, origin);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found.' }, origin);
    } catch (err) {
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      sendJson(res, code, {
        ok: false,
        error: (err && err.message) || 'Local Print Bridge Error.',
      }, origin);
    }
  });

  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = 10000;

  return {
    server,
    start(port = boundPort) {
      return new Promise((resolve) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          resolve({ ok: false, error: err && err.code ? err.code : (err && err.message) || 'LISTEN_FAILED' });
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const addr = server.address();
          boundPort = addr && typeof addr === 'object' ? addr.port : port;
          resolve({ ok: true, host: LOCAL_BRIDGE_HOST, port: boundPort });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, LOCAL_BRIDGE_HOST);
      });
    },
    close() {
      return new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
      });
    },
  };
}

module.exports = {
  LOCAL_BRIDGE_HOST,
  LOCAL_BRIDGE_PORT,
  MAX_JSON_BODY_BYTES,
  REQUEST_TIMEOUT_MS,
  isTrustedBridgeOrigin,
  isValidLoopbackHostHeader,
  createLocalPrintBridge,
};
