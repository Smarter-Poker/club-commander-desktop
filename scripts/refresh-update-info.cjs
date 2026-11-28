'use strict';

// Re-hashes installers that were changed after electron-builder wrote the
// update metadata, so latest*.yml and the .blockmap files describe the bytes
// that are actually published.
//
// Only the macOS DMG is changed after the build: electron-builder notarizes and
// staples the .app (and so the .zip the updater downloads), but not the DMG, so
// the release workflow notarizes and staples each DMG itself. Stapling appends
// the notarization ticket, which changes the DMG's sha512 and size. Without this
// refresh latest-mac.yml would carry the pre-staple hash.
//
//   node scripts/refresh-update-info.cjs dist Club-Commander-1.2.0-arm64.dmg ...

const fs = require('node:fs');
const path = require('node:path');

// Pure: rewrite sha512/size of the named entries (and the top-level sha512 when
// `path:` names one of them). Every other line is kept byte for byte.
function refreshYaml(text, facts) {
  const lines = text.split('\n');
  let current = null;
  let topPath = null;
  for (const line of lines) {
    const m = line.match(/^path:\s*(.+?)\s*$/);
    if (m) topPath = m[1].replace(/^'|'$/g, '');
  }
  const out = lines.map((line) => {
    const url = line.match(/^\s*-\s*url:\s*(.+?)\s*$/);
    if (url) {
      current = url[1].replace(/^'|'$/g, '');
      return line;
    }
    if (/^\S/.test(line)) current = null;
    const fact = current && facts[current];
    if (fact) {
      if (/^\s+sha512:/.test(line)) return line.replace(/sha512:.*$/, `sha512: ${fact.sha512}`);
      if (/^\s+size:/.test(line)) return line.replace(/size:.*$/, `size: ${fact.size}`);
    }
    if (/^sha512:/.test(line) && topPath && facts[topPath]) return `sha512: ${facts[topPath].sha512}`;
    return line;
  });
  return out.join('\n');
}

async function main(dist, names) {
  // electron-builder's own block-map writer (pure JS), so the refreshed
  // .blockmap is exactly what electron-builder would have produced.
  const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap.js');
  const facts = {};
  for (const name of names) {
    const file = path.join(dist, name);
    const blockmap = `${file}.blockmap`;
    if (fs.existsSync(blockmap)) {
      facts[name] = await buildBlockMap(file, 'gzip', blockmap);
    } else {
      const crypto = require('node:crypto');
      const bytes = fs.readFileSync(file);
      facts[name] = { sha512: crypto.createHash('sha512').update(bytes).digest('base64'), size: bytes.length };
    }
  }
  let touched = 0;
  for (const yml of fs.readdirSync(dist).filter((f) => /^latest.*\.yml$/.test(f))) {
    const file = path.join(dist, yml);
    const before = fs.readFileSync(file, 'utf8');
    const after = refreshYaml(before, facts);
    if (after !== before) {
      fs.writeFileSync(file, after);
      touched += 1;
      console.log(`Refreshed ${yml}`);
    }
  }
  for (const name of names) console.log(`${name}: size ${facts[name].size}`);
  return touched;
}

module.exports = { refreshYaml, main };

if (require.main === module) {
  const [dist, ...names] = process.argv.slice(2);
  if (!dist || names.length === 0) {
    console.error('usage: node scripts/refresh-update-info.cjs <dist> <file> [file...]');
    process.exit(2);
  }
  main(dist, names).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
