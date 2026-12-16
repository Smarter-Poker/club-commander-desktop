'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPrintSpool, MAX_SPOOL_ENTRY_BYTES } = require('../src/printSpool');

test('createPrintSpool persists failed LAN print jobs atomically to disk, survives reload, retries, and dismisses cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spool-test-'));
  const filePath = path.join(dir, 'print-spool.json');

  try {
    let now = 1700000000000;
    const sent = [];
    let shouldSucceed = false;

    const spool1 = createPrintSpool({
      filePath,
      now: () => now,
      sendRaw: async (params) => {
        sent.push(params);
        if (shouldSucceed) {
          return { ok: true, printed: true, bytesWritten: params.bytes.length, host: params.host, port: params.port };
        }
        return { ok: false, printed: false, error: 'Printer Still Offline' };
      },
    });

    // Rejects non-RFC1918 and oversized payloads
    assert.equal(spool1.enqueue({ host: '8.8.8.8', port: 9100, bytes: Buffer.from([1, 2]) }).ok, false);
    assert.equal(spool1.enqueue({ host: '127.0.0.1', port: 9100, bytes: Buffer.from([1, 2]) }).ok, false);
    assert.equal(spool1.enqueue({ host: '192.168.0.80', port: 80, bytes: Buffer.from([1, 2]) }).ok, false);
    assert.equal(spool1.enqueue({ host: '192.168.0.80', port: 9100, bytes: Buffer.alloc(MAX_SPOOL_ENTRY_BYTES + 1, 1) }).ok, false);

    // Enqueues valid failed slips
    const e1 = spool1.enqueue({
      host: '192.168.0.80',
      port: 9100,
      bytes: Buffer.from([0x1b, 0x2a, 0x72, 0x52, 0x01]),
      title: 'Tournament Buy-In #471',
      openDrawer: true,
      buzzer: true,
      error: 'EHOSTUNREACH',
    });
    assert.equal(e1.ok, true);
    assert.equal(e1.count, 1);
    assert.equal(e1.entry.title, 'Tournament Buy-In #471');
    assert.equal(e1.entry.openDrawer, true);
    assert.equal(e1.entry.buzzer, true);
    assert.equal('bytesBase64' in e1.entry, false);

    const e2 = spool1.enqueue({
      host: '192.168.0.80',
      port: 9100,
      bytes: Buffer.from([0x1b, 0x2a, 0x72, 0x52, 0x02]),
      title: 'Cashier Drop Tape',
      error: 'ETIMEDOUT',
    });
    assert.equal(e2.ok, true);
    assert.equal(e2.count, 2);

    // Reload from disk in a fresh spool instance (simulates app restart)
    const spool2 = createPrintSpool({
      filePath,
      now: () => now,
      sendRaw: async (params) => {
        sent.push(params);
        if (shouldSucceed) {
          return { ok: true, printed: true, bytesWritten: params.bytes.length, host: params.host, port: params.port };
        }
        return { ok: false, printed: false, error: 'Printer Still Offline' };
      },
    });
    assert.equal(spool2.count(), 2);
    assert.equal(spool2.list()[0].id, e1.entry.id);

    // Retry while offline increments attempts and retains jobs
    const failRetry = await spool2.retry(e1.entry.id);
    assert.equal(failRetry.ok, false);
    assert.equal(failRetry.retried, 1);
    assert.equal(failRetry.failed, 1);
    assert.equal(failRetry.remaining, 2);
    assert.equal(spool2.list()[0].attempts, 2);
    assert.equal(spool2.list()[0].lastError, 'Printer Still Offline');

    // Dismiss second job
    const dis = spool2.dismiss(e2.entry.id);
    assert.equal(dis.ok, true);
    assert.equal(dis.removed, 1);
    assert.equal(dis.remaining, 1);

    // Retry remaining job when printer recovers
    shouldSucceed = true;
    const okRetry = await spool2.retry();
    assert.equal(okRetry.ok, true);
    assert.equal(okRetry.retried, 1);
    assert.equal(okRetry.succeeded, 1);
    assert.equal(okRetry.remaining, 0);
    assert.equal(spool2.count(), 0);
    assert.equal(sent[sent.length - 1].openDrawer, true);
    assert.equal(sent[sent.length - 1].buzzer, true);

    // TTL expiration prunes stale jobs automatically
    spool2.enqueue({ host: '192.168.0.80', port: 9100, bytes: Buffer.from([1, 2, 3]), title: 'Old Slip' });
    assert.equal(spool2.count(), 1);
    now += 25 * 60 * 60 * 1000; // +25h
    assert.equal(spool2.count(), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createPrintSpool persists failed Bluetooth Star TSP100III jobs and dispatches to sendRawBluetooth on retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spool-bt-test-'));
  const filePath = path.join(dir, 'print-spool.json');

  try {
    const btSent = [];
    const spool1 = createPrintSpool({
      filePath,
      sendRawBluetooth: async (params) => {
        btSent.push(params);
        return { ok: true, printed: true, transport: 'bluetooth', queueName: params.queueName, bytesWritten: params.bytes.length };
      },
    });

    // Rejects invalid/office Bluetooth queue names
    assert.equal(spool1.enqueue({ transport: 'bluetooth', queueName: '-bad', bytes: Buffer.from([1, 2]) }).ok, false);
    assert.equal(spool1.enqueue({ transport: 'bluetooth', queueName: 'Brother_QL_820NWB', bytes: Buffer.from([1, 2]) }).ok, false);

    const btJob = spool1.enqueue({
      transport: 'bluetooth',
      queueName: 'Star_TSP100IIIBI',
      bytes: Buffer.from([0x1b, 0x2a, 0x72, 0x41, 0x1b, 0x2a, 0x72, 0x42]),
      title: 'Bluetooth Cashier Slip',
      openDrawer: true,
      buzzer: true,
      error: 'Bluetooth Printer Offline',
    });
    assert.equal(btJob.ok, true);
    assert.equal(btJob.entry.transport, 'bluetooth');
    assert.equal(btJob.entry.queueName, 'Star_TSP100IIIBI');

    // Reload from disk and retry via sendRawBluetooth
    const spool2 = createPrintSpool({
      filePath,
      sendRawBluetooth: async (params) => {
        btSent.push(params);
        return { ok: true, printed: true, transport: 'bluetooth', queueName: params.queueName, bytesWritten: params.bytes.length };
      },
    });
    assert.equal(spool2.count(), 1);
    assert.equal(spool2.list()[0].transport, 'bluetooth');
    assert.equal(spool2.list()[0].queueName, 'Star_TSP100IIIBI');

    const retried = await spool2.retry();
    assert.equal(retried.ok, true);
    assert.equal(retried.succeeded, 1);
    assert.equal(retried.remaining, 0);
    assert.equal(btSent.length, 1);
    assert.equal(btSent[0].queueName, 'Star_TSP100IIIBI');
    assert.equal(btSent[0].openDrawer, true);
    assert.equal(btSent[0].buzzer, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
