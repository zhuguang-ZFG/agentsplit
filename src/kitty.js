import zlib from 'node:zlib';

/**
 * Pragmatic Kitty graphics protocol (APC G) bridge.
 *
 * xterm.js has no Kitty graphics support, but it can render iTerm2 inline
 * images via @xterm/addon-image. This bridge intercepts Kitty APC sequences in
 * PTY output, decodes direct-transmission images (PNG / RGB / RGBA, optional
 * zlib compression), and emits equivalent OSC 1337 IIP sequences in their
 * place so the terminal renders them at the same position.
 *
 * Supported subset:
 *   - direct transmission (t=d), formats f=100 (PNG), f=24 (RGB), f=32 (RGBA)
 *   - optional zlib compression (o=z), chunked payloads (m=1 ... m=0)
 *   - actions a=t (store), a=T (display), a=p (place stored), a=d (forget stored),
 *     a=q (support query)
 *   - placement sizing via c/r cells
 * Not supported (ignored or approximated): file/shared-memory transmission,
 * animation, source cropping/offsets, placement ids, z-index, Unicode placeholders,
 * and removing already-rendered pixels.
 */

const APC_START = '\x1b_';
const APC_END = '\x1b\\';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const MAX_PIXELS = 4 * 1024 * 1024;
const MAX_PNG_BYTES = 8 * 1024 * 1024;
const MAX_PAYLOAD_BASE64 = 12 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = MAX_PIXELS * 4;
const MAX_STORED_BYTES = 32 * 1024 * 1024;
const MAX_STORED_IMAGES = 64;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Encode raw RGB (channels=3) or RGBA (channels=4) pixels as PNG. */
export function encodePng(width, height, pixels, channels) {
  const colorType = channels === 4 ? 6 : 2;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function parseControl(text) {
  const result = {};
  for (const part of String(text || '').split(',')) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq === -1) result[item] = '';
    else result[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
  }
  return result;
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function isPng(buf) {
  return Buffer.isBuffer(buf) && buf.length >= PNG_SIGNATURE.length && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

const PNG_BIT_DEPTHS = {
  0: new Set([1, 2, 4, 8, 16]),
  2: new Set([8, 16]),
  3: new Set([1, 2, 4, 8]),
  4: new Set([8, 16]),
  6: new Set([8, 16]),
};

// Parse the PNG signature, first IHDR chunk and chunk boundaries. Image data
// is decoded by the renderer, so the declared dimensions must be checked here
// before a tiny PNG can claim an unbounded canvas.
function parsePngInfo(buf) {
  if (!isPng(buf) || buf.length < 8 + 8 + 13 + 4) return null;
  const firstLength = buf.readUInt32BE(8);
  const firstType = buf.toString('ascii', 12, 16);
  if (firstLength !== 13 || firstType !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filter = buf[27];
  const interlace = buf[28];
  if (!width || !height) return null;
  if (!PNG_BIT_DEPTHS[colorType]?.has(bitDepth)) return null;
  if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) return null;
  let offset = 8;
  let sawEnd = false;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    if (length > buf.length - offset - 12) return null;
    const type = buf.toString('ascii', offset + 4, offset + 8);
    offset += 12 + length;
    if (type === 'IEND') {
      sawEnd = true;
      break;
    }
  }
  if (!sawEnd) return null;
  return { width, height };
}

export class KittyGraphicsBridge {
  constructor(options = {}) {
    this.maxPixels = options.maxPixels ?? MAX_PIXELS;
    this.maxPngBytes = options.maxPngBytes ?? MAX_PNG_BYTES;
    this.maxPayloadBase64 = options.maxPayloadBase64 ?? MAX_PAYLOAD_BASE64;
    this.maxStoredBytes = options.maxStoredBytes ?? MAX_STORED_BYTES;
    this.maxStoredImages = options.maxStoredImages ?? MAX_STORED_IMAGES;
    this.maxApcPending = options.maxApcPending ?? this.maxPayloadBase64 + 64 * 1024;
    this.images = new Map();
    this.imageNumbers = new Map();
    this.storedBytes = 0;
    this.nextId = 1;
    this.transfer = null;
    this.pending = '';
    this.apcActive = false;
    this.apcChunks = [];
    this.apcLength = 0;
    this.apcTailEsc = false;
    this.discardApc = false;
    this.discardTail = '';
  }

  reset() {
    this.images.clear();
    this.imageNumbers.clear();
    this.storedBytes = 0;
    this.nextId = 1;
    this.transfer = null;
    this.pending = '';
    this._clearApc();
    this.discardApc = false;
    this.discardTail = '';
  }

  _beginApc() {
    this.apcActive = true;
    this.apcChunks = [];
    // Count the 3-byte ESC _ G prefix so the pending limit keeps matching the
    // previous whole-sequence size check.
    this.apcLength = 3;
    this.apcTailEsc = false;
  }

  _appendApc(data) {
    if (!data) return;
    this.apcChunks.push(data);
    this.apcLength += data.length;
  }

  _clearApc() {
    this.apcActive = false;
    this.apcChunks = [];
    this.apcLength = 0;
    this.apcTailEsc = false;
  }

  _takeApcPayload() {
    const payload = this.apcChunks.length === 1 ? this.apcChunks[0] : this.apcChunks.join('');
    this._clearApc();
    return payload;
  }

  _abandonOversizedApc(responses, discardTail = '') {
    const payload = this.apcChunks.length === 1 ? this.apcChunks[0] : this.apcChunks.join('');
    this._clearApc();
    this.discardApc = true;
    this.discardTail = discardTail;
    let replied = false;
    const semi = payload.indexOf(';');
    if (semi !== -1) {
      const control = parseControl(payload.slice(0, semi));
      if (control.i) {
        this._reply(control, false, 'EFBIG:Image data too large', responses);
        replied = true;
      }
    }
    // A multi-frame transfer (m=1) whose continuation crossed the pending cap
    // must not survive: otherwise the next APC's data would be appended to the
    // stale, truncated base64 and decoded as a corrupt image. Reply once with
    // the transfer's own control id so the client stops waiting for a response.
    if (this.transfer) {
      const failed = this.transfer;
      this.transfer = null;
      if (!replied) this._reply(failed.controls, false, 'EFBIG:Image data too large', responses);
    }
  }

  /**
   * Consume a PTY chunk. Returns { data, responses }:
   *   - data: output with Kitty APC sequences replaced by IIP sequences
   *   - responses: raw terminal replies to write back to the PTY
   */
  push(chunk) {
    const responses = [];
    let text = chunk == null ? '' : String(chunk);
    if (!text) return { data: '', responses };
    if (
      !this.discardApc &&
      !this.pending &&
      !this.apcActive &&
      !this.transfer &&
      !text.includes(APC_START) &&
      !text.endsWith('\x1b')
    ) {
      return { data: text, responses };
    }
    const out = [];
    if (this.discardApc) {
      const discarded = this.discardTail + text;
      const end = discarded.indexOf(APC_END);
      if (end === -1) {
        this.discardTail = discarded.endsWith('\x1b') ? '\x1b' : '';
        return { data: '', responses };
      }
      text = discarded.slice(end + APC_END.length);
      this.discardApc = false;
      this.discardTail = '';
      if (!text) return { data: '', responses };
    }
    if (this.pending) {
      text = this.pending + text;
      this.pending = '';
    }
    let cursor = 0;

    // Consume the remainder of an APC that began in an earlier chunk. Only the
    // new chunk is scanned and appended; the accumulated payload is joined once
    // when the terminator arrives.
    if (this.apcActive) {
      if (this.apcTailEsc) {
        if (text[cursor] === '\\') {
          this.apcTailEsc = false;
          const payload = this._takeApcPayload();
          this._handleApc(payload, out, responses);
          cursor += 1;
        } else {
          this._appendApc('\x1b');
          this.apcTailEsc = false;
        }
      }
      if (this.apcActive) {
        const end = text.indexOf(APC_END, cursor);
        if (end === -1) {
          let cut = text.length;
          let trailingEsc = false;
          if (cut > cursor && text.charCodeAt(cut - 1) === 0x1b) {
            cut -= 1;
            trailingEsc = true;
            this.apcTailEsc = true;
          }
          if (cut > cursor) this._appendApc(text.slice(cursor, cut));
          if (this.apcLength > this.maxApcPending) {
            // Drop the oversized/incomplete APC instead of leaking its payload
            // into the visible terminal as raw text.
            this._abandonOversizedApc(responses, trailingEsc ? '\x1b' : '');
          }
          return { data: out.join(''), responses };
        }
        if (end > cursor) this._appendApc(text.slice(cursor, end));
        const payload = this._takeApcPayload();
        this._handleApc(payload, out, responses);
        cursor = end + APC_END.length;
      }
    }

    while (cursor < text.length) {
      const start = text.indexOf(APC_START, cursor);
      if (start === -1) {
        if (text.endsWith('\x1b')) {
          out.push(text.slice(cursor, text.length - 1));
          this.pending = '\x1b';
        } else {
          out.push(text.slice(cursor));
        }
        break;
      }
      if (start + 2 >= text.length) {
        out.push(text.slice(cursor, start));
        this.pending = text.slice(start);
        break;
      }
      if (text[start + 2] !== 'G') {
        // Another APC kind (or plain ESC _); pass through unchanged.
        out.push(text.slice(cursor, start + 3));
        cursor = start + 3;
        continue;
      }
      out.push(text.slice(cursor, start));
      this._beginApc();
      cursor = start + 3;
      if (cursor >= text.length) return { data: out.join(''), responses };

      if (text.charCodeAt(cursor) === 0x1b && text[cursor + 1] === '\\') {
        const payload = this._takeApcPayload();
        this._handleApc(payload, out, responses);
        cursor += APC_END.length;
        continue;
      }
      if (text.charCodeAt(cursor) === 0x1b && cursor + 1 >= text.length) {
        this.apcTailEsc = true;
        return { data: out.join(''), responses };
      }
      const end = text.indexOf(APC_END, cursor);
      if (end === -1) {
        let cut = text.length;
        let trailingEsc = false;
        if (text.charCodeAt(cut - 1) === 0x1b) {
          cut -= 1;
          trailingEsc = true;
          this.apcTailEsc = true;
        }
        if (cut > cursor) this._appendApc(text.slice(cursor, cut));
        if (this.apcLength > this.maxApcPending) {
          this._abandonOversizedApc(responses, trailingEsc ? '\x1b' : '');
        }
        return { data: out.join(''), responses };
      }
      if (end > cursor) this._appendApc(text.slice(cursor, end));
      const payload = this._takeApcPayload();
      this._handleApc(payload, out, responses);
      cursor = end + APC_END.length;
    }
    return { data: out.join(''), responses };
  }

  _handleApc(payload, out, responses) {
    const semi = payload.indexOf(';');
    const controlText = semi === -1 ? payload : payload.slice(0, semi);
    const data = semi === -1 ? '' : payload.slice(semi + 1);
    const control = parseControl(controlText);

    if (this.transfer) {
      if (data) this.transfer.base64 += data;
      if (this.transfer.base64.length > this.maxPayloadBase64) {
        const failed = this.transfer;
        this.transfer = null;
        this._reply(failed.controls, false, 'EFBIG:Image data too large', responses);
        return;
      }
      if (control.m !== '1') {
        const transfer = this.transfer;
        this.transfer = null;
        const merged = { ...transfer.controls };
        if (control.q !== undefined) merged.q = control.q;
        this._finalize(merged, transfer.base64, out, responses);
      }
      return;
    }

    if (control.m === '1') {
      if (data.length > this.maxPayloadBase64) {
        this._reply(control, false, 'EFBIG:Image data too large', responses);
        return;
      }
      this.transfer = { controls: control, base64: data };
      return;
    }
    this._finalize(control, data, out, responses);
  }

  _finalize(control, base64Payload, out, responses) {
    const action = control.a || 't';

    if (action === 'q') {
      // Support query. Feature query keys (`e=...`) are intentionally not
      // echoed, signalling base protocol support without optional features.
      this._reply(control, true, 'OK', responses);
      return;
    }
    if (action === 'd') {
      this._delete(control);
      this._reply(control, true, 'OK', responses);
      return;
    }
    if (action === 't' || action === 'T') {
      if (control.t && control.t !== 'd') {
        this._reply(control, false, 'ENOTSUP:Only direct transmission is supported', responses);
        return;
      }
      const decoded = this._decodeImage(control, base64Payload);
      if (!decoded.ok) {
        this._reply(control, false, decoded.error, responses);
        return;
      }
      const image = { png: decoded.png };
      let id = positiveInt(control.i);
      let assignedNumber = null;
      const imageNumber = positiveInt(control.I);
      if (!id && imageNumber) {
        id = this.nextId++;
        assignedNumber = String(imageNumber);
        this.imageNumbers.set(assignedNumber, id);
      } else if (id) {
        this.nextId = Math.max(this.nextId, id + 1);
      }
      if (id) this._storeImage(id, image);
      if (action === 'T') {
        const sequence = this._buildIip(control, image);
        if (!sequence) {
          this._reply(control, false, 'EFBIG:Image exceeds display limits', responses);
          return;
        }
        out.push(sequence);
      }
      if (assignedNumber) {
        this._replyRaw(control, `i=${id},I=${assignedNumber}`, true, 'OK', responses);
      } else {
        this._reply(control, true, 'OK', responses);
      }
      return;
    }
    if (action === 'p') {
      let id = positiveInt(control.i);
      if (!id && positiveInt(control.I)) id = this.imageNumbers.get(String(positiveInt(control.I))) || 0;
      const image = id ? this.images.get(id) : null;
      if (!image) {
        this._reply(control, false, 'ENOENT:No such image', responses);
        return;
      }
      const sequence = this._buildIip(control, image);
      if (!sequence) {
        this._reply(control, false, 'EFBIG:Image exceeds display limits', responses);
        return;
      }
      out.push(sequence);
      this._reply(control, true, 'OK', responses);
      return;
    }
    this._reply(control, false, 'ENOTSUP:Unsupported action', responses);
  }

  _decodeImage(control, payload) {
    const rawB64 = String(payload || '').replace(/\s+/g, '');
    if (!rawB64) return { ok: false, error: 'EINVAL:Empty image payload' };
    if (rawB64.length > this.maxPayloadBase64) return { ok: false, error: 'EFBIG:Image payload too large' };
    if (rawB64.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(rawB64)) {
      return { ok: false, error: 'EINVAL:Invalid base64 payload' };
    }
    let data = Buffer.from(rawB64, 'base64');
    if (control.o === 'z') {
      try {
        data = zlib.inflateSync(data, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
      } catch {
        return { ok: false, error: 'EINVAL:Invalid zlib payload' };
      }
    } else if (control.o) {
      return { ok: false, error: 'ENOTSUP:Unsupported compression' };
    }

    const format = control.f === undefined ? 32 : Number(control.f);
    if (format === 100) {
      if (!isPng(data)) return { ok: false, error: 'EINVAL:Payload is not a PNG' };
      if (data.length > this.maxPngBytes) return { ok: false, error: 'EFBIG:PNG image too large' };
      const info = parsePngInfo(data);
      if (!info) return { ok: false, error: 'EINVAL:Invalid PNG structure' };
      if (info.width * info.height > this.maxPixels) return { ok: false, error: 'EFBIG:Image pixel limit exceeded' };
      return { ok: true, png: data };
    }
    if (format === 24 || format === 32) {
      const width = positiveInt(control.s);
      const height = positiveInt(control.v);
      if (!width || !height) return { ok: false, error: 'EINVAL:Missing image dimensions' };
      if (width * height > this.maxPixels) return { ok: false, error: 'EFBIG:Image pixel limit exceeded' };
      const channels = format === 32 ? 4 : 3;
      if (data.length !== width * height * channels) {
        return { ok: false, error: 'EINVAL:Pixel data size mismatch' };
      }
      const png = encodePng(width, height, data, channels);
      if (png.length > this.maxPngBytes) return { ok: false, error: 'EFBIG:PNG image too large' };
      return { ok: true, png };
    }
    return { ok: false, error: 'ENOTSUP:Unsupported image format' };
  }

  _buildIip(control, image) {
    const png = image?.png;
    if (!png || png.length > this.maxPngBytes) return null;
    const cols = positiveInt(control.c);
    const rows = positiveInt(control.r);
    let dimensions = '';
    let preserveAspectRatio = 1;
    if (cols && rows) {
      dimensions = `;width=${cols};height=${rows}`;
      preserveAspectRatio = 0;
    } else if (cols) {
      dimensions = `;width=${cols}`;
    } else if (rows) {
      dimensions = `;height=${rows}`;
    }
    const header = `File=inline=1;size=${png.length}${dimensions};preserveAspectRatio=${preserveAspectRatio}`;
    const sequence = `\x1b]1337;${header}:${png.toString('base64')}\x07`;
    return Number(control.C) === 1 ? `\x1b7${sequence}\x1b8` : sequence;
  }

  _storeImage(id, image) {
    this._removeImage(id);
    this.images.set(id, image);
    this.storedBytes += image.png.length;
    while (this.images.size > this.maxStoredImages || this.storedBytes > this.maxStoredBytes) {
      const oldest = this.images.keys().next().value;
      if (oldest === undefined) break;
      this._removeImage(oldest);
    }
  }

  _removeImage(id) {
    const existing = this.images.get(id);
    if (!existing) return;
    this.images.delete(id);
    this.storedBytes = Math.max(0, this.storedBytes - existing.png.length);
    for (const [number, mapped] of this.imageNumbers) {
      if (mapped === id) this.imageNumbers.delete(number);
    }
  }

  _delete(control) {
    const scope = String(control.d || 'a');
    if (scope === 'a' || scope === 'A') {
      this.images.clear();
      this.imageNumbers.clear();
      this.storedBytes = 0;
      return;
    }
    if (scope === 'i' || scope === 'I') {
      const id = positiveInt(control.i);
      if (id) this._removeImage(id);
    }
  }

  _reply(control, ok, message, responses) {
    const id = positiveInt(control.i);
    if (!id) return;
    const placement = positiveInt(control.p);
    this._replyRaw(control, `i=${id}${placement ? `,p=${placement}` : ''}`, ok, message, responses);
  }

  _replyRaw(control, keyPart, ok, message, responses) {
    const quiet = Number(control.q || 0);
    if (quiet >= 2) return;
    if (ok && quiet >= 1) return;
    responses.push(`\x1b_G${keyPart};${message}\x1b\\`);
  }
}
