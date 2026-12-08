/**
 * 零依赖纯 JS QR Code 编码器（ISO/IEC 18004，Byte 模式，ECC 等级 L，版本 1-10，支持最大 271 字节）。
 * 支持输出 SVG、PNG（data:image/png;base64）与终端半块字符二维码。
 */
import { deflateSync } from "node:zlib";

// [version, totalCodewords, ecPerBlock, g1Count, g1Data, g2Count, g2Data, alignPositions]
const VERSION_SPECS = [
  null,
  [1, 26, 7, 1, 19, 0, 0, []],
  [2, 44, 10, 1, 34, 0, 0, [6, 18]],
  [3, 70, 15, 1, 55, 0, 0, [6, 22]],
  [4, 100, 20, 1, 80, 0, 0, [6, 26]],
  [5, 134, 26, 1, 108, 0, 0, [6, 30]],
  [6, 172, 18, 2, 68, 0, 0, [6, 34]],
  [7, 196, 20, 2, 78, 0, 0, [6, 22, 38]],
  [8, 242, 24, 2, 97, 0, 0, [6, 24, 42]],
  [9, 292, 30, 2, 116, 0, 0, [6, 26, 46]],
  [10, 346, 18, 2, 68, 2, 69, [6, 28, 50]],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(data.length + ecLen);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef === 0) continue;
    for (let j = 1; j < gen.length; j++) {
      res[i + j] ^= gfMul(gen[j], coef);
    }
  }
  return res.slice(data.length);
}

function chooseVersion(byteLen) {
  for (let v = 1; v < VERSION_SPECS.length; v++) {
    const spec = VERSION_SPECS[v];
    const dataCodewords = spec[3] * spec[4] + spec[5] * spec[6];
    const charCountBits = v >= 10 ? 16 : 8;
    const capacity = Math.floor((dataCodewords * 8 - 4 - charCountBits) / 8);
    if (byteLen <= capacity) return v;
  }
  throw new Error(`二维码内容过长（${byteLen} 字节），超过当前支持上限`);
}

function encodeDataCodewords(bytes, version) {
  const spec = VERSION_SPECS[version];
  const dataCodewords = spec[3] * spec[4] + spec[5] * spec[6];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, version >= 10 ? 16 : 8);
  for (const byte of bytes) pushBits(byte, 8);
  const maxBits = dataCodewords * 8;
  const term = Math.min(4, maxBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i + b];
    out.push(byte);
  }
  let padIdx = 0;
  while (out.length < dataCodewords) {
    out.push(padIdx % 2 === 0 ? 0xec : 0x11);
    padIdx++;
  }
  return Uint8Array.from(out);
}

function interleaveCodewords(data, version) {
  const [, , ecLen, g1Count, g1Data, g2Count, g2Data] = VERSION_SPECS[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Count; i++) {
    const block = data.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecLen));
  }
  for (let i = 0; i < g2Count; i++) {
    const block = data.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecLen));
  }
  const result = [];
  const maxData = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxData; i++) {
    for (const block of dataBlocks) if (i < block.length) result.push(block[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const ec of ecBlocks) result.push(ec[i]);
  }
  return result;
}

function formatBits(mask) {
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  const gen = 0b10100110111;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= gen << (i - 10);
  }
  return ((data << 10) | rem) ^ 0b101010000010010;
}

function versionBits(version) {
  let rem = version << 12;
  const gen = 0b1111100100101;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= gen << (i - 12);
  }
  return (version << 12) | rem;
}

function buildMatrix(codewords, version) {
  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setModule = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    grid[r][c] = dark ? 1 : 0;
    reserved[r][c] = 1;
  };

  const placeFinder = (row, col) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = row + dr;
        const c = col + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inBox && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setModule(r, c, dark);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setModule(6, i, i % 2 === 0);
    setModule(i, 6, i % 2 === 0);
  }

  const align = VERSION_SPECS[version][7];
  for (const r of align) {
    for (const c of align) {
      if (reserved[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setModule(r + dr, c + dc, dark);
        }
      }
    }
  }

  setModule(size - 8, 8, true);

  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }

  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = i % 3;
      setModule(size - 11 + b, a, dark);
      setModule(a, size - 11 + b, dark);
    }
  }

  const bitStream = [];
  for (const byte of codewords) {
    for (let b = 7; b >= 0; b--) bitStream.push((byte >>> b) & 1);
  }
  let bitIdx = 0;
  let dir = -1;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const row = dir === -1 ? size - 1 - i : i;
      for (let cOffset = 0; cOffset < 2; cOffset++) {
        const c = col - cOffset;
        if (reserved[row][c]) continue;
        const bit = bitIdx < bitStream.length ? bitStream[bitIdx++] : 0;
        grid[row][c] = bit;
      }
    }
    dir = -dir;
  }

  return { size, grid, reserved };
}

