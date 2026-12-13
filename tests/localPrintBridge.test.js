'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  LOCAL_BRIDGE_HOST,
  LOCAL_BRIDGE_PORT,
  isTrustedBridgeOrigin,
  isValidLoopbackHostHeader,
  createLocalPrintBridge,
} = require('../src/localPrintBridge');

function requestJson(port, { method = 'GET', path = '/health', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('isTrustedBridgeOrigin strictly enforces exact Smarter.Poker / Commander HTTPS origins', () => {
  assert.equal(LOCAL_BRIDGE_HOST, '127.0.0.1');
  assert.equal(LOCAL_BRIDGE_PORT, 18100);
  assert.equal(isTrustedBridgeOrigin('https://commander.smarter.poker'), true);
  assert.equal(isTrustedBridgeOrigin('https://smarter.poker'), true);
  assert.equal(isTrustedBridgeOrigin('https://www.smarter.poker'), true);

  assert.equal(isTrustedBridgeOrigin(''), false);
  assert.equal(isTrustedBridgeOrigin('http://commander.smarter.poker'), false);
  assert.equal(isTrustedBridgeOrigin('https://commander.smarter.poker/path'), false);
  assert.equal(isTrustedBridgeOrigin('https://commander.smarter.poker:8443'), false);
  assert.equal(isTrustedBridgeOrigin('https://evil.example'), false);
  assert.equal(isTrustedBridgeOrigin('https://commander.smarter.poker.evil.example'), false);
  assert.equal(isTrustedBridgeOrigin('http://127.0.0.1:3000'), false);
  assert.equal(isTrustedBridgeOrigin('null'), false);
});

test('isValidLoopbackHostHeader blocks DNS rebinding Host headers', () => {
  assert.equal(isValidLoopbackHostHeader('127.0.0.1:18100', 18100), true);
  assert.equal(isValidLoopbackHostHeader('localhost:18100', 18100), true);
  assert.equal(isValidLoopbackHostHeader('LOCALHOST:18100', 18100), true);
  assert.equal(isValidLoopbackHostHeader('127.0.0.1:9999', 18100), false);
  assert.equal(isValidLoopbackHostHeader('evil.example:18100', 18100), false);
  assert.equal(isValidLoopbackHostHeader('rebind.smarter.poker:18100', 18100), false);
  assert.equal(isValidLoopbackHostHeader('', 18100), false);
});

test('Local print bridge rejects missing Origin, untrusted Origin, and spoofed Host with 403 and no CORS headers', async () => {
  const bridge = createLocalPrintBridge({ version: '1.1.5' });
  const started = await bridge.start(0);
  assert.equal(started.ok, true);
  assert.equal(started.host, '127.0.0.1');

  try {
    const noOrigin = await requestJson(started.port, { path: '/health' });
    assert.equal(noOrigin.status, 403);
    assert.equal(noOrigin.headers['access-control-allow-origin'], undefined);

    const evilOrigin = await requestJson(started.port, {
      path: '/health',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.headers['access-control-allow-origin'], undefined);

    const evilPreflight = await requestJson(started.port, {
      method: 'OPTIONS',
      path: '/discover',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilPreflight.status, 403);
    assert.equal(evilPreflight.headers['access-control-allow-origin'], undefined);

    const dnsRebind = await requestJson(started.port, {
      path: '/health',
      headers: {
        Host: 'rebind.evil.example:18100',
        Origin: 'https://commander.smarter.poker',
      },
    });
    assert.equal(dnsRebind.status, 403);
    assert.equal(dnsRebind.headers['access-control-allow-origin'], undefined);
  } finally {
    await bridge.close();
  }
});

test('Local print bridge serves OPTIONS PNA preflight, health, discover, probe, print-raw, system-printers, and print-silent for trusted Commander origins', async () => {
  const received = { discover: null, probe: null, printRaw: null, printSilent: null };
  const bridge = createLocalPrintBridge({
    version: '1.1.5',
    discover: async (params) => {
      received.discover = params;
      return {
        ok: true,
        printers: [{ host: '192.168.0.88', port: 9100, name: 'Star TSP100III (LAN)', isStarTsp100: true, isThermalReceiptPrinter: true }],
        scannedSubnets: ['192.168.0.0/24', '10.1.10.0/24'],
      };
    },
    probe: async (params) => {
      received.probe = params;
      return { ok: true, reachable: true, printer: { host: params.host, port: params.port || 9100, name: 'Star TSP100III (LAN)', isStarTsp100: true } };
    },
    printRaw: async (params) => {
      received.printRaw = params;
      return { ok: true, printed: true, bytesSent: params.bytes.length, host: params.host, port: params.port || 9100 };
    },
    listSystemPrinters: async () => ({
      ok: true,
      printers: [
        { name: 'Star_TSP143III', displayName: 'Star TSP100III', isDefault: true, status: 0 },
        { name: 'Brother_QL820', displayName: 'Brother QL-820NWB', isDefault: false, status: 0 },
      ],
    }),
    printSilent: async (html, deviceName) => {
      received.printSilent = { html, deviceName };
      return { ok: true, printed: true, deviceName: deviceName || '' };
    },
  });

  const started = await bridge.start(0);
  assert.equal(started.ok, true);
  const trustedOrigin = 'https://commander.smarter.poker';

  try {
    // 1. OPTIONS Private Network Access preflight
    const opt = await requestJson(started.port, {
      method: 'OPTIONS',
      path: '/discover',
      headers: { Origin: trustedOrigin, 'Access-Control-Request-Private-Network': 'true' },
    });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers['access-control-allow-origin'], trustedOrigin);
    assert.equal(opt.headers['access-control-allow-private-network'], 'true');

    // 2. GET /health
    const health = await requestJson(started.port, { path: '/health', headers: { Origin: trustedOrigin } });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.service, 'club-commander-print-bridge');
    assert.equal(health.json.version, '1.1.5');
    assert.equal(health.json.capabilities.rawTcp9100, true);
    assert.equal(health.json.capabilities.silentOsPrint, true);

    // 3. POST /discover with extraSubnets capped to 4
    const disc = await requestJson(started.port, {
      method: 'POST',
      path: '/discover',
      headers: { Origin: 'https://smarter.poker' },
      body: { extraSubnets: ['10.1.10', '192.168.1', '192.168.2', '192.168.3', '192.168.4'] },
    });
    assert.equal(disc.status, 200);
    assert.equal(disc.headers['access-control-allow-origin'], 'https://smarter.poker');
    assert.deepEqual(received.discover, { extraSubnets: ['10.1.10', '192.168.1', '192.168.2', '192.168.3'] });
    assert.equal(disc.json.printers[0].host, '192.168.0.88');

    // 4. POST /probe
    const probe = await requestJson(started.port, {
      method: 'POST',
      path: '/probe',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.88', port: 9100 },
    });
    assert.equal(probe.status, 200);
    assert.equal(probe.json.reachable, true);
    assert.deepEqual(received.probe, { host: '192.168.0.88', port: 9100 });

    // 5. POST /print-raw with base64 Star Graphic bytes
    const rawBytes = Buffer.from([0x1b, 0x2a, 0x72, 0x52, 0x1b, 0x2a, 0x72, 0x41]);
    const pr = await requestJson(started.port, {
      method: 'POST',
      path: '/print-raw',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.88', port: 9100, bytesBase64: rawBytes.toString('base64') },
    });
    assert.equal(pr.status, 200);
    assert.equal(pr.json.printed, true);
    assert.equal(pr.json.bytesSent, rawBytes.length);
    assert.deepEqual(received.printRaw.bytes, rawBytes);

    // 6. GET /system-printers (Star sorted first)
    const sys = await requestJson(started.port, {
      path: '/system-printers',
      headers: { Origin: trustedOrigin },
    });
    assert.equal(sys.status, 200);
    assert.equal(sys.json.printers.length, 2);
    assert.equal(sys.json.printers[0].isStarTsp100, true);

    // 7. POST /print-silent
    const silent = await requestJson(started.port, {
      method: 'POST',
      path: '/print-silent',
      headers: { Origin: trustedOrigin },
      body: { html: '<html><body>Receipt</body></html>', deviceName: 'Star_TSP143III' },
    });
    assert.equal(silent.status, 200);
    assert.equal(silent.json.printed, true);
    assert.deepEqual(received.printSilent, {
      html: '<html><body>Receipt</body></html>',
      deviceName: 'Star_TSP143III',
    });

    // 8. POST /print-silent rejects empty HTML with 400
    const badSilent = await requestJson(started.port, {
      method: 'POST',
      path: '/print-silent',
      headers: { Origin: trustedOrigin },
      body: { html: '   ' },
    });
    assert.equal(badSilent.status, 400);
    assert.equal(badSilent.json.printed, false);

    // 9. POST /print-raw rejects empty payload with 400
    const badRaw = await requestJson(started.port, {
      method: 'POST',
      path: '/print-raw',
      headers: { Origin: trustedOrigin },
      body: { host: '192.168.0.88', port: 9100, bytesBase64: '' },
    });
    assert.equal(badRaw.status, 400);
    assert.equal(badRaw.json.printed, false);
  } finally {
    await bridge.close();
  }
});
