'use strict';

/**
 * Club Commander Desktop: Native Brother QL-820NWB Raster Engine (`ESC i`
 * 720-dot / 62mm continuous roll) and IPP Roll-Width Check.
 *
 * Pure Node.js (`node:http` + `./lanPrinter`) with zero external dependencies
 * so it runs and is unit-tested cleanly on macOS, Windows, and Linux without
 * CUPS, OS printer drivers, or an Electron display.
 *
 * Security boundaries (fail-closed):
 *  - Only RFC1918 private LAN IPv4 addresses are allowed (via lanPrinter.validateHost).
 *  - Raw TCP raster printing reuses lanPrinter.sendRawToLanPrinter (ports 9100..9109, 2 MiB max).
 *  - IPP roll-width probes connect strictly to port 631 (`/ipp/print`), no redirects,
 *    2.5s timeout, and a 64 KiB response ceiling.
 */

const http = require('node:http');
const lanPrinter = require('./lanPrinter');

const BROTHER_QL_HEAD_DOTS = 720;
const BROTHER_QL_BYTES_PER_LINE = 90; // 720 dots / 8 bits per byte
const BROTHER_QL_PRINTABLE_62MM_DOTS = 696;
const BROTHER_QL_SIDE_MARGIN_DOTS = 12;
const BROTHER_QL_DPI = 300;
const BROTHER_QL_62X48_HEIGHT_DOTS = 567; // Math.round(48 / 25.4 * 300)
const BROTHER_QL_MIN_HEIGHT_DOTS = 1;
const BROTHER_QL_MAX_HEIGHT_DOTS = 4000;
const BROTHER_QL_INVALIDATE_BYTES = 400; // QL-800/810W/820NWB Raster Command Reference
const BROTHER_QL_CONTINUOUS_MEDIA_TYPE = 0x0a;
const BROTHER_QL_DIE_CUT_MEDIA_TYPE = 0x0b;
const BROTHER_QL_62MM_WIDTH_MM = 62; // 0x3E
const BROTHER_QL_CONTINUOUS_MIN_MARGIN_DOTS = 35; // 3mm at 300 DPI (0x23 0x00)
const BROTHER_QL_MAX_MARGIN_DOTS = 600;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const BROTHER_IPP_PORT = 631;
const BROTHER_IPP_PATH = '/ipp/print';
const DEFAULT_IPP_TIMEOUT_MS = 2500;
const MAX_IPP_RESPONSE_BYTES = 64 * 1024;

// Precomputed 8-bit reversal table for mirroring 720-dot Brother QL rows.
const REVERSE_BYTE = new Uint8Array(256);
for (let i = 0; i < 256; i += 1) {
  let v = i;
  let r = 0;
  for (let b = 0; b < 8; b += 1) {
    r = (r << 1) | (v & 1);
    v >>= 1;
  }
  REVERSE_BYTE[i] = r;
}

function mirrorRow720(src, srcOffset, dst, dstOffset) {
  for (let i = 0; i < BROTHER_QL_BYTES_PER_LINE; i += 1) {
    dst[dstOffset + i] = REVERSE_BYTE[src[srcOffset + (BROTHER_QL_BYTES_PER_LINE - 1 - i)]];
  }
}

/**
 * Normalize a 1-bit monochrome bitmap (MSB-first packed rows) into exact
 * 90-byte (720-dot) Brother QL raster rows. Widths narrower than 720 dots are
 * centered horizontally inside the 720-dot print head.
 */
function normalizeMonochromeBitmap(params) {
  const raw = params && params.bitmapBytes;
  let inputBuf = null;
  if (typeof (params && params.bitmapBase64) === 'string' && params.bitmapBase64.trim()) {
    const compactB64 = params.bitmapBase64.replace(/\s+/g, '');
    if (compactB64.length === 0 || !STRICT_BASE64_RE.test(compactB64)) {
      return { ok: false, error: 'Invalid Base64 Bitmap Data.' };
    }
    inputBuf = Buffer.from(compactB64, 'base64');
  } else if (raw !== undefined && raw !== null) {
    inputBuf = lanPrinter.normalizePayloadBytes(raw);
  }

  if (!inputBuf || inputBuf.length === 0) {
    return { ok: false, error: 'Brother QL Bitmap Payload Is Empty Or Invalid.' };
  }

  const widthDots = params && params.widthDots !== undefined && params.widthDots !== null
    ? Number(params.widthDots)
    : BROTHER_QL_HEAD_DOTS;
  if (!Number.isInteger(widthDots) || widthDots < 1 || widthDots > BROTHER_QL_HEAD_DOTS) {
    return { ok: false, error: `Bitmap Width Must Be Between 1 And ${BROTHER_QL_HEAD_DOTS} Dots.` };
  }

  const inputRowBytes = Math.ceil(widthDots / 8);
  let heightDots;
  if (params && params.heightDots !== undefined && params.heightDots !== null) {
    heightDots = Number(params.heightDots);
  } else {
    if (inputBuf.length % inputRowBytes !== 0) {
      return { ok: false, error: 'Bitmap Byte Length Does Not Align With Row Width.' };
    }
    heightDots = inputBuf.length / inputRowBytes;
  }

  if (!Number.isInteger(heightDots) || heightDots < BROTHER_QL_MIN_HEIGHT_DOTS || heightDots > BROTHER_QL_MAX_HEIGHT_DOTS) {
    return {
      ok: false,
      error: `Bitmap Height Must Be Between ${BROTHER_QL_MIN_HEIGHT_DOTS} And ${BROTHER_QL_MAX_HEIGHT_DOTS} Raster Lines.`,
    };
  }

  const expectedBytes = inputRowBytes * heightDots;
  if (inputBuf.length < expectedBytes) {
    return { ok: false, error: 'Bitmap Byte Length Is Smaller Than Width x Height.' };
  }

  const mirrorX = Boolean(params && params.mirrorX);
  const out = Buffer.alloc(heightDots * BROTHER_QL_BYTES_PER_LINE, 0);

  if (widthDots === BROTHER_QL_HEAD_DOTS) {
    for (let y = 0; y < heightDots; y += 1) {
      const srcOff = y * BROTHER_QL_BYTES_PER_LINE;
      const dstOff = y * BROTHER_QL_BYTES_PER_LINE;
      if (mirrorX) {
        mirrorRow720(inputBuf, srcOff, out, dstOff);
      } else {
        inputBuf.copy(out, dstOff, srcOff, srcOff + BROTHER_QL_BYTES_PER_LINE);
      }
    }
  } else {
    const leftPad = Math.floor((BROTHER_QL_HEAD_DOTS - widthDots) / 2);
    const rowTemp = Buffer.alloc(BROTHER_QL_BYTES_PER_LINE, 0);
    for (let y = 0; y < heightDots; y += 1) {
      rowTemp.fill(0);
      const srcOff = y * inputRowBytes;
      for (let x = 0; x < widthDots; x += 1) {
        const bit = (inputBuf[srcOff + (x >> 3)] >> (7 - (x & 7))) & 1;
        if (bit) {
          const dstX = leftPad + x;
          rowTemp[dstX >> 3] |= 1 << (7 - (dstX & 7));
        }
      }
      const dstOff = y * BROTHER_QL_BYTES_PER_LINE;
      if (mirrorX) {
        mirrorRow720(rowTemp, 0, out, dstOff);
      } else {
        rowTemp.copy(out, dstOff, 0, BROTHER_QL_BYTES_PER_LINE);
      }
    }
  }

  return {
    ok: true,
    rowsBuffer: out,
    widthDots: BROTHER_QL_HEAD_DOTS,
    heightDots,
  };
}

