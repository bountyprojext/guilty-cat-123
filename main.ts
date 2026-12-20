// "I Just Got Here" — a guilty orange cat, a tipped mug, and a trail of
// coffee paw prints that tells the real story. Drawn from scratch with a
// tiny software rasterizer: no dependencies, no network, deterministic.

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const W = 1024;
const H = 1024;
const SS = 2; // supersample factor, box-downsampled for smooth edges
const SW = W * SS;
const SH = H * SS;

type RGBA = [number, number, number, number];

const buf = new Uint8ClampedArray(SW * SH * 4);

function hex(s: string, a = 255): RGBA {
  return [
    parseInt(s.slice(1, 3), 16),
    parseInt(s.slice(3, 5), 16),
    parseInt(s.slice(5, 7), 16),
    a,
  ];
}

function blend(x: number, y: number, c: RGBA): void {
  if (x < 0 || y < 0 || x >= SW || y >= SH) return;
  const i = (y * SW + x) * 4;
  const a = c[3] / 255;
  buf[i] = c[0] * a + buf[i] * (1 - a);
  buf[i + 1] = c[1] * a + buf[i + 1] * (1 - a);
  buf[i + 2] = c[2] * a + buf[i + 2] * (1 - a);
  buf[i + 3] = 255;
}

// Visit every supersampled pixel inside a 1024-space bounding box.
function scan(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  fn: (x: number, y: number) => boolean,
  c: RGBA,
): void {
  const sx0 = Math.max(0, Math.floor(x0 * SS));
  const sy0 = Math.max(0, Math.floor(y0 * SS));
  const sx1 = Math.min(SW - 1, Math.ceil(x1 * SS));
  const sy1 = Math.min(SH - 1, Math.ceil(y1 * SS));
  for (let sy = sy0; sy <= sy1; sy++) {
    const y = (sy + 0.5) / SS;
    for (let sx = sx0; sx <= sx1; sx++) {
      const x = (sx + 0.5) / SS;
      if (fn(x, y)) blend(sx, sy, c);
    }
  }
}

function rect(x: number, y: number, w: number, h: number, c: RGBA): void {
  scan(x, y, x + w, y + h, (px, py) => px >= x && px < x + w && py >= y && py < y + h, c);
}

function ellipse(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  c: RGBA,
  rot = 0,
): void {
  const cos = Math.cos(-rot);
  const sin = Math.sin(-rot);
  const ext = Math.max(rx, ry) + 2;
  scan(cx - ext, cy - ext, cx + ext, cy + ext, (px, py) => {
    const dx = px - cx;
    const dy = py - cy;
    const lx = dx * cos - dy * sin;
    const ly = dx * sin + dy * cos;
    return (lx * lx) / (rx * rx) + (ly * ly) / (ry * ry) <= 1;
  }, c);
}

// Ellipse with a chunky cartoon outline.
function outlinedEllipse(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  fill: RGBA,
  ink: RGBA,
  line = 7,
  rot = 0,
): void {
  ellipse(cx, cy, rx + line, ry + line, ink, rot);
  ellipse(cx, cy, rx, ry, fill, rot);
}

type Pt = [number, number];

function polygon(pts: Pt[], c: RGBA): void {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y);
    x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  scan(x0, y0, x1, y1, (px, py) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      if (
        yi > py !== yj > py &&
        px < ((xj - xi) * (py - yi)) / (yj - yi) + xi
      ) {
        inside = !inside;
      }
    }
    return inside;
  }, c);
}

function capsule(a: Pt, b: Pt, r: number, c: RGBA): void {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy || 1;
  scan(
    Math.min(a[0], b[0]) - r - 2,
    Math.min(a[1], b[1]) - r - 2,
    Math.max(a[0], b[0]) + r + 2,
    Math.max(a[1], b[1]) + r + 2,
    (px, py) => {
      let t = ((px - a[0]) * dx + (py - a[1]) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      const ex = a[0] + t * dx - px;
      const ey = a[1] + t * dy - py;
      return ex * ex + ey * ey <= r * r;
    },
    c,
  );
}

function polyline(pts: Pt[], r: number, c: RGBA): void {
  for (let i = 0; i + 1 < pts.length; i++) capsule(pts[i], pts[i + 1], r, c);
}

function arc(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  from: number,
  to: number,
  r: number,
  c: RGBA,
): void {
  const pts: Pt[] = [];
  const steps = 48;
  for (let i = 0; i <= steps; i++) {
    const t = from + ((to - from) * i) / steps;
    pts.push([cx + Math.cos(t) * rx, cy + Math.sin(t) * ry]);
  }
  polyline(pts, r, c);
}

// ---- PNG encoding (zlib + CRC32, nothing external) ----

const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let v = n;
  for (let k = 0; k < 8; k++) v = v & 1 ? 0xedb88320 ^ (v >>> 1) : v >>> 1;
  crcTable[n] = v;
}