function applyMask(base, mask) {
  const { size, grid, reserved } = base;
  const masked = grid.map((row) => new Int8Array(row));
  const cond = (r, c) => {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  };
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!reserved[r][c] && cond(r, c)) masked[r][c] ^= 1;
    }
  }

  const fmt = formatBits(mask);
  for (let i = 0; i <= 5; i++) masked[8][i] = (fmt >>> (14 - i)) & 1;
  masked[8][7] = (fmt >>> 8) & 1;
  masked[8][8] = (fmt >>> 7) & 1;
  masked[7][8] = (fmt >>> 6) & 1;
  for (let i = 0; i <= 5; i++) masked[5 - i][8] = (fmt >>> i) & 1;
  for (let i = 0; i <= 7; i++) masked[8][size - 1 - i] = (fmt >>> i) & 1;
  for (let i = 0; i <= 6; i++) masked[size - 1 - i][8] = (fmt >>> (14 - i)) & 1;

  return masked;
}

function penaltyScore(mat) {
  const size = mat.length;
  let score = 0;

  for (let r = 0; r < size; r++) {
    let runColor = mat[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (mat[r][c] === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = mat[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = mat[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (mat[r][c] === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = mat[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = mat[r][c];
      if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) score += 3;
    }
  }

  const matchFinder = (arr) => {
    let hits = 0;
    for (let i = 0; i <= arr.length - 11; i++) {
      if (
        arr[i] === 1 && arr[i + 1] === 0 && arr[i + 2] === 1 && arr[i + 3] === 1 && arr[i + 4] === 1 &&
        arr[i + 5] === 0 && arr[i + 6] === 1 && arr[i + 7] === 0 && arr[i + 8] === 0 && arr[i + 9] === 0 && arr[i + 10] === 0
      ) hits++;
      if (
        arr[i] === 0 && arr[i + 1] === 0 && arr[i + 2] === 0 && arr[i + 3] === 0 && arr[i + 4] === 1 &&
        arr[i + 5] === 0 && arr[i + 6] === 1 && arr[i + 7] === 1 && arr[i + 8] === 1 && arr[i + 9] === 0 && arr[i + 10] === 1
      ) hits++;
    }
    return hits * 40;
  };
  for (let r = 0; r < size; r++) score += matchFinder(mat[r]);
  for (let c = 0; c < size; c++) {
    const col = new Int8Array(size);
    for (let r = 0; r < size; r++) col[r] = mat[r][c];
    score += matchFinder(col);
  }

  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (mat[r][c] === 1) dark++;
  const pct = (dark * 100) / (size * size);
  const k = Math.min(Math.abs(Math.floor(pct / 5) * 5 - 50), Math.abs(Math.ceil(pct / 5) * 5 - 50));
  score += Math.floor(k / 5) * 10;

  return score;
}

/** 编码文本为二维码布尔矩阵（true 为深色模块）。 */
export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text), "utf8");
  const version = chooseVersion(bytes.length);
  const data = encodeDataCodewords(bytes, version);
  const interleaved = interleaveCodewords(data, version);
  const base = buildMatrix(interleaved, version);

  let bestMatrix = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(base, mask);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMatrix = candidate;
    }
  }
  return {
    version,
    size: base.size,
    modules: bestMatrix.map((row) => Array.from(row, (v) => v === 1)),
  };
}

/** 渲染为紧凑的 SVG 二维码。 */
export function renderQrSvg(text, { margin = 4, pixelSize = 6 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const total = size + margin * 2;
  const dim = total * pixelSize;
  const rects = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        rects.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${dim}" height="${dim}" shape-rendering="crispEdges">`,
    `<rect width="${total}" height="${total}" fill="#ffffff"/>`,
    `<path d="${rects.join("")}" fill="#111111"/>`,
    `</svg>`,
  ].join("");
}

/** 生成标准 8-bit 灰度 PNG 二维码缓冲区（纯 Node.js zlib，无外部依赖）。 */
export function renderQrPngBuffer(text, { margin = 4, pixelSize = 8 } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const dim = (size + margin * 2) * pixelSize;
  const stride = dim + 1;
  const raw = Buffer.alloc(stride * dim, 255);

  for (let y = 0; y < dim; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // PNG filter type 0 (None)
    const mr = Math.floor(y / pixelSize) - margin;
    if (mr < 0 || mr >= size) continue;
    const modRow = modules[mr];
    for (let c = 0; c < size; c++) {
      if (!modRow[c]) continue;
      const xStart = (c + margin) * pixelSize + 1;
      raw.fill(17, rowOffset + xStart, rowOffset + xStart + pixelSize);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(dim, 0);
  ihdr.writeUInt32BE(dim, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 返回可用于 Hob 卡片 img.src 的 data:image/png;base64,... 字符串。 */
export function renderQrPngDataUri(text, options) {
  return `data:image/png;base64,${renderQrPngBuffer(text, options).toString("base64")}`;
}

/** 渲染为终端 / 等宽文本半块字符二维码。 */
export function renderQrText(text, margin = 2) {
  const { size, modules } = encodeQrMatrix(text);
  const total = size + margin * 2;
  const isDark = (r, c) => {
    const rr = r - margin;
    const cc = c - margin;
    return rr >= 0 && rr < size && cc >= 0 && cc < size ? modules[rr][cc] : false;
  };
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = "";
    for (let c = 0; c < total; c++) {
      const top = isDark(r, c);
      const bottom = r + 1 < total ? isDark(r + 1, c) : false;
      if (top && bottom) line += "█";
      else if (top && !bottom) line += "▀";
      else if (!top && bottom) line += "▄";
      else line += " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}