/**
 * Encode a 720-dot monochrome bitmap into a spec-compliant Brother QL-820NWB
 * `ESC i` raster byte stream for 62mm continuous rolls (DK-2205) or die-cut labels.
 *
 * Byte sequence:
 *  - 400-byte invalidate (`0x00` x 400)
 *  - `ESC @` (`1B 40`) initialize
 *  - `ESC i a 01` (`1B 69 61 01`) switch to raster mode
 *  - Per copy (`1..5`):
 *      - `ESC i z` (`1B 69 7A C6 <mediaType> <mediaWidthMm> 00 <rasterLines:u32le> <pageFlag> 00`)
 *      - `ESC i M 40` (`1B 69 4D 40`) auto-cut on
 *      - `ESC i A 01` (`1B 69 41 01`) cut every 1 page
 *      - `ESC i K 08` (`1B 69 4B 08`) cut at end
 *      - `ESC i d <marginLo> <marginHi>` (`1B 69 64 23 00` for 3mm continuous minimum; `00 00` for die-cut)
 *      - `M 00` (`4D 00`) explicit uncompressed raster mode
 *      - `heightDots` lines of `g 00 5a <90 bytes>` (`67 00 5A ...`)
 *      - `0x0C` (intermediate page) or `0x1A` (final page print-and-cut)
 */
function encodeBrotherQlRaster(options) {
  const normalized = normalizeMonochromeBitmap(options);
  if (!normalized.ok) return normalized;

  const copies = lanPrinter.normalizeSilentCopies(options && options.copies);
  if (copies === null) {
    return { ok: false, error: 'Invalid Brother QL Copy Count.' };
  }

  const mediaType = options && options.mediaType !== undefined && options.mediaType !== null
    ? Number(options.mediaType)
    : BROTHER_QL_CONTINUOUS_MEDIA_TYPE;

  const isContinuousMedia = mediaType === BROTHER_QL_CONTINUOUS_MEDIA_TYPE;
  const rawMargin = options && options.marginDots !== undefined && options.marginDots !== null
    ? Number(options.marginDots)
    : (isContinuousMedia ? BROTHER_QL_CONTINUOUS_MIN_MARGIN_DOTS : 0);
  if (!Number.isInteger(rawMargin) || rawMargin < 0 || rawMargin > BROTHER_QL_MAX_MARGIN_DOTS) {
    return { ok: false, error: `Margin Dots Must Be Between 0 And ${BROTHER_QL_MAX_MARGIN_DOTS}.` };
  }
  const effectiveMargin = isContinuousMedia
    ? Math.max(BROTHER_QL_CONTINUOUS_MIN_MARGIN_DOTS, rawMargin)
    : rawMargin;

  const mediaWidthMm = options && options.mediaWidthMm !== undefined && options.mediaWidthMm !== null
    ? Number(options.mediaWidthMm)
    : BROTHER_QL_62MM_WIDTH_MM;
  if (!Number.isInteger(mediaWidthMm) || mediaWidthMm < 12 || mediaWidthMm > 62) {
    return { ok: false, error: 'Invalid Brother QL Media Width.' };
  }

  const { rowsBuffer, heightDots } = normalized;
  const linePacketSize = 3 + BROTHER_QL_BYTES_PER_LINE; // g 00 5a + 90 bytes = 93
  const pageHeaderSize = 13 + 4 + 4 + 4 + 5 + 2; // ESC i z + M + A + K + d + M00 = 32
  const pageSize = pageHeaderSize + heightDots * linePacketSize + 1;
  const totalBytes = BROTHER_QL_INVALIDATE_BYTES + 2 + 4 + copies * pageSize;

  if (totalBytes > lanPrinter.MAX_RAW_PAYLOAD_BYTES) {
    return { ok: false, error: 'Brother QL Raster Payload Exceeds 2 MiB Limit.' };
  }

  const out = Buffer.alloc(totalBytes, 0);
  let pos = BROTHER_QL_INVALIDATE_BYTES; // 400 zero bytes already filled

  // ESC @ (initialize)
  out[pos++] = 0x1b;
  out[pos++] = 0x40;

  // ESC i a 01 (dynamic command mode -> raster)
  out[pos++] = 0x1b;
  out[pos++] = 0x69;
  out[pos++] = 0x61;
  out[pos++] = 0x01;

  for (let page = 0; page < copies; page += 1) {
    // ESC i z (print information command, 13 bytes)
    out[pos++] = 0x1b;
    out[pos++] = 0x69;
    out[pos++] = 0x7a;
    out[pos++] = 0xc6; // PI_RECOVER (0x80) | PI_QUALITY (0x40) | PI_WIDTH (0x04) | PI_KIND (0x02)
    out[pos++] = mediaType & 0xff; // 0x0A = continuous length tape, 0x0B = die-cut labels
    out[pos++] = mediaWidthMm & 0xff; // 0x3E = 62mm
    out[pos++] = 0x00; // length = 0 for continuous roll
    out.writeUInt32LE(heightDots, pos);
    pos += 4;
    out[pos++] = page === 0 ? 0x00 : 0x01; // starting page flag
    out[pos++] = 0x00;

    // ESC i M 40 (auto-cut enabled)
    out[pos++] = 0x1b;
    out[pos++] = 0x69;
    out[pos++] = 0x4d;
    out[pos++] = 0x40;

    // ESC i A 01 (cut every 1 page)
    out[pos++] = 0x1b;
    out[pos++] = 0x69;
    out[pos++] = 0x41;
    out[pos++] = 0x01;

    // ESC i K 08 (expanded mode: cut at end)
    out[pos++] = 0x1b;
    out[pos++] = 0x69;
    out[pos++] = 0x4b;
    out[pos++] = 0x08;

    // ESC i d <marginLo> <marginHi> (min 35 dots / 3mm for continuous tape; 0 default for die-cut)
    out[pos++] = 0x1b;
    out[pos++] = 0x69;
    out[pos++] = 0x64;
    out[pos++] = effectiveMargin & 0xff;
    out[pos++] = (effectiveMargin >> 8) & 0xff;

    // M 00 (explicit uncompressed raster transfer mode)
    out[pos++] = 0x4d;
    out[pos++] = 0x00;

    // Raster lines: g 00 5a <90 bytes>
    for (let y = 0; y < heightDots; y += 1) {
      out[pos++] = 0x67; // 'g'
      out[pos++] = 0x00;
      out[pos++] = BROTHER_QL_BYTES_PER_LINE; // 0x5A = 90
      const srcOff = y * BROTHER_QL_BYTES_PER_LINE;
      rowsBuffer.copy(out, pos, srcOff, srcOff + BROTHER_QL_BYTES_PER_LINE);
      pos += BROTHER_QL_BYTES_PER_LINE;
    }

    // Print terminator: 0x0C between copies, 0x1A print-and-cut on final page
    out[pos++] = page < copies - 1 ? 0x0c : 0x1a;
  }

  return {
    ok: true,
    bytes: out,
    rasterLines: heightDots,
    widthDots: BROTHER_QL_HEAD_DOTS,
    copies,
  };
}

// --- Pure-JS 5x7 Bitmap Font (ASCII 0x20..0x7E) -----------------------------

