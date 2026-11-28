'use strict';

// The signing plan and the update-metadata refresh, as pure functions.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { signingPlan, decodeCertificate, main } = require('../scripts/signing-plan.cjs');
const { refreshYaml, main: refresh } = require('../scripts/refresh-update-info.cjs');

const P8 = '-----BEGIN PRIVATE KEY-----\nMIGT\n-----END PRIVATE KEY-----';
const CERT = Buffer.alloc(2048, 7).toString('base64');
const API = { APPLE_API_KEY: P8, APPLE_API_KEY_ID: 'KEYID', APPLE_API_ISSUER: 'issuer-uuid' };
const APPLE_ID = { APPLE_ID: 'a@b.c', APPLE_APP_SPECIFIC_PASSWORD: 'pw', APPLE_TEAM_ID: 'TEAM' };
const AZURE = {
  AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c', AZURE_CLIENT_SECRET: 's',
  AZURE_SIGNING_ENDPOINT: 'https://eus.codesigning.azure.net', AZURE_SIGNING_ACCOUNT: 'acct',
  AZURE_SIGNING_PROFILE: 'prof', AZURE_SIGNING_PUBLISHER_NAME: 'Smarter.Poker',
};

test('No secrets: every platform builds unsigned with no overlay (the 1.1.0 build)', () => {
  for (const platform of ['mac', 'win', 'linux']) {
    const plan = signingPlan(platform, {});
    assert.equal(plan.signed, false, platform);
    assert.equal(plan.notarize, false, platform);
    assert.equal(plan.overlay, null, platform);
    assert.deepEqual(plan.errors, [], platform);
  }
  // Empty strings are what GitHub passes for a missing secret.
  assert.equal(signingPlan('mac', { CSC_LINK: '', ...Object.fromEntries(Object.keys(API).map((k) => [k, ''])) }).signed, false);
  assert.equal(signingPlan('win', { WIN_CSC_LINK: '  ' }).signed, false);
});

test('macOS: CSC_LINK signs; notarization only with a complete Apple set, API key preferred', () => {
  const signedOnly = signingPlan('mac', { CSC_LINK: CERT });
  assert.equal(signedOnly.signed, true);
  assert.equal(signedOnly.notarize, false);
  assert.deepEqual(signedOnly.overlay, {
    forceCodeSigning: true,
    electronFuses: { enableEmbeddedAsarIntegrityValidation: true },
    mac: { notarize: false },
    dmg: { sign: true },
  });

  const api = signingPlan('mac', { CSC_LINK: CERT, ...API, ...APPLE_ID });
  assert.equal(api.notarize, true);
  assert.equal(api.notarizeMethod, 'api-key');
  assert.equal(api.overlay.mac.notarize, true);

  const id = signingPlan('mac', { CSC_LINK: CERT, ...APPLE_ID });
  assert.equal(id.notarizeMethod, 'apple-id');

  const partial = signingPlan('mac', { CSC_LINK: CERT, APPLE_API_KEY: P8 });
  assert.match(partial.errors.join(' '), /missing APPLE_API_KEY_ID, APPLE_API_ISSUER/);
  const partialId = signingPlan('mac', { CSC_LINK: CERT, APPLE_ID: 'a@b.c' });
  assert.match(partialId.errors.join(' '), /missing APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID/);

  // Apple credentials without a certificate cannot notarize anything.
  const noCert = signingPlan('mac', { ...API });
  assert.equal(noCert.signed, false);
  assert.equal(noCert.notarize, false);
  assert.deepEqual(noCert.errors, []);
});

test('Windows: a .pfx signs and leaves publisherName to the certificate; Azure is the alternative', () => {
  const pfx = signingPlan('win', { WIN_CSC_LINK: CERT, ...AZURE });
  assert.equal(pfx.method, 'authenticode-pfx');
  assert.deepEqual(pfx.overlay, { forceCodeSigning: true, electronFuses: { enableEmbeddedAsarIntegrityValidation: true } });
  assert.equal(JSON.stringify(pfx.overlay).includes('publisherName'), false);

  const azure = signingPlan('win', AZURE);
  assert.equal(azure.method, 'azure-trusted-signing');
  assert.deepEqual(azure.overlay.win.azureSignOptions, {
    publisherName: 'Smarter.Poker',
    endpoint: 'https://eus.codesigning.azure.net',
    codeSigningAccountName: 'acct',
    certificateProfileName: 'prof',
  });
  // The client secret never goes into the overlay file.
  assert.equal(JSON.stringify(azure.overlay).includes('"s"'), false);

  const partial = signingPlan('win', { AZURE_TENANT_ID: 't' });
  assert.equal(partial.signed, false);
  assert.match(partial.errors.join(' '), /missing AZURE_CLIENT_ID/);

  // CSC_LINK is the macOS certificate; it never signs Windows.
  assert.equal(signingPlan('win', { CSC_LINK: CERT }).signed, false);
});

test('Certificates must be base64 of a real file', () => {
  assert.equal(decodeCertificate('X', `${CERT.slice(0, 76)}\n${CERT.slice(76)}`).length, 2048);
  assert.throws(() => decodeCertificate('X', '/path/to/cert.p12'), /X is not base64/);
  assert.throws(() => decodeCertificate('X', 'aGVsbG8='), /not a certificate/);
});