function crc32(data: Buffer): number {
  let v = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    v = crcTable[(v ^ data[i]) & 0xff] ^ (v >>> 8);
  }
  return (v ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(): Buffer {
  // Box-downsample the supersampled buffer to 1024x1024.
  const raw = Buffer.alloc(H * (1 + W * 4));
  for (let y = 0; y < H; y++) {
    const row = y * (1 + W * 4);
    raw[row] = 0; // filter: none
    for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const i = ((y * SS + dy) * SW + x * SS + dx) * 4;
          r += buf[i]; g += buf[i + 1]; b += buf[i + 2];
        }
      }
      const o = row + 1 + x * 4;
      const n = SS * SS;
      raw[o] = Math.round(r / n);
      raw[o + 1] = Math.round(g / n);
      raw[o + 2] = Math.round(b / n);
      raw[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---- Palette ----
const INK = hex("#38220f");
const WALL = hex("#a9d6c8");
const WALL_D = hex("#8fc4b2");
const FLOOR = hex("#d69c5f");
const FLOOR_D = hex("#b97f42");
const CAT = hex("#f69c3d");
const CAT_D = hex("#d96f1e");
const CREAM = hex("#fff1dc");
const PINK = hex("#f28ba8");
const MUG = hex("#e04a3a");
const MUG_D = hex("#b93327");
const COFFEE = hex("#5b3317");
const SPILL = hex("#6f421f");
const SPILL_HI = hex("#a06a38");
const PAPER = hex("#fff7e8");
const SWEAT = hex("#7fc4e8");

// ---- Tiny 5x7 block font for the caption ----
const GLYPHS: Record<string, string[]> = {
  I: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "#####"],
  J: ["..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."],
  U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  G: [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".###."],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  ".": [".....", ".....", ".....", ".....", ".....", ".##..", ".##.."],
  " ": [".....", ".....", ".....", ".....", ".....", ".....", "....."],
};

function caption(text: string, cy: number): void {
  const step = 9;
  const block = 10.5;
  const advance = 6 * step;
  const total = text.length * advance - step;
  let x = (W - total) / 2;
  const top = cy - (7 * step) / 2;
  for (const ch of text) {
    const glyph = GLYPHS[ch] ?? GLYPHS[" "];
    const ink = ch === "." ? MUG : INK;
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (glyph[row][col] === "#") {
          rect(x + col * step, top + row * step, block, block, ink);
        }
      }
    }
    x += advance;
  }
}

// A coffee paw print: one pad plus three toes, tilted by `rot`.
function pawPrint(cx: number, cy: number, s: number, rot: number): void {
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const place = (lx: number, ly: number): Pt => [
    cx + lx * cos - ly * sin,
    cy + lx * sin + ly * cos,
  ];
  const pad = place(0, 8 * s);
  ellipse(pad[0], pad[1], 17 * s, 13 * s, COFFEE, rot);
  for (const [lx, ly] of [[-19, -8], [0, -15], [19, -8]] as Pt[]) {
    const toe = place(lx * s, ly * s);
    ellipse(toe[0], toe[1], 7.5 * s, 10 * s, COFFEE, rot);
  }
}

