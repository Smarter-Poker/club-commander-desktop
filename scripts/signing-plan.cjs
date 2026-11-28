'use strict';

// Decides, per platform, whether a release build is code-signed, and prepares
// what electron-builder needs when it is.
//
// The rule is simple: a platform is signed exactly when its certificate secret
// exists. With no secrets (today) every build is unsigned and identical to the
// 1.1.0 pipeline. Adding the secrets in GitHub is the only switch; nothing in
// this repo has to change.
//
//   macOS    CSC_LINK (+ CSC_KEY_PASSWORD)          Developer ID Application .p12, base64
//            notarized when, in order of preference:
//              APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER   (.p8 content, App Store Connect API key)
//              APPLE_ID + APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID
//   Windows  WIN_CSC_LINK (+ WIN_CSC_KEY_PASSWORD)  Authenticode .pfx, base64
//            or Azure Trusted Signing:
//              AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_CLIENT_SECRET +
//              AZURE_SIGNING_ENDPOINT + AZURE_SIGNING_ACCOUNT +
//              AZURE_SIGNING_PROFILE + AZURE_SIGNING_PUBLISHER_NAME
//   Linux    never signed (AppImage and deb are distributed unsigned)
//
// When a platform is signed the build runs with an overlay configuration that
// extends electron-builder.yml (the one configuration) and only adds:
//   - forceCodeSigning: a signing failure fails the build instead of quietly
//     shipping an unsigned installer under a "signed" release;
//   - electronFuses.enableEmbeddedAsarIntegrityValidation: the app refuses an
//     app.asar whose hash does not match the one embedded at build time. It is
//     only meaningful when the binary carrying that hash is itself signed, so
//     it is switched on with signing and not before;
//   - macOS: mac.notarize (when Apple credentials are complete) and dmg.sign.
//
// Windows publisherName is deliberately NOT configured for a .pfx. When the
// certificate is present electron-builder reads its subject CN and writes it
// into resources/app-update.yml, and electron-updater then refuses any update
// not signed by that publisher. When unsigned, no publisherName is written and
// electron-updater skips the check (NsisUpdater returns null when the installed
// app-update.yml has no publisherName). That is what lets unsigned 1.1.0 copies
// update to the first signed release, and every signed release after it verify
// the next one. Azure Trusted Signing cannot derive the name, so it is supplied
// as AZURE_SIGNING_PUBLISHER_NAME and must equal the certificate subject CN.
//
// No secret value is ever printed. Errors name variables, never their content.

const fs = require('node:fs');
const path = require('node:path');

const MAC_NOTARIZE_API = ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'];
const MAC_NOTARIZE_APPLE_ID = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];
const WIN_AZURE = [
  'AZURE_TENANT_ID',
  'AZURE_CLIENT_ID',
  'AZURE_CLIENT_SECRET',
  'AZURE_SIGNING_ENDPOINT',
  'AZURE_SIGNING_ACCOUNT',
  'AZURE_SIGNING_PROFILE',
  'AZURE_SIGNING_PUBLISHER_NAME',
];

function present(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function completeness(env, names) {
  const have = names.filter((name) => present(env[name]));
  if (have.length === 0) return 'none';
  if (have.length === names.length) return 'complete';
  return { missing: names.filter((name) => !present(env[name])) };
}

// Pure: what to do for this platform given these variables. No I/O.
function signingPlan(platform, env) {
  const plan = {
    platform,
    signed: false,
    method: null,
    notarize: false,
    notarizeMethod: null,
    overlay: null,
    notes: [],
    errors: [],
  };

  if (platform === 'mac') {
    const api = completeness(env, MAC_NOTARIZE_API);
    const appleId = completeness(env, MAC_NOTARIZE_APPLE_ID);
    if (!present(env.CSC_LINK)) {
      if (api !== 'none' || appleId !== 'none') {
        plan.notes.push('Apple notarization credentials are set but CSC_LINK is not: an unsigned app cannot be notarized.');
      }
      plan.notes.push('CSC_LINK is not set: the macOS build is unsigned.');
      return plan;
    }
    plan.signed = true;
    plan.method = 'developer-id';
    if (api === 'complete') {
      plan.notarize = true;
      plan.notarizeMethod = 'api-key';
    } else if (typeof api === 'object') {
      plan.errors.push(`Incomplete App Store Connect API key: missing ${api.missing.join(', ')}.`);
    } else if (appleId === 'complete') {
      plan.notarize = true;
      plan.notarizeMethod = 'apple-id';
    }
    if (typeof appleId === 'object' && plan.notarizeMethod !== 'api-key') {
      plan.errors.push(`Incomplete Apple ID notarization credentials: missing ${appleId.missing.join(', ')}.`);
    }
    if (!plan.notarize && plan.errors.length === 0) {
      plan.notes.push('No Apple notarization credentials: the macOS build is signed but not notarized.');
    }
    plan.overlay = {
      forceCodeSigning: true,
      electronFuses: { enableEmbeddedAsarIntegrityValidation: true },
      mac: { notarize: plan.notarize },
      dmg: { sign: true },
    };
    return plan;
  }

  if (platform === 'win') {
    const azure = completeness(env, WIN_AZURE);
    if (present(env.WIN_CSC_LINK)) {
      plan.signed = true;
      plan.method = 'authenticode-pfx';
      if (azure !== 'none') plan.notes.push('WIN_CSC_LINK and Azure Trusted Signing are both set: the .pfx is used.');
      plan.overlay = {
        forceCodeSigning: true,
        electronFuses: { enableEmbeddedAsarIntegrityValidation: true },
      };
      return plan;
    }
    if (azure === 'complete') {
      plan.signed = true;
      plan.method = 'azure-trusted-signing';
      plan.overlay = {
        forceCodeSigning: true,
        electronFuses: { enableEmbeddedAsarIntegrityValidation: true },
        win: {
          azureSignOptions: {
            publisherName: env.AZURE_SIGNING_PUBLISHER_NAME.trim(),
            endpoint: env.AZURE_SIGNING_ENDPOINT.trim(),
            codeSigningAccountName: env.AZURE_SIGNING_ACCOUNT.trim(),
            certificateProfileName: env.AZURE_SIGNING_PROFILE.trim(),
          },
        },
      };
      return plan;
    }
    if (typeof azure === 'object') {
      plan.errors.push(`Incomplete Azure Trusted Signing configuration: missing ${azure.missing.join(', ')}.`);
      return plan;
    }
    plan.notes.push('WIN_CSC_LINK is not set: the Windows build is unsigned.');
    return plan;
  }

  plan.notes.push('Linux AppImage and deb packages are not code-signed.');
  return plan;
}

// A certificate secret is the base64 of the .p12/.pfx file. Line breaks are
// allowed (`base64` on Linux wraps at 76 columns).
function decodeCertificate(name, value) {
  const compact = value.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error(`${name} is not base64. Store the certificate file as base64 (base64 -i cert.p12 | pbcopy).`);
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.length < 100) throw new Error(`${name} decodes to ${bytes.length} bytes; that is not a certificate file.`);
  return bytes;
}