function runMain(platform, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-plan-'));
  const files = { GITHUB_OUTPUT: path.join(dir, 'out'), GITHUB_STEP_SUMMARY: path.join(dir, 'summary') };
  const log = console.log;
  const printed = [];
  console.log = (...args) => printed.push(args.join(' '));
  let code;
  try {
    code = main(platform, { RUNNER_TEMP: dir, ...files, ...env });
  } finally {
    console.log = log;
  }
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  const outputs = Object.fromEntries(read(files.GITHUB_OUTPUT).trim().split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
  return { code, outputs, summary: read(files.GITHUB_STEP_SUMMARY), printed: printed.join('\n'), dir };
}

test('The workflow step writes outputs, files and a Signed: yes/no summary, and never prints a secret', () => {
  const unsigned = runMain('mac', {});
  assert.equal(unsigned.code, 0);
  assert.equal(unsigned.outputs.signed, 'no');
  assert.equal(unsigned.outputs.config, '');
  assert.equal(unsigned.outputs.csc_link, '');
  assert.match(unsigned.summary, /- Signed: no/);
  assert.match(unsigned.summary, /- Notarized: no/);

  const env = { CSC_LINK: CERT, CSC_KEY_PASSWORD: 'p12-password-value', ...API };
  const signed = runMain('mac', env);
  assert.equal(signed.code, 0);
  assert.equal(signed.outputs.signed, 'yes');
  assert.equal(signed.outputs.notarize_method, 'api-key');
  assert.equal(fs.readFileSync(signed.outputs.csc_link).length, 2048);
  assert.match(fs.readFileSync(signed.outputs.apple_api_key, 'utf8'), /BEGIN PRIVATE KEY/);
  const overlay = JSON.parse(fs.readFileSync(signed.outputs.config, 'utf8'));
  assert.equal(overlay.extends, path.resolve(__dirname, '..', 'electron-builder.yml'));
  assert.equal(overlay.mac.notarize, true);
  assert.match(signed.summary, /- Signed: yes/);
  assert.match(signed.summary, /- Notarized: yes \(api-key\)/);
  for (const value of [CERT, 'p12-password-value', 'MIGT', 'issuer-uuid', 'KEYID']) {
    assert.equal(signed.printed.includes(value), false, 'printed a secret');
    assert.equal(signed.summary.includes(value), false, 'summarised a secret');
    assert.equal(JSON.stringify(signed.outputs).includes(value), false, 'output a secret');
  }

  const win = runMain('win', { WIN_CSC_LINK: CERT });
  assert.equal(win.outputs.method, 'authenticode-pfx');
  assert.ok(fs.existsSync(win.outputs.win_csc_link));
  assert.match(win.summary, /### Windows\n\n- Signed: yes/);

  const broken = runMain('mac', { CSC_LINK: CERT, APPLE_API_KEY: P8 });
  assert.equal(broken.code, 1);
  assert.equal(broken.outputs.signed, undefined, 'no outputs on error, so nothing downstream runs signed');
  assert.match(broken.summary, /ERROR: Incomplete App Store Connect API key/);

  const badKey = runMain('mac', { CSC_LINK: CERT, ...API, APPLE_API_KEY: 'not-a-key' });
  assert.equal(badKey.code, 1);
  assert.match(badKey.summary, /APPLE_API_KEY must be the full content/);
});

const LATEST_MAC = `version: 1.2.0
files:
  - url: Club-Commander-1.2.0-arm64.zip
    sha512: ZIPHASH
    size: 100
  - url: Club-Commander-1.2.0-arm64.dmg
    sha512: OLDDMG
    size: 200
path: Club-Commander-1.2.0-arm64.zip
sha512: ZIPHASH
releaseDate: '2026-11-28T00:00:00.000Z'
`;

test('A stapled DMG is re-hashed into latest-mac.yml and nothing else moves', () => {
  const out = refreshYaml(LATEST_MAC, { 'Club-Commander-1.2.0-arm64.dmg': { sha512: 'NEWDMG', size: 222 } });
  assert.equal(out, LATEST_MAC.replace('OLDDMG', 'NEWDMG').replace('size: 200', 'size: 222'));
  const top = refreshYaml(LATEST_MAC, { 'Club-Commander-1.2.0-arm64.zip': { sha512: 'NEWZIP', size: 101 } });
  assert.equal((top.match(/NEWZIP/g) || []).length, 2, 'entry and top-level sha512');
  assert.equal(refreshYaml(LATEST_MAC, {}), LATEST_MAC);
});

test('The refresh rewrites the yml and the .blockmap from the real bytes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-refresh-'));
  const dmg = 'Club-Commander-1.2.0-arm64.dmg';
  fs.writeFileSync(path.join(dir, dmg), Buffer.alloc(70000, 3));
  fs.writeFileSync(path.join(dir, `${dmg}.blockmap`), 'stale');
  fs.writeFileSync(path.join(dir, 'latest-mac.yml'), LATEST_MAC);
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(await refresh(dir, [dmg]), 1);
  } finally {
    console.log = log;
  }
  const expected = require('node:crypto').createHash('sha512').update(Buffer.alloc(70000, 3)).digest('base64');
  const yml = fs.readFileSync(path.join(dir, 'latest-mac.yml'), 'utf8');
  assert.ok(yml.includes(`sha512: ${expected}`));
  assert.ok(yml.includes('size: 70000'));
  assert.notEqual(fs.readFileSync(path.join(dir, `${dmg}.blockmap`), 'utf8'), 'stale');
});
