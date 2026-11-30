/**
 * Generate app icons (build/icon.ico / build/icon.png / build/tray.png).
 * Zero dependencies: hand-written PNG encoding (zlib) + ICO container (embedded PNG, supported on Vista+).
 * Visual design: Nexus brand blue-gradient rounded background + white N shape + node dots at both ends (node hub).
 * Output is synced to desktop/assets/ to keep the window and tray icons consistent.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'build');
const DESKTOP_ASSETS = path.join(ROOT, 'desktop', 'assets');

/* ---------- PNG encoding ---------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodePng(w, h, rgba) {
  const stride = w * 4;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- Drawing (6x supersampling, anti-aliasing) ---------- */
const SS = 6;
const hex = (s) => [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];

// Nexus brand colors: bright blue → deep blue gradient, white N, node highlight dots
const C_TOP = hex('#4f8df7');
const C_BOT = hex('#1d4ed8');
const C_WHITE = hex('#ffffff');
const C_GLINT = hex('#bfdbfe');
const C_GLINT_CORE = hex('#ffffff');

/** Squared distance from a point to a line segment */
function segDist2(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy;
  let t = len2 ? ((px - ax) * vx + (py - ay) * vy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const dx = px - (ax + vx * t);
  const dy = py - (ay + vy * t);
  return dx * dx + dy * dy;
}

function makeRenderer(size) {
  const S = size * SS;
  const buf = new Float32Array(S * S * 4);

  const blend = (x, y, rgb, a) => {
    if (a <= 0 || x < 0 || y < 0 || x >= S || y >= S) return;
    const i = (y * S + x) * 4;
    const src = a;
    const dst = buf[i + 3];
    const outA = src + dst * (1 - src);
    if (outA <= 0) return;
    for (let k = 0; k < 3; k++) {
      buf[i + k] = (rgb[k] * src + buf[i + k] * dst * (1 - src)) / outA;
    }
    buf[i + 3] = outA;
  };

  // Rounded-square background (iOS-style continuous-corner approximation)
  const radius = S * 0.225;
  const inset = S * 0.025;
  const inside = (px, py) => {
    const x0 = inset;
    const y0 = inset;
    const x1 = S - inset;
    const y1 = S - inset;
    if (px < x0 || px > x1 || py < y0 || py > y1) return false;
    const cx = Math.min(Math.max(px, x0 + radius), x1 - radius);
    const cy = Math.min(Math.max(py, y0 + radius), y1 - radius);
    return (px - cx) ** 2 + (py - cy) ** 2 <= radius ** 2;
  };

  // Background: diagonal gradient (bright blue top-left → deep blue bottom-right)
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      if (!inside(x + 0.5, y + 0.5)) continue;
      const t = Math.min(1, Math.max(0, (x + y) / (2 * S)));
      const rgb = [
        C_TOP[0] + (C_BOT[0] - C_TOP[0]) * t,
        C_TOP[1] + (C_BOT[1] - C_TOP[1]) * t,
        C_TOP[2] + (C_BOT[2] - C_TOP[2]) * t,
      ];
      blend(x, y, rgb, 1);
    }
  }

  // Inner highlight along the top edge (subtle texture)
  const hi = Math.max(1, S * 0.008);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      if (!inside(px, py)) continue;
      if (!inside(px, py + hi) && inside(px, py + hi * 2)) blend(x, y, C_WHITE, 0.18);
    }
  }

  // Letter N: left vertical stroke + diagonal + right vertical stroke
  const lw = S * 0.086; // full stroke width
  const half = lw / 2;
  const segs = [
    [0.315, 0.72, 0.315, 0.28], // left vertical stroke
    [0.315, 0.28, 0.685, 0.72], // diagonal (top-left → bottom-right)
    [0.685, 0.28, 0.685, 0.72], // right vertical stroke
  ].map((s) => s.map((v) => v * S));

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      let d2 = Infinity;
      for (const [ax, ay, bx, by] of segs) {
        const d = segDist2(px, py, ax, ay, bx, by);
        if (d < d2) d2 = d;
      }
      if (d2 <= half * half) blend(x, y, C_WHITE, 1);
    }
  }

  // Node dots at both ends of the diagonal: light-blue outer glow + white core, echoing the "node hub" concept
  const nodes = [
    { x: 0.315 * S, y: 0.28 * S },
    { x: 0.685 * S, y: 0.72 * S },
  ];
  const rOuter = S * 0.072;
  const rCore = S * 0.036;
  for (const n of nodes) {
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < S; x++) {
        const d = Math.hypot(x + 0.5 - n.x, y + 0.5 - n.y);
        if (d <= rCore) blend(x, y, C_GLINT_CORE, 1);
        else if (d <= rOuter) blend(x, y, C_GLINT, 1);
      }
    }
  }

  // Downsample to RGBA output
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const i = ((y * SS + sy) * S + (x * SS + sx)) * 4;
          const sa = buf[i + 3];
          r += buf[i];
          g += buf[i + 1];
          b += buf[i + 2];
          a += sa;
        }
      }
      const n = SS * SS;
      const o = (y * size + x) * 4;
      const aa = a / n;
      out[o] = aa > 0 ? Math.round(r / n) : 0;
      out[o + 1] = aa > 0 ? Math.round(g / n) : 0;
      out[o + 2] = aa > 0 ? Math.round(b / n) : 0;
      out[o + 3] = Math.round(aa * 255);
    }
  }
  return out;
}

/* ---------- ICO container ---------- */
function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);
  let offset = 6 + entries.length * 16;
  const dir = [];
  for (const e of entries) {
    const b = Buffer.alloc(16);
    b[0] = e.size >= 256 ? 0 : e.size;
    b[1] = e.size >= 256 ? 0 : e.size;
    b[2] = 0;
    b[3] = 0;
    b.writeUInt16LE(1, 4); // planes
    b.writeUInt16LE(32, 6); // bpp
    b.writeUInt32LE(e.data.length, 8);
    b.writeUInt32LE(offset, 12);
    offset += e.data.length;
    dir.push(b);
  }
  return Buffer.concat([header, ...dir, ...entries.map((e) => e.data)]);
}

/* ---------- Output ---------- */
fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(DESKTOP_ASSETS, { recursive: true });

const sizes = [16, 24, 32, 48, 64, 128, 256];
const entries = sizes.map((s) => ({ size: s, data: encodePng(s, s, makeRenderer(s)) }));
fs.writeFileSync(path.join(OUT, 'icon.ico'), encodeIco(entries));

// High-res PNG: 512×512 (window/docs), 32×32 (tray)
const png512 = encodePng(512, 512, makeRenderer(512));
fs.writeFileSync(path.join(OUT, 'icon.png'), png512);
const tray = encodePng(32, 32, makeRenderer(32));
fs.writeFileSync(path.join(OUT, 'tray.png'), tray);

// Sync to the desktop assets directory (window and tray icons)
fs.copyFileSync(path.join(OUT, 'icon.png'), path.join(DESKTOP_ASSETS, 'icon.png'));
fs.copyFileSync(path.join(OUT, 'tray.png'), path.join(DESKTOP_ASSETS, 'tray.png'));

console.log(`icon.ico  ${entries.length} 种尺寸 · ${(fs.statSync(path.join(OUT, 'icon.ico')).size / 1024).toFixed(1)} KB`);
console.log(`icon.png  512x512 · ${(png512.length / 1024).toFixed(1)} KB`);
console.log(`tray.png  32x32 · ${(tray.length / 1024).toFixed(1)} KB`);
console.log(`已同步到 desktop/assets/`);