function summaryLines(plan) {
  const label = { mac: 'macOS', win: 'Windows', linux: 'Linux' }[plan.platform] || plan.platform;
  const lines = [`### ${label}`, '', `- Signed: ${plan.signed ? 'yes' : 'no'}`];
  if (plan.signed) lines.push(`- Method: ${plan.method}`);
  if (plan.platform === 'mac') {
    lines.push(`- Notarized: ${plan.notarize ? `yes (${plan.notarizeMethod})` : 'no'}`);
  }
  for (const note of plan.notes) lines.push(`- ${note}`);
  for (const error of plan.errors) lines.push(`- ERROR: ${error}`);
  return lines;
}

function writeOutputs(file, outputs) {
  if (!file) return;
  fs.appendFileSync(file, Object.entries(outputs).map(([k, v]) => `${k}=${v}\n`).join(''));
}

// Side effects for the workflow: certificate files, overlay config, outputs.
function main(platform, env = process.env) {
  const plan = signingPlan(platform, env);
  const outputs = {
    signed: plan.signed ? 'yes' : 'no',
    method: plan.method || 'none',
    notarize: plan.notarize ? 'yes' : 'no',
    notarize_method: plan.notarizeMethod || 'none',
    config: '',
    csc_link: '',
    win_csc_link: '',
    apple_api_key: '',
  };

  if (plan.errors.length === 0 && plan.signed) {
    const dir = path.join(env.RUNNER_TEMP || require('node:os').tmpdir(), 'cc-signing');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      if (plan.method === 'developer-id') {
        outputs.csc_link = path.join(dir, 'developer-id-application.p12');
        fs.writeFileSync(outputs.csc_link, decodeCertificate('CSC_LINK', env.CSC_LINK), { mode: 0o600 });
      }
      if (plan.method === 'authenticode-pfx') {
        outputs.win_csc_link = path.join(dir, 'authenticode.pfx');
        fs.writeFileSync(outputs.win_csc_link, decodeCertificate('WIN_CSC_LINK', env.WIN_CSC_LINK), { mode: 0o600 });
      }
      if (plan.notarizeMethod === 'api-key') {
        // electron-builder and notarytool take the API key as a file path.
        const p8 = env.APPLE_API_KEY.trim();
        if (!/-----BEGIN PRIVATE KEY-----/.test(p8)) {
          throw new Error('APPLE_API_KEY must be the full content of the AuthKey_XXXX.p8 file.');
        }
        outputs.apple_api_key = path.join(dir, 'AuthKey.p8');
        fs.writeFileSync(outputs.apple_api_key, `${p8}\n`, { mode: 0o600 });
      }
      const root = path.resolve(__dirname, '..');
      outputs.config = path.join(dir, 'electron-builder.signing.json');
      const overlay = { extends: path.join(root, 'electron-builder.yml'), ...plan.overlay };
      fs.writeFileSync(outputs.config, `${JSON.stringify(overlay, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      plan.errors.push(err.message);
    }
  }

  const lines = summaryLines(plan);
  console.log(lines.join('\n'));
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n\n`);
  if (plan.errors.length > 0) return 1;
  writeOutputs(env.GITHUB_OUTPUT, outputs);
  return 0;
}

module.exports = { signingPlan, decodeCertificate, summaryLines, main, MAC_NOTARIZE_API, MAC_NOTARIZE_APPLE_ID, WIN_AZURE };

if (require.main === module) {
  const platform = process.argv[2];
  if (!['mac', 'win', 'linux'].includes(platform)) {
    console.error('usage: node scripts/signing-plan.cjs <mac|win|linux>');
    process.exit(2);
  }
  process.exit(main(platform));
}