const FONT_5X7 = Object.freeze({
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  '!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  '"': [0x0a, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x00],
  '#': [0x0a, 0x1f, 0x0a, 0x0a, 0x1f, 0x0a, 0x00],
  '$': [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04],
  '%': [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03],
  '&': [0x0c, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0d],
  "'": [0x04, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00],
  '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  '*': [0x00, 0x0a, 0x04, 0x1f, 0x04, 0x0a, 0x00],
  '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  ',': [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x06],
  '/': [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  '3': [0x1f, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  ':': [0x00, 0x06, 0x06, 0x00, 0x06, 0x06, 0x00],
  ';': [0x00, 0x06, 0x06, 0x00, 0x06, 0x04, 0x08],
  '<': [0x02, 0x04, 0x08, 0x10, 0x08, 0x04, 0x02],
  '=': [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
  '>': [0x08, 0x04, 0x02, 0x01, 0x02, 0x04, 0x08],
  '?': [0x0e, 0x11, 0x01, 0x06, 0x04, 0x00, 0x04],
  '@': [0x0e, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0e],
  'A': [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  'B': [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  'C': [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  'D': [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  'E': [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  'F': [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  'G': [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  'H': [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  'I': [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  'J': [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c],
  'K': [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  'L': [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  'M': [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  'N': [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  'O': [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  'P': [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  'Q': [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  'R': [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  'S': [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  'T': [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  'U': [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  'V': [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  'W': [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  'X': [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  'Y': [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  'Z': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  '[': [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
  '\\': [0x10, 0x08, 0x08, 0x04, 0x02, 0x02, 0x01],
  ']': [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
  '^': [0x04, 0x0a, 0x11, 0x00, 0x00, 0x00, 0x00],
  '_': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  '`': [0x08, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00],
  'a': [0x00, 0x00, 0x0e, 0x01, 0x0f, 0x11, 0x0f],
  'b': [0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x1e],
  'c': [0x00, 0x00, 0x0e, 0x10, 0x10, 0x11, 0x0e],
  'd': [0x01, 0x01, 0x0f, 0x11, 0x11, 0x11, 0x0f],
  'e': [0x00, 0x00, 0x0e, 0x11, 0x1f, 0x10, 0x0e],
  'f': [0x06, 0x08, 0x1e, 0x08, 0x08, 0x08, 0x08],
  'g': [0x00, 0x00, 0x0f, 0x11, 0x0f, 0x01, 0x0e],
  'h': [0x10, 0x10, 0x1e, 0x11, 0x11, 0x11, 0x11],
  'i': [0x04, 0x00, 0x0c, 0x04, 0x04, 0x04, 0x0e],
  'j': [0x02, 0x00, 0x06, 0x02, 0x02, 0x12, 0x0c],
  'k': [0x10, 0x10, 0x12, 0x14, 0x18, 0x14, 0x12],
  'l': [0x0c, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  'm': [0x00, 0x00, 0x1a, 0x15, 0x15, 0x11, 0x11],
  'n': [0x00, 0x00, 0x1e, 0x11, 0x11, 0x11, 0x11],
  'o': [0x00, 0x00, 0x0e, 0x11, 0x11, 0x11, 0x0e],
  'p': [0x00, 0x00, 0x1e, 0x11, 0x1e, 0x10, 0x10],
  'q': [0x00, 0x00, 0x0f, 0x11, 0x0f, 0x01, 0x01],
  'r': [0x00, 0x00, 0x16, 0x19, 0x10, 0x10, 0x10],
  's': [0x00, 0x00, 0x0f, 0x10, 0x0e, 0x01, 0x1e],
  't': [0x08, 0x08, 0x1e, 0x08, 0x08, 0x09, 0x06],
  'u': [0x00, 0x00, 0x11, 0x11, 0x11, 0x13, 0x0d],
  'v': [0x00, 0x00, 0x11, 0x11, 0x11, 0x0a, 0x04],
  'w': [0x00, 0x00, 0x11, 0x11, 0x15, 0x15, 0x0a],
  'x': [0x00, 0x00, 0x11, 0x0a, 0x04, 0x0a, 0x11],
  'y': [0x00, 0x00, 0x11, 0x11, 0x0f, 0x01, 0x0e],
  'z': [0x00, 0x00, 0x1f, 0x02, 0x04, 0x08, 0x1f],
  '{': [0x02, 0x04, 0x04, 0x08, 0x04, 0x04, 0x02],
  '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  '}': [0x08, 0x04, 0x04, 0x02, 0x04, 0x04, 0x08],
  '~': [0x00, 0x08, 0x15, 0x02, 0x00, 0x00, 0x00],
});

// --- Pure-JS ISO/IEC 18004 QR Code Generator (Versions 1..6, Level L) -------

const QR_VERSIONS_L = [
  { version: 1, size: 21, dataCw: 19, blocks: 1, ecCwPerBlock: 7, maxBytes: 17, align: null },
  { version: 2, size: 25, dataCw: 34, blocks: 1, ecCwPerBlock: 10, maxBytes: 32, align: 18 },
  { version: 3, size: 29, dataCw: 55, blocks: 1, ecCwPerBlock: 15, maxBytes: 53, align: 22 },
  { version: 4, size: 33, dataCw: 80, blocks: 1, ecCwPerBlock: 20, maxBytes: 78, align: 26 },
  { version: 5, size: 37, dataCw: 108, blocks: 1, ecCwPerBlock: 26, maxBytes: 106, align: 30 },
  { version: 6, size: 41, dataCw: 136, blocks: 2, ecCwPerBlock: 18, maxBytes: 134, align: 34 },
];
const BROTHER_QL_MAX_QR_BYTES = QR_VERSIONS_L[QR_VERSIONS_L.length - 1].maxBytes;

// GF(256) with primitive polynomial 0x11D for QR Reed-Solomon.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function computeReedSolomon(dataBytes, ecCount) {
  let gen = [1];
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Array(gen.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < gen.length; j += 1) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], factor);
    }
    gen = next;
  }
  const rem = new Array(ecCount).fill(0);
  for (let i = 0; i < dataBytes.length; i += 1) {
    const lead = dataBytes[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j += 1) {
      rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], lead);
    }
    rem[ecCount - 1] = gfMul(gen[ecCount], lead);
  }
  return rem;
}

/**
 * Generate a scannable ISO/IEC 18004 QR Code matrix (Versions 1..6, Level L,
 * Byte mode, Mask 0) as `{ version, size, modules }` where `modules[r * size + c]` is 0 or 1.
 * Throws RangeError if payload exceeds Version 6-L capacity (134 UTF-8 bytes) — never truncates.
 */
function generateQrMatrix(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const payload = Buffer.from(text.trim(), 'utf8');
  if (payload.length > BROTHER_QL_MAX_QR_BYTES) {
    throw new RangeError('QR Payload Exceeds Maximum Supported Length.');
  }
  const spec = QR_VERSIONS_L.find((v) => payload.length <= v.maxBytes);
  if (!spec) {
    throw new RangeError('QR Payload Exceeds Maximum Supported Length.');
  }

  // Build bit stream: Byte mode (0100), 8-bit length, payload bytes, terminator, pad bytes.
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(payload.length, 8);
  for (let i = 0; i < payload.length; i += 1) pushBits(payload[i], 8);
  const totalDataBits = spec.dataCw * 8;
  for (let i = 0; i < 4 && bits.length < totalDataBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i + j];
    dataCw.push(b);
  }
  const padCycle = [0xec, 0x11];
  let padIdx = 0;
  while (dataCw.length < spec.dataCw) {
    dataCw.push(padCycle[padIdx & 1]);
    padIdx += 1;
  }

  // Split into ISO/IEC 18004 EC blocks (1 block for V1..V5-L, 2 interleaved blocks for V6-L).
  const blockDataLen = spec.dataCw / spec.blocks;
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.blocks; b += 1) {
    const slice = dataCw.slice(b * blockDataLen, (b + 1) * blockDataLen);
    dataBlocks.push(slice);
    ecBlocks.push(computeReedSolomon(slice, spec.ecCwPerBlock));
  }
  const allCodewords = [];
  for (let i = 0; i < blockDataLen; i += 1) {
    for (let b = 0; b < spec.blocks; b += 1) {
      allCodewords.push(dataBlocks[b][i]);
    }
  }
  for (let i = 0; i < spec.ecCwPerBlock; i += 1) {
    for (let b = 0; b < spec.blocks; b += 1) {
      allCodewords.push(ecBlocks[b][i]);
    }
  }

  const size = spec.size;
  const modules = new Uint8Array(size * size);
  const reserved = new Uint8Array(size * size);
  const setFixed = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r * size + c] = dark ? 1 : 0;
    reserved[r * size + c] = 1;
  };

  // Finder patterns + 1-module white separators.
  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFixed(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns.
  for (let i = 8; i < size - 8; i += 1) {
    setFixed(6, i, (i & 1) === 0);
    setFixed(i, 6, (i & 1) === 0);
  }

  // Alignment pattern for V2..V6.
  if (spec.align !== null) {
    const center = spec.align;
    for (let dr = -2; dr <= 2; dr += 1) {
      for (let dc = -2; dc <= 2; dc += 1) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFixed(center + dr, center + dc, dist === 2 || dist === 0);
      }
    }
  }

  // Dark module and format-information reservation.
  setFixed(size - 8, 8, true);
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      reserved[8 * size + i] = 1;
      reserved[i * size + 8] = 1;
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    reserved[8 * size + i] = 1;
    reserved[i * size + 8] = 1;
  }

  // Place data + EC bits in standard upward/downward 2-column zigzag with Mask 0 ((r + c) % 2 === 0).
  let bitIdx = 0;
  const totalBits = allCodewords.length * 8;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = col - dx;
        if (reserved[r * size + c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (allCodewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        if (((r + c) & 1) === 0) bit ^= 1;
        modules[r * size + c] = bit;
      }
    }
    upward = !upward;
  }

  // Format info for EC Level L (01) + Mask 0 (000) = 0x77C4 (MSB first).
  const formatBits = 0x77c4;
  const fmtBit = (idx) => (formatBits >> (14 - idx)) & 1;
  const topLeftRow = [8, 8, 8, 8, 8, 8, 8, 8, 7, 5, 4, 3, 2, 1, 0];
  const topLeftCol = [0, 1, 2, 3, 4, 5, 7, 8, 8, 8, 8, 8, 8, 8, 8];
  for (let i = 0; i < 15; i += 1) {
    const bit = fmtBit(i);
    modules[topLeftRow[i] * size + topLeftCol[i]] = bit;
    if (i < 7) {
      modules[(size - 1 - i) * size + 8] = bit;
    } else {
      modules[8 * size + (size - 15 + i)] = bit;
    }
  }

  return { version: spec.version, size, modules };
}

// --- Pure-JS 1-Bit Member Sticker Canvas (62x48mm @ 300 DPI = 720x567) ------

function sanitizeStickerText(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function createBitmapCanvas(width, height, fillDark) {
  const rowBytes = Math.ceil(width / 8);
  const buf = Buffer.alloc(rowBytes * height, fillDark ? 0xff : 0x00);

  function setPixel(x, y, dark) {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const idx = y * rowBytes + (x >> 3);
    const mask = 1 << (7 - (x & 7));
    if (dark) buf[idx] |= mask;
    else buf[idx] &= ~mask;
  }

  function fillRect(x, y, w, h, dark) {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(width, Math.floor(x + w));
    const y1 = Math.min(height, Math.floor(y + h));
    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) {
        setPixel(px, py, dark);
      }
    }
  }

  function strokeRect(x, y, w, h, thickness, dark) {
    fillRect(x, y, w, thickness, dark);
    fillRect(x, y + h - thickness, w, thickness, dark);
    fillRect(x, y, thickness, h, dark);
    fillRect(x + w - thickness, y, thickness, h, dark);
  }

  function drawText(text, x, y, scale, dark, bold) {
    let cursorX = Math.floor(x);
    const advance = 6 * scale;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      const glyph = FONT_5X7[ch] || FONT_5X7[ch.toUpperCase()] || FONT_5X7[' '];
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col += 1) {
          if ((bits >> (4 - col)) & 1) {
            fillRect(cursorX + col * scale, y + row * scale, scale + (bold ? 1 : 0), scale, dark);
          }
        }
      }
      cursorX += advance;
    }
  }

  function measureText(text, scale) {
    if (!text) return 0;
    return text.length * 6 * scale - scale;
  }

  return { buf, setPixel, fillRect, strokeRect, drawText, measureText };
}

function wrapLines(text, maxCharsPerLine, maxLines) {
  if (!text) return [];
  const words = text.split(' ');
  const lines = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word.slice(0, maxCharsPerLine);
    } else if (current.length + 1 + word.length <= maxCharsPerLine) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      if (lines.length >= maxLines) return lines;
      current = word.slice(0, maxCharsPerLine);
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
}

/**
 * Render a Club Commander 62x48mm member sticker into a 720-dot monochrome bitmap.
 * Supports light (white background, black ink) and dark (inverted card with white
 * QR quiet zone) themes, plus optional thermal density ('normal' | 'crisp' | 'bold').
 */
function renderMemberStickerBitmap(sticker) {
  if (!sticker || typeof sticker !== 'object') {
    return { ok: false, error: 'Member Sticker Payload Is Required.' };
  }
  const memberName = sanitizeStickerText(sticker.memberName, 48);
  const clubName = sanitizeStickerText(sticker.clubName, 40);
  const tier = sanitizeStickerText(sticker.tier, 24);
  const memberNumber = sanitizeStickerText(sticker.memberNumber, 32);
  const qrCode = typeof sticker.qrCode === 'string'
    ? sticker.qrCode.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  const theme = sticker.theme === 'dark' ? 'dark' : 'light';
  const rawDensity = typeof sticker.density === 'string' ? sticker.density.trim().toLowerCase() : '';
  if (rawDensity && rawDensity !== 'normal' && rawDensity !== 'crisp' && rawDensity !== 'bold') {
    return { ok: false, error: 'Sticker Density Must Be normal, crisp, Or bold.' };
  }
  const density = rawDensity || 'normal';
  const heightDots = sticker.heightDots !== undefined && sticker.heightDots !== null
    ? Number(sticker.heightDots)
    : BROTHER_QL_62X48_HEIGHT_DOTS;

  if (!memberName && !clubName && !memberNumber) {
    return { ok: false, error: 'Sticker Requires At Least Member Name, Club Name, Or Member Number.' };
  }
  if (!Number.isInteger(heightDots) || heightDots < 180 || heightDots > BROTHER_QL_MAX_HEIGHT_DOTS) {
    return { ok: false, error: 'Sticker Height Must Be Between 180 And 4000 Dots.' };
  }

  let qr = null;
  if (qrCode) {
    if (Buffer.byteLength(qrCode, 'utf8') > BROTHER_QL_MAX_QR_BYTES) {
      return { ok: false, error: 'QR Payload Exceeds Maximum Supported Length.' };
    }
    try {
      qr = generateQrMatrix(qrCode);
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'QR Payload Exceeds Maximum Supported Length.' };
    }
  }

  const isDark = theme === 'dark';
  const fg = !isDark; // Ink color for primary text
  const bg = isDark;  // Canvas background
  const borderThickness = density === 'crisp' ? 3 : density === 'bold' ? 5 : 4;
  const primaryBold = density !== 'crisp';
  const secondaryBold = density === 'bold';

  const canvas = createBitmapCanvas(BROTHER_QL_HEAD_DOTS, heightDots, false);
  // Keep 20-dot horizontal safe margin (inside 696-dot printable region of 62mm tape).
  const marginX = 20;
  const marginY = 14;
  const cardW = BROTHER_QL_HEAD_DOTS - marginX * 2;
  const cardH = heightDots - marginY * 2;

  canvas.fillRect(marginX, marginY, cardW, cardH, bg);
  canvas.strokeRect(marginX, marginY, cardW, cardH, borderThickness, true);

  // Header bar with club name (truncated/fitted strictly inside cardW - 32)
  const headerH = 82;
  canvas.fillRect(marginX + 4, marginY + 4, cardW - 8, headerH, !isDark);
  if (isDark) {
    canvas.fillRect(marginX + 4, marginY + 4 + headerH, cardW - 8, 3, true);
  }
  const rawClubLabel = (clubName || 'CLUB COMMANDER').toUpperCase();
  const clubScale = rawClubLabel.length > 22 ? 3 : 4;
  const clubAvailW = cardW - 32;
  const maxClubChars = Math.max(1, Math.floor(clubAvailW / (6 * clubScale)));
  const clubLabel = canvas.measureText(rawClubLabel, clubScale) + (primaryBold ? 1 : 0) > clubAvailW
    ? rawClubLabel.slice(0, maxClubChars)
    : rawClubLabel;
  const clubTextW = canvas.measureText(clubLabel, clubScale);
  const clubX = marginX + Math.max(16, Math.floor((cardW - clubTextW) / 2));
  const clubY = marginY + 4 + Math.floor((headerH - 7 * clubScale) / 2);
  canvas.drawText(clubLabel, clubX, clubY, clubScale, isDark, primaryBold);

  // Body layout
  const bodyTop = marginY + 4 + headerH + 22;
  const bodyBottom = marginY + cardH - 18;
  const bodyHeight = bodyBottom - bodyTop;

  let textMaxW = cardW - 44;
  if (qr) {
    const maxQrBox = Math.min(250, bodyHeight - 8);
    // Prefer 4-module ISO/IEC 18004 quiet zone when QR size permits; minimum 3 quiet modules.
    const quietModules = Math.floor(maxQrBox / (qr.size + 8)) >= 4 ? 4 : 3;
    const modulePx = Math.max(4, Math.floor(maxQrBox / (qr.size + quietModules * 2)));
    const qrBoxPx = modulePx * (qr.size + quietModules * 2);
    const qrX = marginX + cardW - qrBoxPx - 20;
    const qrY = bodyTop + Math.floor((bodyHeight - qrBoxPx) / 2);

    // Draw unobstructed white quiet zone behind QR code (no inner black border) for reliable 2D scanning.
    canvas.fillRect(qrX, qrY, qrBoxPx, qrBoxPx, false);
    for (let r = 0; r < qr.size; r += 1) {
      for (let c = 0; c < qr.size; c += 1) {
        if (qr.modules[r * qr.size + c]) {
          canvas.fillRect(
            qrX + (quietModules + c) * modulePx,
            qrY + (quietModules + r) * modulePx,
            modulePx,
            modulePx,
            true
          );
        }
      }
    }
    textMaxW = qrX - (marginX + 24) - 14;
  }

  const textX = marginX + 24;
  let cursorY = bodyTop + 10;

  // Member name (auto-scaled and wrapped up to 2 lines)
  if (memberName) {
    const nameScale = memberName.length <= 10 ? 6 : memberName.length <= 16 ? 5 : 4;
    const maxChars = Math.max(8, Math.floor(textMaxW / (6 * nameScale)));
    const lines = wrapLines(memberName, maxChars, 2);
    for (const line of lines) {
      canvas.drawText(line, textX, cursorY, nameScale, fg, primaryBold);
      cursorY += 7 * nameScale + 14;
    }
    cursorY += 8;
  }

  // Tier pill badge (fitted strictly inside pillW so long tiers never overflow onto QR)
  if (tier) {
    const rawTierLabel = tier.toUpperCase();
    const tierScale = 3;
    const pillPadX = 16;
    const pillPadY = 10;
    let pillW = Math.min(textMaxW, canvas.measureText(rawTierLabel, tierScale) + pillPadX * 2);
    let tierLabel = rawTierLabel;
    if (canvas.measureText(rawTierLabel, tierScale) + (primaryBold ? 1 : 0) > pillW - pillPadX * 2) {
      const maxTierChars = Math.max(1, Math.floor((pillW - pillPadX * 2) / (6 * tierScale)));
      tierLabel = rawTierLabel.slice(0, maxTierChars);
      pillW = Math.min(textMaxW, canvas.measureText(tierLabel, tierScale) + pillPadX * 2);
    }
    const pillH = 7 * tierScale + pillPadY * 2;
    canvas.fillRect(textX, cursorY, pillW, pillH, fg);
    canvas.drawText(tierLabel, textX + pillPadX, cursorY + pillPadY, tierScale, !fg, primaryBold);
    cursorY += pillH + 20;
  }

  // Member number at bottom-left
  if (memberNumber) {
    const numScale = 3;
    const numY = Math.max(cursorY, bodyBottom - 7 * numScale - 12);
    const maxNumChars = Math.max(8, Math.floor(textMaxW / (6 * numScale)));
    canvas.drawText(memberNumber.slice(0, maxNumChars), textX, numY, numScale, fg, secondaryBold);
  }

  return {
    ok: true,
    bitmapBytes: canvas.buf,
    widthDots: BROTHER_QL_HEAD_DOTS,
    heightDots,
    theme,
    density,
  };
}

/**
 * Validate and build a complete Brother QL print job from either:
 *  - Raw monochrome bitmap (`bitmapBase64` or `bitmapBytes`), OR
 *  - Structured member sticker (`sticker` or top-level `memberName`/`clubName`/`tier`/`memberNumber`/`qrCode`/`theme`).
 */
function validateBrotherQlPayload(params, options) {
  if (!params || typeof params !== 'object') {
    return { ok: false, error: 'Invalid Brother QL Print Request.' };
  }
  const host = lanPrinter.validateHost(params.host, options);
  if (!host) {
    return {
      ok: false,
      error: 'Enter A Valid Local Network IPv4 Address (192.168.x.x, 10.x.x.x, Or 172.16-31.x.x).',
    };
  }
  const port = lanPrinter.normalizePrinterPort(params.port, options);
  if (port === null) {
    return { ok: false, error: 'Printer Port Must Be Between 9100 And 9109.' };
  }
  const copies = lanPrinter.normalizeSilentCopies(params.copies);
  if (copies === null) {
    return { ok: false, error: 'Invalid Brother QL Copy Count.' };
  }

  const hasRawBitmap = Boolean(
    (typeof params.bitmapBase64 === 'string' && params.bitmapBase64.trim()) ||
    params.bitmapBytes !== undefined
  );

  let mode = 'bitmap';
  let encodeInput;
  // Brother QL thermal head prints bit 7 of byte 0 on the right side of the roll,
  // so both raw monochrome bitmaps and structured stickers mirror horizontally by
  // default unless caller explicitly overrides mirrorX=false.
  const mirrorX = params.mirrorX === undefined ? true : Boolean(params.mirrorX);
  if (hasRawBitmap) {
    encodeInput = {
      bitmapBase64: params.bitmapBase64,
      bitmapBytes: params.bitmapBytes,
      widthDots: params.widthDots,
      heightDots: params.heightDots,
      mirrorX,
      copies,
      marginDots: params.marginDots,
      mediaWidthMm: params.mediaWidthMm,
      mediaType: params.mediaType,
    };
  } else {
    mode = 'sticker';
    const stickerSource = params.sticker && typeof params.sticker === 'object'
      ? (params.density !== undefined && params.sticker.density === undefined
          ? Object.assign({}, params.sticker, { density: params.density })
          : params.sticker)
      : params;
    const rendered = renderMemberStickerBitmap(stickerSource);
    if (!rendered.ok) return rendered;
    encodeInput = {
      bitmapBytes: rendered.bitmapBytes,
      widthDots: rendered.widthDots,
      heightDots: rendered.heightDots,
      mirrorX,
      copies,
      marginDots: params.marginDots,
      mediaWidthMm: params.mediaWidthMm,
      mediaType: params.mediaType,
    };
  }

  const encoded = encodeBrotherQlRaster(encodeInput);
  if (!encoded.ok) return encoded;

  return {
    ok: true,
    host,
    port,
    mode,
    bytes: encoded.bytes,
    rasterLines: encoded.rasterLines,
    widthDots: encoded.widthDots,
    copies: encoded.copies,
  };
}

/**
 * Encode and send a Brother QL raster job directly over TCP port 9100 using
 * lanPrinter.sendRawToLanPrinter (zero drivers, zero CUPS, zero dialogs).
 */
async function printBrotherQl(params, options) {
  const checked = validateBrotherQlPayload(params, options);
  if (!checked.ok) {
    return { ok: false, printed: false, error: checked.error };
  }

  const sendImpl = options && typeof options._sendRawForTest === 'function'
    ? options._sendRawForTest
    : (rawParams) => lanPrinter.sendRawToLanPrinter(rawParams, options);

  const sendResult = await sendImpl({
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
    bytesWritten: sendResult.bytesWritten || checked.bytes.length,
    rasterLines: checked.rasterLines,
    copies: checked.copies,
    mode: checked.mode,
  };
}

// --- IPP Get-Printer-Attributes Request & Roll-Width Parser -----------------

function encodeIppAttribute(tag, name, value) {
  const nameBuf = Buffer.from(name, 'utf8');
  const valBuf = Buffer.from(value, 'utf8');
  const out = Buffer.alloc(1 + 2 + nameBuf.length + 2 + valBuf.length);
  let pos = 0;
  out[pos++] = tag;
  out.writeUInt16BE(nameBuf.length, pos);
  pos += 2;
  nameBuf.copy(out, pos);
  pos += nameBuf.length;
  out.writeUInt16BE(valBuf.length, pos);
  pos += 2;
  valBuf.copy(out, pos);
  return out;
}

/**
 * Build an RFC 8010 / IPP 1.1 `Get-Printer-Attributes` request asking a Brother
 * QL printer for `media-ready`, `media-default`, `printer-state`,
 * `printer-state-reasons`, and `printer-make-and-model`.
 */
function buildIppGetPrinterAttributesRequest(host, port = BROTHER_IPP_PORT, ippPath = BROTHER_IPP_PATH) {
  const header = Buffer.alloc(9);
  header[0] = 0x01; // IPP version major 1
  header[1] = 0x01; // IPP version minor 1
  header.writeUInt16BE(0x000b, 2); // Operation: Get-Printer-Attributes
  header.writeUInt32BE(1, 4); // Request ID
  header[8] = 0x01; // Operation Attributes delimiter tag

  const uri = `ipp://${host}:${port}${ippPath}`;
  const attrs = [
    encodeIppAttribute(0x47, 'attributes-charset', 'utf-8'),
    encodeIppAttribute(0x48, 'attributes-natural-language', 'en'),
    encodeIppAttribute(0x45, 'printer-uri', uri),
    encodeIppAttribute(0x44, 'requested-attributes', 'media-ready'),
    encodeIppAttribute(0x44, '', 'media-col-ready'),
    encodeIppAttribute(0x44, '', 'media-default'),
    encodeIppAttribute(0x44, '', 'printer-state'),
    encodeIppAttribute(0x44, '', 'printer-state-reasons'),
    encodeIppAttribute(0x44, '', 'printer-make-and-model'),
  ];
  const endTag = Buffer.from([0x03]);
  return Buffer.concat([header, ...attrs, endTag]);
}

function decodeIppValue(tag, valSlice) {
  const valLen = valSlice.length;
  if (tag === 0x21 || tag === 0x23) {
    // integer / enum
    return valLen === 4 ? valSlice.readInt32BE(0) : null;
  }
  if (tag === 0x22) {
    // boolean
    return valLen === 1 ? valSlice[0] !== 0 : null;
  }
  if (tag === 0x33) {
    // rangeOfInteger
    return valLen === 8
      ? { min: valSlice.readInt32BE(0), max: valSlice.readInt32BE(4) }
      : null;
  }
  if (tag >= 0x41 && tag <= 0x49) {
    // textWithoutLanguage, nameWithoutLanguage, keyword, uri, uriScheme, charset, naturalLanguage, mimeMediaType
    return valSlice.toString('utf8');
  }
  if (tag === 0x35 || tag === 0x36) {
    // textWithLanguage / nameWithLanguage
    if (valLen >= 4) {
      const langLen = valSlice.readUInt16BE(0);
      const textOff = 2 + langLen;
      if (textOff + 2 <= valLen) {
        const textLen = valSlice.readUInt16BE(textOff);
        return valSlice.toString('utf8', textOff + 2, Math.min(valLen, textOff + 2 + textLen));
      }
    }
  }
  return null;
}

/**
 * Parse an RFC 8010 binary IPP response into `{ ok, version, statusCode, requestId, attributes }`.
 * Supports top-level attributes and RFC 8010 collection attributes (e.g. `media-col-ready`).
 */
function parseIppAttributesResponse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) {
    return { ok: false, error: 'IPP Response Too Short.' };
  }
  const version = `${buf[0]}.${buf[1]}`;
  const statusCode = buf.readUInt16BE(2);
  const requestId = buf.readUInt32BE(4);
  const attributes = Object.create(null);

  let pos = 8;
  let currentName = null;
  const collectionStack = [];

  while (pos < buf.length) {
    const tag = buf[pos++];
    // End of attributes tag
    if (tag === 0x03) break;
    // Delimiter tags (operation/job/printer/unsupported attributes)
    if (tag >= 0x00 && tag <= 0x0f) {
      currentName = null;
      collectionStack.length = 0;
      continue;
    }

    if (pos + 2 > buf.length) break;
    const nameLen = buf.readUInt16BE(pos);
    pos += 2;
    if (pos + nameLen > buf.length) break;
    const name = nameLen > 0 ? buf.toString('utf8', pos, pos + nameLen) : '';
    pos += nameLen;

    if (pos + 2 > buf.length) break;
    const valLen = buf.readUInt16BE(pos);
    pos += 2;
    if (pos + valLen > buf.length) break;
    const valSlice = buf.subarray(pos, pos + valLen);
    pos += valLen;

    if (tag === 0x34) {
      // begCollection
      if (collectionStack.length === 0) {
        if (nameLen > 0) currentName = name;
        collectionStack.push({ attrName: currentName, memberName: null, obj: Object.create(null) });
      } else {
        const parent = collectionStack[collectionStack.length - 1];
        collectionStack.push({ attrName: parent.memberName, memberName: null, obj: Object.create(null) });
      }
      continue;
    }
    if (tag === 0x37) {
      // endCollection
      const finished = collectionStack.pop();
      if (finished && finished.attrName) {
        if (collectionStack.length === 0) {
          if (!Array.isArray(attributes[finished.attrName])) {
            attributes[finished.attrName] = [];
          }
          attributes[finished.attrName].push(finished.obj);
        } else {
          const parent = collectionStack[collectionStack.length - 1];
          if (!Array.isArray(parent.obj[finished.attrName])) {
            parent.obj[finished.attrName] = [];
          }
          parent.obj[finished.attrName].push(finished.obj);
        }
      }
      continue;
    }
    if (collectionStack.length > 0) {
      const top = collectionStack[collectionStack.length - 1];
      if (tag === 0x4a) {
        // memberAttrName
        top.memberName = valSlice.toString('utf8');
        continue;
      }
      if (!top.memberName) continue;
      const memberVal = decodeIppValue(tag, valSlice);
      if (memberVal !== undefined && memberVal !== null) {
        if (!Array.isArray(top.obj[top.memberName])) {
          top.obj[top.memberName] = [];
        }
        top.obj[top.memberName].push(memberVal);
      }
      continue;
    }

    if (nameLen > 0) {
      currentName = name;
    }
    if (!currentName) continue;

    const decodedValue = decodeIppValue(tag, valSlice);
    if (decodedValue !== undefined && decodedValue !== null) {
      if (!Array.isArray(attributes[currentName])) {
        attributes[currentName] = [];
      }
      attributes[currentName].push(decodedValue);
    }
  }

  return {
    ok: statusCode < 0x0400,
    version,
    statusCode,
    requestId,
    attributes,
  };
}

function extractMediaColReadyDimensions(mediaColReady) {
  if (!Array.isArray(mediaColReady)) return null;
  for (const col of mediaColReady) {
    if (!col || typeof col !== 'object') continue;
    const mediaSize = Array.isArray(col['media-size']) && col['media-size'][0] && typeof col['media-size'][0] === 'object'
      ? col['media-size'][0]
      : col;
    const xVals = Array.isArray(mediaSize['x-dimension']) ? mediaSize['x-dimension'] : [];
    const yVals = Array.isArray(mediaSize['y-dimension']) ? mediaSize['y-dimension'] : [];
    const xRaw = xVals.find((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
    if (xRaw === undefined) continue;

    const loadedWidthMm = Math.round(xRaw / 100);
    let loadedLengthMm = null;
    let isContinuousRoll = false;
    const yRaw = yVals.length > 0 ? yVals[0] : undefined;
    if (yRaw && typeof yRaw === 'object' && Number.isFinite(yRaw.min) && Number.isFinite(yRaw.max)) {
      // PWG rangeOfInteger y-dimension indicates a variable-length continuous roll.
      loadedLengthMm = 0;
      isContinuousRoll = true;
    } else if (typeof yRaw === 'number' && Number.isFinite(yRaw) && yRaw >= 0) {
      loadedLengthMm = Math.round(yRaw / 100);
      if (loadedLengthMm === 0 || loadedLengthMm >= 1000) {
        isContinuousRoll = true;
      }
    }

    const mediaTypes = Array.isArray(col['media-type']) ? col['media-type'] : [];
    if (mediaTypes.some((t) => typeof t === 'string' && /continuous|roll/i.test(t))) {
      isContinuousRoll = true;
    }

    return { loadedWidthMm, loadedLengthMm, isContinuousRoll };
  }
  return null;
}

/**
 * Interpret Brother QL `media-ready` / `media-col-ready` / `media-default` IPP attributes into
 * `{ loadedWidthMm, loadedLengthMm, isContinuousRoll, is62mm, mediaReady, warning }`.
 */
function parseBrotherMediaReady(mediaValues, stateReasons, options) {
  const mediaReady = (Array.isArray(mediaValues) ? mediaValues : [])
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
  const reasons = (Array.isArray(stateReasons) ? stateReasons : [])
    .filter((v) => typeof v === 'string')
    .map((v) => v.toLowerCase());
  const fromMediaDefault = Boolean(options && options.fromMediaDefault);

  const mediaEmpty = reasons.some((r) => r.includes('media-empty') || r.includes('media-needed'));

  let loadedWidthMm = null;
  let loadedLengthMm = null;
  let isContinuousRoll = false;

  for (const raw of mediaReady) {
    const lower = raw.toLowerCase();
    if (lower === 'none' || lower === 'unknown' || lower === 'no-media') continue;

    // Match PWG dimensions like roll_max_62x3000mm, om_62x0mm_62x0mm, om_29x90mm_29x90mm, custom_62x48mm, oe_2.4x118in
    const mmDim = lower.match(/(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)mm/);
    const inDim = !mmDim ? lower.match(/(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)in/) : null;
    const singleMm = !mmDim && !inDim ? lower.match(/(?:^|[_\-\s])(\d{2})mm(?:$|[_\-\s])/) : null;

    if (mmDim) {
      loadedWidthMm = Math.round(Number(mmDim[1]));
      loadedLengthMm = Math.round(Number(mmDim[2]));
    } else if (inDim) {
      loadedWidthMm = Math.round(Number(inDim[1]) * 25.4);
      loadedLengthMm = Math.round(Number(inDim[2]) * 25.4);
    } else if (singleMm) {
      loadedWidthMm = Math.round(Number(singleMm[1]));
      loadedLengthMm = 0;
    }

    if (
      lower.startsWith('roll_') ||
      lower.includes('continuous') ||
      /dk-?22\d\d/i.test(lower) ||
      (loadedWidthMm !== null && (loadedLengthMm === 0 || loadedLengthMm >= 1000))
    ) {
      isContinuousRoll = true;
    }

    if (loadedWidthMm !== null) break;
  }

  if (loadedWidthMm === null && options && Array.isArray(options.mediaColReady)) {
    const colDims = extractMediaColReadyDimensions(options.mediaColReady);
    if (colDims) {
      loadedWidthMm = colDims.loadedWidthMm;
      loadedLengthMm = colDims.loadedLengthMm;
      isContinuousRoll = colDims.isContinuousRoll;
    }
  }

  // Never report is62mm=true when mediaEmpty is set; allow +/-1mm tolerance for US-imperial 2.4in (=61mm).
  const is62mm = !mediaEmpty && loadedWidthMm !== null && Math.abs(loadedWidthMm - BROTHER_QL_62MM_WIDTH_MM) <= 1;

  let warning = null;
  if (mediaEmpty || loadedWidthMm === null) {
    warning = 'No Tape Roll Detected In Brother QL Printer. Load A 62mm Continuous Roll (DK-2205).';
  } else if (!is62mm) {
    warning = `Wrong Tape Width Loaded (${loadedWidthMm}mm). Club Commander Stickers Require A 62mm Continuous Roll (DK-2205).`;
  } else if (!isContinuousRoll && !fromMediaDefault && loadedLengthMm !== null && loadedLengthMm > 0) {
    warning = `Die-Cut 62mm Labels Detected (${loadedWidthMm}x${loadedLengthMm}mm) Instead Of A Continuous Roll. Load A 62mm Continuous Roll (DK-2205).`;
  }

  return {
    loadedWidthMm,
    loadedLengthMm,
    isContinuousRoll,
    is62mm,
    mediaReady,
    warning,
  };
}

/**
 * Probe a Brother QL printer's IPP `media-ready` / `media-col-ready` attributes over local IPP
 * (`http://<host>:631/ipp/print`) and report loaded roll width, length, & warnings.
 */
function probeBrotherRollStatus(params, options) {
  const host = lanPrinter.validateHost(params && params.host, options);
  if (!host) {
    return Promise.resolve({
      ok: false,
      loadedWidthMm: null,
      loadedLengthMm: null,
      isContinuousRoll: false,
      is62mm: false,
      mediaReady: [],
      warning: 'Enter A Valid Local Network IPv4 Address (192.168.x.x, 10.x.x.x, Or 172.16-31.x.x).',
      error: 'Enter A Valid Local Network IPv4 Address (192.168.x.x, 10.x.x.x, Or 172.16-31.x.x).',
    });
  }

  const ippPort = options && Number.isInteger(options._ippPortForTest)
    ? options._ippPortForTest
    : BROTHER_IPP_PORT;
  const timeoutMs = options && Number.isFinite(options.timeoutMs)
    ? options.timeoutMs
    : DEFAULT_IPP_TIMEOUT_MS;
  const ippBody = buildIppGetPrinterAttributesRequest(host, ippPort, BROTHER_IPP_PATH);

  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(result);
    };

    const hardTimer = setTimeout(() => {
      try { if (req) req.destroy(); } catch { /* ignore */ }
      finish({
        ok: false,
        host,
        loadedWidthMm: null,
        loadedLengthMm: null,
        isContinuousRoll: false,
        is62mm: false,
        mediaReady: [],
        warning: `Brother QL IPP Roll Check Timed Out At ${host}:${ippPort}.`,
        error: `Brother QL IPP Roll Check Timed Out At ${host}:${ippPort}.`,
      });
    }, timeoutMs);

    req = http.request(
      {
        host,
        port: ippPort,
        path: BROTHER_IPP_PATH,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/ipp',
          'Content-Length': ippBody.length,
          'User-Agent': 'ClubCommanderDesktop/1.1',
          Connection: 'close',
        },
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          finish({
            ok: false,
            host,
            loadedWidthMm: null,
            loadedLengthMm: null,
            isContinuousRoll: false,
            is62mm: false,
            mediaReady: [],
            warning: `Brother IPP Roll Check Failed (HTTP ${res.statusCode}).`,
            error: `Brother IPP Roll Check Failed (HTTP ${res.statusCode}).`,
          });
          return;
        }

        const chunks = [];
        let total = 0;
        let abortedOversized = false;
        res.on('data', (chunk) => {
          if (settled || abortedOversized) return;
          if (total + chunk.length >= MAX_IPP_RESPONSE_BYTES) {
            abortedOversized = true;
            try { req.destroy(); } catch { /* ignore */ }
            finish({
              ok: false,
              host,
              loadedWidthMm: null,
              loadedLengthMm: null,
              isContinuousRoll: false,
              is62mm: false,
              mediaReady: [],
              warning: 'Brother IPP Response Exceeded Maximum Size Limit.',
              error: 'Brother IPP Response Exceeded Maximum Size Limit.',
            });
            return;
          }
          chunks.push(chunk);
          total += chunk.length;
        });
        res.on('end', () => {
          if (settled || abortedOversized) return;
          const parsed = parseIppAttributesResponse(Buffer.concat(chunks, total));
          if (!parsed.ok) {
            finish({
              ok: false,
              host,
              loadedWidthMm: null,
              loadedLengthMm: null,
              isContinuousRoll: false,
              is62mm: false,
              mediaReady: [],
              warning: parsed.error || `Brother IPP Returned Status 0x${(parsed.statusCode || 0).toString(16)}.`,
              error: parsed.error || `Brother IPP Returned Status 0x${(parsed.statusCode || 0).toString(16)}.`,
            });
            return;
          }

          const attrs = parsed.attributes;
          const mediaReadyAttr = Array.isArray(attrs['media-ready']) ? attrs['media-ready'] : [];
          const mediaColReadyAttr = Array.isArray(attrs['media-col-ready']) ? attrs['media-col-ready'] : [];
          const mediaDefaultAttr = Array.isArray(attrs['media-default']) ? attrs['media-default'] : [];
          const reasons = Array.isArray(attrs['printer-state-reasons']) ? attrs['printer-state-reasons'] : [];
          const model = Array.isArray(attrs['printer-make-and-model']) && attrs['printer-make-and-model'][0]
            ? String(attrs['printer-make-and-model'][0])
            : '';

          const hasUsableMediaReady = mediaReadyAttr.some((v) => {
            if (typeof v !== 'string') return false;
            const lower = v.trim().toLowerCase();
            return lower.length > 0 && lower !== 'none' && lower !== 'unknown' && lower !== 'no-media';
          });
          const hasUsableMediaColReady = !hasUsableMediaReady && Boolean(extractMediaColReadyDimensions(mediaColReadyAttr));

          let mediaList = [];
          let fromMediaDefault = false;
          if (hasUsableMediaReady) {
            mediaList = mediaReadyAttr;
          } else if (!hasUsableMediaColReady && mediaDefaultAttr.length > 0) {
            mediaList = mediaDefaultAttr;
            fromMediaDefault = true;
          }

          const status = parseBrotherMediaReady(mediaList, reasons, {
            mediaColReady: hasUsableMediaColReady ? mediaColReadyAttr : [],
            fromMediaDefault,
          });
          finish({
            ok: true,
            host,
            loadedWidthMm: status.loadedWidthMm,
            loadedLengthMm: status.loadedLengthMm,
            isContinuousRoll: status.isContinuousRoll,
            is62mm: status.is62mm,
            mediaReady: status.mediaReady,
            printerModel: model,
            warning: status.warning,
          });
        });
        res.on('error', (err) => {
          finish({
            ok: false,
            host,
            loadedWidthMm: null,
            loadedLengthMm: null,
            isContinuousRoll: false,
            is62mm: false,
            mediaReady: [],
            warning: `Brother IPP Stream Error: ${(err && err.message) || 'Connection Closed'}`,
            error: `Brother IPP Stream Error: ${(err && err.message) || 'Connection Closed'}`,
          });
        });
      }
    );

    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      finish({
        ok: false,
        host,
        loadedWidthMm: null,
        loadedLengthMm: null,
        isContinuousRoll: false,
        is62mm: false,
        mediaReady: [],
        warning: `Brother QL IPP Roll Check Timed Out At ${host}:${ippPort}.`,
        error: `Brother QL IPP Roll Check Timed Out At ${host}:${ippPort}.`,
      });
    });

    req.on('error', (err) => {
      finish({
        ok: false,
        host,
        loadedWidthMm: null,
        loadedLengthMm: null,
        isContinuousRoll: false,
        is62mm: false,
        mediaReady: [],
        warning: `Could Not Reach Brother QL IPP At ${host}:${ippPort} (${(err && err.code) || (err && err.message) || 'Error'}).`,
        error: `Could Not Reach Brother QL IPP At ${host}:${ippPort} (${(err && err.code) || (err && err.message) || 'Error'}).`,
      });
    });

    req.write(ippBody);
    req.end();
  });
}

module.exports = {
  BROTHER_QL_HEAD_DOTS,
  BROTHER_QL_BYTES_PER_LINE,
  BROTHER_QL_PRINTABLE_62MM_DOTS,
  BROTHER_QL_SIDE_MARGIN_DOTS,
  BROTHER_QL_DPI,
  BROTHER_QL_62X48_HEIGHT_DOTS,
  BROTHER_QL_MIN_HEIGHT_DOTS,
  BROTHER_QL_MAX_HEIGHT_DOTS,
  BROTHER_QL_INVALIDATE_BYTES,
  BROTHER_QL_CONTINUOUS_MEDIA_TYPE,
  BROTHER_QL_DIE_CUT_MEDIA_TYPE,
  BROTHER_QL_62MM_WIDTH_MM,
  BROTHER_QL_CONTINUOUS_MIN_MARGIN_DOTS,
  BROTHER_QL_MAX_QR_BYTES,
  BROTHER_IPP_PORT,
  BROTHER_IPP_PATH,
  MAX_IPP_RESPONSE_BYTES,
  normalizeMonochromeBitmap,
  encodeBrotherQlRaster,
  generateQrMatrix,
  renderMemberStickerBitmap,
  validateBrotherQlPayload,
  printBrotherQl,
  buildIppGetPrinterAttributesRequest,
  parseIppAttributesResponse,
  parseBrotherMediaReady,
  probeBrotherRollStatus,
};
