'use strict';

/**
 * Disk-backed local print spool for Club Commander Desktop.
 *
 * Persists failed raw LAN thermal print jobs (up to 25 bounded entries, 256 KiB
 * max per job, 24-hour TTL) atomically inside Electron's userData directory so
 * a brief Wi-Fi drop, paper-out stall, or accidentally closed browser tab never
 * loses a tournament buy-in or cashier receipt.
 *
 * Security & operational boundaries:
 *  - Every spooled host/port is validated through lanPrinter RFC1918 + 9100..9109 checks.
 *  - No background retry timer or polling loop: jobs are retried strictly on demand
 *    (via /spool/retry, IPC, or the Tray quick action).
 *  - Atomic write via temporary file + rename prevents partial JSON corruption.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const lanPrinter = require('./lanPrinter');
const bluetoothPrinter = require('./bluetoothPrinter');

const MAX_SPOOL_ITEMS = 25;
const MAX_SPOOL_ENTRY_BYTES = 256 * 1024; // 256 KiB binary per spooled receipt
const SPOOL_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function sanitizeTitle(raw) {
  if (typeof raw !== 'string') return 'Thermal Receipt';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 120) : 'Thermal Receipt';
}

function sanitizeError(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function toPublicEntry(entry) {
  return {
    id: entry.id,
    createdAt: entry.createdAt,
    transport: entry.transport === 'bluetooth' ? 'bluetooth' : 'lan',
    host: entry.host || '',
    port: entry.port || 0,
    ...(entry.queueName ? { queueName: entry.queueName } : {}),
    title: entry.title,
    byteLength: entry.byteLength,
    openDrawer: Boolean(entry.openDrawer),
    buzzer: Boolean(entry.buzzer),
    attempts: entry.attempts,
    lastError: entry.lastError,
    lastAttemptAt: entry.lastAttemptAt,
  };
}

function createPrintSpool(options = {}) {
  const filePath = typeof options.filePath === 'string' && options.filePath.trim()
    ? options.filePath.trim()
    : null;
  const sendRawImpl = typeof options.sendRaw === 'function'
    ? options.sendRaw
    : (params) => lanPrinter.sendRawToLanPrinter(params);
  const sendRawBluetoothImpl = typeof options.sendRawBluetooth === 'function'
    ? options.sendRawBluetooth
    : (params) => bluetoothPrinter.sendRawToBluetoothPrinter(params);
  const validateOptions = options._validateOptionsForTest || undefined;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : SPOOL_TTL_MS;
  const maxItems = Number.isInteger(options.maxItems) && options.maxItems > 0
    ? Math.min(options.maxItems, 100)
    : MAX_SPOOL_ITEMS;

  let entries = [];
  let loaded = false;

  function isValidStoredEntry(raw, now) {
    if (!raw || typeof raw !== 'object') return false;
    if (typeof raw.id !== 'string' || !/^sp_[a-f0-9]{16}$/.test(raw.id)) return false;
    const isBt = raw.transport === 'bluetooth';
    if (isBt) {
      if (!bluetoothPrinter.isValidQueueNameSyntax(raw.queueName)) return false;
    } else {
      const host = lanPrinter.validateHost(raw.host, validateOptions);
      const port = lanPrinter.normalizePrinterPort(raw.port, validateOptions);
      if (!host || port === null) return false;
    }
    if (typeof raw.bytesBase64 !== 'string' || raw.bytesBase64.length === 0) return false;
    if (raw.bytesBase64.length % 4 !== 0 || !STRICT_BASE64_RE.test(raw.bytesBase64)) return false;
    const decoded = Buffer.from(raw.bytesBase64, 'base64');
    if (decoded.length === 0 || decoded.length > MAX_SPOOL_ENTRY_BYTES) return false;
    const createdAt = Number(raw.createdAt);
    if (!Number.isFinite(createdAt) || createdAt <= 0) return false;
    if (now - createdAt > ttlMs) return false;
    return true;
  }

  function persist() {
    if (!filePath) return;
    try {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmpPath = `${filePath}.tmp.${process.pid}.${nowFn()}`;
      const payload = JSON.stringify({ version: 1, entries }, null, 2);
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Never throw unhandled disk errors into the print bridge request loop.
    }
  }

  function ensureLoaded() {
    const now = nowFn();
    if (!loaded) {
      loaded = true;
      if (filePath && fs.existsSync(filePath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          const rawList = Array.isArray(parsed && parsed.entries) ? parsed.entries : [];
          entries = rawList
            .filter((item) => isValidStoredEntry(item, now))
            .slice(-maxItems)
            .map((item) => {
              const isBt = item.transport === 'bluetooth';
              return {
                id: item.id,
                createdAt: Number(item.createdAt),
                transport: isBt ? 'bluetooth' : 'lan',
                host: isBt ? '' : lanPrinter.validateHost(item.host, validateOptions),
                port: isBt ? 0 : lanPrinter.normalizePrinterPort(item.port, validateOptions),
                ...(isBt ? { queueName: String(item.queueName).trim() } : {}),
                title: sanitizeTitle(item.title),
                bytesBase64: item.bytesBase64,
                byteLength: Buffer.from(item.bytesBase64, 'base64').length,
                openDrawer: Boolean(item.openDrawer),
                buzzer: Boolean(item.buzzer),
                attempts: Number.isInteger(item.attempts) && item.attempts > 0 ? item.attempts : 1,
                lastError: sanitizeError(item.lastError),
                lastAttemptAt: Number.isFinite(Number(item.lastAttemptAt)) ? Number(item.lastAttemptAt) : Number(item.createdAt),
              };
            });
        } catch {
          entries = [];
        }
      }
    }

    const before = entries.length;
    entries = entries.filter((item) => (now - item.createdAt) <= ttlMs);
    if (entries.length !== before) {
      persist();
    }
  }

  function list() {
    ensureLoaded();
    return entries.map(toPublicEntry);
  }

  function count() {
    ensureLoaded();
    return entries.length;
  }

  function enqueue(params) {
    ensureLoaded();
    if (!params || typeof params !== 'object') {
      return { ok: false, error: 'Invalid Spool Job.' };
    }
    const isBt = params.transport === 'bluetooth';
    let host = '';
    let port = 0;
    let queueName = '';
    if (isBt) {
      if (!bluetoothPrinter.isValidQueueNameSyntax(params.queueName)) {
        return { ok: false, error: 'Invalid Bluetooth Printer Queue Name.' };
      }
      queueName = String(params.queueName).trim();
    } else {
      host = lanPrinter.validateHost(params.host, validateOptions);
      if (!host) {
        return { ok: false, error: 'Invalid Local Network Printer Address.' };
      }
      port = lanPrinter.normalizePrinterPort(params.port, validateOptions);
      if (port === null) {
        return { ok: false, error: 'Invalid Printer Port (Allowed: 9100-9109).' };
      }
    }
    const bytes = lanPrinter.normalizePayloadBytes(params.bytes);
    if (!bytes) {
      return { ok: false, error: 'Invalid Print Payload.' };
    }
    if (bytes.length > MAX_SPOOL_ENTRY_BYTES) {
      return { ok: false, error: 'Print Payload Exceeds 256 KiB Spool Limit.' };
    }

    const now = nowFn();
    const entry = {
      id: `sp_${crypto.randomBytes(8).toString('hex')}`,
      createdAt: now,
      transport: isBt ? 'bluetooth' : 'lan',
      host,
      port,
      ...(isBt ? { queueName } : {}),
      title: sanitizeTitle(params.title),
      bytesBase64: bytes.toString('base64'),
      byteLength: bytes.length,
      openDrawer: Boolean(params.openDrawer === true),
      buzzer: Boolean(params.buzzer === true),
      attempts: 1,
      lastError: sanitizeError(params.error || 'Printer Offline'),
      lastAttemptAt: now,
    };

    entries.push(entry);
    if (entries.length > maxItems) {
      entries = entries.slice(-maxItems);
    }
    persist();
    return { ok: true, entry: toPublicEntry(entry), count: entries.length };
  }

  function dismiss(id) {
    ensureLoaded();
    if (id === 'all') {
      const removed = entries.length;
      entries = [];
      persist();
      return { ok: true, removed, remaining: 0 };
    }
    if (typeof id !== 'string' || !id.trim()) {
      return { ok: false, removed: 0, remaining: entries.length, error: 'Spool Job ID Is Required.' };
    }
    const target = id.trim();
    const before = entries.length;
    entries = entries.filter((item) => item.id !== target);
    const removed = before - entries.length;
    if (removed > 0) persist();
    return { ok: true, removed, remaining: entries.length };
  }

  async function retry(id) {
    ensureLoaded();
    const targetId = typeof id === 'string' && id.trim() && id.trim() !== 'all' ? id.trim() : null;
    const candidates = targetId
      ? entries.filter((item) => item.id === targetId)
      : [...entries];

    if (candidates.length === 0) {
      return {
        ok: true,
        retried: 0,
        succeeded: 0,
        failed: 0,
        remaining: entries.length,
        results: [],
      };
    }

    let succeeded = 0;
    let failed = 0;
    const results = [];

    for (const item of candidates) {
      const bytes = Buffer.from(item.bytesBase64, 'base64');
      let res;
      try {
        if (item.transport === 'bluetooth') {
          // eslint-disable-next-line no-await-in-loop
          res = await sendRawBluetoothImpl({
            queueName: item.queueName,
            bytes,
            title: item.title,
            ...(item.openDrawer ? { openDrawer: true } : {}),
            ...(item.buzzer ? { buzzer: true } : {}),
          });
        } else {
          // eslint-disable-next-line no-await-in-loop
          res = await sendRawImpl({
            host: item.host,
            port: item.port,
            bytes,
            ...(item.openDrawer ? { openDrawer: true } : {}),
            ...(item.buzzer ? { buzzer: true } : {}),
          });
        }
      } catch (err) {
        res = { ok: false, printed: false, error: (err && err.message) || 'Retry Failed.' };
      }

      if (res && res.ok && res.printed !== false) {
        succeeded += 1;
        entries = entries.filter((entry) => entry.id !== item.id);
        results.push({
          id: item.id,
          ok: true,
          printed: true,
          transport: item.transport === 'bluetooth' ? 'bluetooth' : 'lan',
          host: item.host,
          port: item.port,
          ...(item.queueName ? { queueName: item.queueName } : {}),
        });
      } else {
        failed += 1;
        const idx = entries.findIndex((entry) => entry.id === item.id);
        if (idx !== -1) {
          entries[idx] = Object.assign({}, entries[idx], {
            attempts: entries[idx].attempts + 1,
            lastAttemptAt: nowFn(),
            lastError: sanitizeError((res && res.error) || 'Printer Unreachable'),
          });
        }
        results.push({
          id: item.id,
          ok: false,
          printed: false,
          transport: item.transport === 'bluetooth' ? 'bluetooth' : 'lan',
          host: item.host,
          port: item.port,
          ...(item.queueName ? { queueName: item.queueName } : {}),
          error: sanitizeError((res && res.error) || 'Printer Unreachable'),
        });
      }
    }

    persist();
    return {
      ok: failed === 0,
      retried: candidates.length,
      succeeded,
      failed,
      remaining: entries.length,
      results,
    };
  }

  return {
    list,
    count,
    enqueue,
    dismiss,
    retry,
  };
}

module.exports = {
  MAX_SPOOL_ITEMS,
  MAX_SPOOL_ENTRY_BYTES,
  SPOOL_TTL_MS,
  createPrintSpool,
};