function drawScene(): void {
  // Kitchen wall and wooden floor, kept calm so the cat pops.
  rect(0, 0, W, 648, WALL);
  rect(0, 648, W, 252, FLOOR);
  rect(0, 640, W, 10, WALL_D);
  for (const y of [700, 758, 816, 868]) rect(0, y, W, 5, FLOOR_D);
  for (const [x, y] of [[150, 700], [620, 700], [380, 758], [860, 758], [180, 816], [700, 816]] as Pt[]) {
    rect(x, y, 5, 54, FLOOR_D);
  }
  // Soft daylight blobs on the wall.
  ellipse(120, 130, 150, 105, hex("#bfe3d6"));
  ellipse(915, 105, 130, 90, hex("#bfe3d6"));
  // A small crooked picture frame, knocked askew by the commotion.
  polygon([[838, 210], [968, 188], [982, 300], [852, 322]], INK);
  polygon([[850, 222], [958, 203], [969, 289], [861, 308]], PAPER);
  ellipse(910, 252, 26, 20, MUG, -0.15);
  capsule([888, 272], [934, 264], 5, COFFEE);

  // Ground shadows.
  ellipse(400, 872, 290, 34, hex("#000000", 46));
  ellipse(820, 852, 185, 28, hex("#000000", 46));

  // Tail curling out to the right along the floor, striped.
  polyline([[600, 810], [700, 852], [640, 884], [545, 880]], 34, INK);
  polyline([[600, 810], [700, 852], [640, 884], [545, 880]], 25, CAT);
  for (const [x, y] of [[668, 838], [628, 866], [578, 880]] as Pt[]) {
    capsule([x - 8, y - 18], [x + 6, y + 16], 8, CAT_D);
  }

  // Sitting body with a cream belly.
  outlinedEllipse(400, 690, 252, 192, CAT, INK, 8);
  ellipse(400, 735, 138, 128, CREAM);
  for (const [x, y] of [[205, 640], [198, 700], [595, 640], [602, 700]] as Pt[]) {
    capsule([x, y], [x + (x < 400 ? 42 : -42), y + 10], 10, CAT_D);
  }

  // Hind feet planted in front.
  outlinedEllipse(252, 862, 82, 34, CAT, INK, 7, -0.06);
  outlinedEllipse(548, 862, 82, 34, CAT, INK, 7, 0.06);
  for (const fx of [222, 252, 282, 518, 548, 578]) {
    capsule([fx, 838], [fx, 862], 4, INK);
  }

  // Raised front legs: the universal "wasn't me" surrender.
  capsule([228, 648], [142, 548], 54, INK);
  capsule([228, 648], [142, 548], 44, CAT);
  capsule([572, 648], [664, 548], 54, INK);
  capsule([572, 648], [664, 548], 44, CAT);
  outlinedEllipse(128, 512, 60, 70, CAT, INK, 7, -0.18);
  outlinedEllipse(682, 512, 60, 70, CAT, INK, 7, 0.18);
  // Toe beans on both raised paws.
  for (const [px, py] of [[128, 512], [682, 512]] as Pt[]) {
    ellipse(px, py + 16, 24, 18, PINK);
    for (const dx of [-30, 0, 30]) ellipse(px + dx, py - 26, 11, 14, PINK);
  }
  // But the right paw is still dripping coffee.
  ellipse(706, 552, 26, 20, SPILL, 0.5);
  ellipse(724, 582, 10, 16, SPILL);
  ellipse(700, 606, 7, 11, SPILL);

  // Airplane ears, flattened sideways in pure guilt.
  polygon([[232, 292], [58, 368], [196, 446]], INK);
  polygon([[224, 308], [88, 368], [200, 428]], CAT);
  polygon([[196, 340], [122, 370], [196, 404]], PINK);
  polygon([[568, 292], [742, 368], [604, 446]], INK);
  polygon([[576, 308], [712, 368], [600, 428]], CAT);
  polygon([[604, 340], [678, 370], [604, 404]], PINK);

  // The big guilty head.
  outlinedEllipse(400, 368, 232, 208, CAT, INK, 8);
  // Forehead and cheek tabby stripes.
  for (const [x, y0, y1] of [[338, 182, 232], [400, 168, 224], [462, 182, 232]] as [number, number, number][]) {
    capsule([x, y0], [x, y1], 10, CAT_D);
  }
  for (const s of [-1, 1]) {
    capsule([400 + s * 196, 398], [400 + s * 146, 410], 9, CAT_D);
    capsule([400 + s * 190, 448], [400 + s * 144, 452], 9, CAT_D);
  }

  // Eyes glancing hard away from the mug (to the viewer's left).
  for (const ex of [318, 482]) {
    outlinedEllipse(ex, 378, 54, 60, hex("#ffffff"), INK, 6);
    ellipse(ex - 22, 384, 27, 32, hex("#7a4a12"));
    ellipse(ex - 25, 386, 15, 20, INK);
    ellipse(ex - 31, 372, 7, 9, hex("#ffffff"));
    // Heavy lowered lid.
    polygon(
      [[ex - 58, 344], [ex + 58, 332], [ex + 52, 362], [ex - 50, 372]],
      CAT,
    );
    capsule([ex - 54, 352], [ex + 54, 340], 6, INK);
  }
  // Guilty brows: inner ends hoisted high.
  capsule([258, 306], [368, 268], 11, INK);
  capsule([542, 306], [432, 268], 11, INK);

  // Muzzle, nose, and a small crooked grimace.
  ellipse(400, 482, 108, 70, CREAM);
  polygon([[374, 448], [426, 448], [400, 478]], INK);
  polygon([[382, 452], [418, 452], [400, 472]], PINK);
  polyline([[400, 478], [400, 494], [376, 506], [356, 498]], 6, INK);
  polyline([[400, 494], [428, 504], [450, 494]], 6, INK);
  // Drooping whiskers.
  for (const s of [-1, 1]) {
    capsule([400 + s * 78, 472], [400 + s * 196, 452], 4, INK);
    capsule([400 + s * 82, 496], [400 + s * 200, 502], 4, INK);
    capsule([400 + s * 74, 518], [400 + s * 178, 546], 4, INK);
  }
  // One nervous sweat drop flying off.
  polygon([[664, 196], [638, 252], [690, 252]], INK);
  ellipse(664, 258, 27, 30, INK);
  polygon([[664, 208], [646, 250], [682, 250]], SWEAT);
  ellipse(664, 258, 20, 23, SWEAT);
  ellipse(656, 250, 6, 9, hex("#ffffff"));

  // ---- The crime scene: tipped mug, spill, steam ----
  // Spill first, spreading from the mug mouth toward the cat. Kept clear
  // of the front floor strip so the paw-print trail stays readable.
  ellipse(706, 832, 112, 36, SPILL);
  ellipse(636, 852, 72, 25, SPILL);
  ellipse(788, 822, 88, 31, SPILL);
  capsule([742, 792], [688, 828], 19, SPILL);
  arc(682, 836, 64, 17, 0.25, 2.4, 6, SPILL_HI);
  ellipse(566, 840, 18, 8, SPILL);
  ellipse(848, 856, 24, 10, SPILL);

  // Mug handle: a half-ring rooted in the top edge of the tipped body.
  arc(858, 690, 50, 56, Math.PI, Math.PI * 2, 21, INK);
  arc(858, 690, 50, 56, Math.PI, Math.PI * 2, 12, MUG);

  // Mug body lying on its side, mouth facing the cat.
  polygon([[748, 668], [902, 682], [918, 812], [756, 826]], INK);
  polygon([[756, 680], [894, 693], [908, 801], [764, 814]], MUG);
  polygon([[806, 686], [842, 689], [852, 806], [818, 810]], PAPER);
  outlinedEllipse(912, 747, 24, 64, MUG_D, INK, 6, 0.05);
  // Coffee-bean emblem on the mug.
  ellipse(874, 748, 17, 24, COFFEE, 0.5);
  arc(874, 748, 9, 20, -1.2, 1.9, 4, PAPER);
  // Open mouth with the last of the coffee inside.
  outlinedEllipse(752, 747, 40, 80, PAPER, INK, 7, 0.04);
  ellipse(756, 756, 29, 64, COFFEE, 0.04);
  ellipse(748, 716, 12, 22, SPILL_HI, 0.04);

  // Steam curls rising off the fresh spill: smooth sine wisps.
  for (const [x, y] of [[712, 636], [788, 606]] as Pt[]) {
    const wisp: Pt[] = [];
    for (let i = 0; i <= 24; i++) {
      const t = i / 24;
      wisp.push([x + Math.sin(t * Math.PI * 2.2) * 15, y + 72 - t * 104]);
    }
    polyline(wisp, 8, hex("#ffffff", 205));
  }

  // The evidence: dark coffee paw prints marching across the bare floor
  // from the edge of the spill straight to the cat's right foot.
  pawPrint(782, 884, 0.88, -0.55);
  pawPrint(708, 890, 0.94, -0.95);
  pawPrint(642, 886, 0.98, -0.45);

  // Caption band.
  rect(0, 912, W, 112, PAPER);
  rect(0, 912, W, 8, INK);
  caption("I JUST GOT HERE.", 970);
}

drawScene();

const out = process.env.OUTPUT ?? process.argv[2] ?? "/output/entry.png";
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, encodePng());
console.log(`wrote ${out}`);
