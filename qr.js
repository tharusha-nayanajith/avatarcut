"use strict";
var AvatarCutQR = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // src/remotion/qr.ts
  var qr_exports = {};
  __export(qr_exports, {
    qrMatrix: () => qrMatrix
  });
  var M_TABLE = {
    1: [16, 10, 1],
    2: [28, 16, 1],
    3: [44, 26, 1],
    4: [32, 18, 2],
    5: [43, 24, 2],
    6: [27, 16, 4]
  };
  var ALIGN = { 2: 18, 3: 22, 4: 26, 5: 30, 6: 34 };
  var EXP = new Array(512);
  var LOG = new Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 256) x ^= 285;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  var gmul = (a, b) => a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
  function rsEncode(data, ecLen) {
    let gen = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(gen.length + 1).fill(0);
      for (let j = 0; j < gen.length; j++) {
        next[j] ^= gen[j];
        next[j + 1] ^= gmul(gen[j], EXP[i]);
      }
      gen = next;
    }
    const rem = new Array(ecLen).fill(0);
    for (const d of data) {
      const f = d ^ rem[0];
      rem.shift();
      rem.push(0);
      for (let j = 0; j < ecLen; j++) rem[j] ^= gmul(gen[j + 1], f);
    }
    return rem;
  }
  function bchFormat(data5) {
    let v = data5 << 10;
    for (let i = 4; i >= 0; i--) if (v >> i + 10 & 1) v ^= 1335 << i;
    return (data5 << 10 | v) ^ 21522;
  }
  var MASKS = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => r * c % 2 + r * c % 3 === 0,
    (r, c) => (r * c % 2 + r * c % 3) % 2 === 0,
    (r, c) => ((r + c) % 2 + r * c % 3) % 2 === 0
  ];
  function penalty(m) {
    const n = m.length;
    let p = 0;
    const line = (get) => {
      let run = 1;
      for (let i = 1; i < n; i++) {
        if (get(i) === get(i - 1)) {
          run++;
          if (run === 5) p += 3;
          else if (run > 5) p++;
        } else run = 1;
      }
      const bits = Array.from({ length: n }, (_, i) => get(i) ? 1 : 0).join("");
      for (const pat of ["10111010000", "00001011101"]) {
        let at = bits.indexOf(pat);
        while (at >= 0) {
          p += 40;
          at = bits.indexOf(pat, at + 1);
        }
      }
    };
    for (let r = 0; r < n; r++) line((i) => m[r][i]);
    for (let c = 0; c < n; c++) line((i) => m[i][c]);
    for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) if (m[r][c] === m[r][c + 1] && m[r][c] === m[r + 1][c] && m[r][c] === m[r + 1][c + 1]) p += 3;
    const dark = m.reduce((s, row) => s + row.filter(Boolean).length, 0);
    p += Math.floor(Math.abs(dark * 100 / (n * n) - 50) / 5) * 10;
    return p;
  }
  function qrMatrix(text) {
    const bytes = Array.from(new TextEncoder().encode(text));
    let version = 0;
    for (let v = 1; v <= 6; v++) {
      const [d, , b] = M_TABLE[v];
      if (bytes.length <= d * b - 2) {
        version = v;
        break;
      }
    }
    if (!version) throw new Error(`text too long for the built-in QR encoder (${bytes.length} bytes, max 106)`);
    const [dPer, ePer, blocks] = M_TABLE[version];
    const dataCap = dPer * blocks;
    const bits = [];
    const push = (v, n2) => {
      for (let i = n2 - 1; i >= 0; i--) bits.push(v >> i & 1);
    };
    push(4, 4);
    push(bytes.length, 8);
    for (const b of bytes) push(b, 8);
    push(0, Math.min(4, dataCap * 8 - bits.length));
    while (bits.length % 8) bits.push(0);
    const cw = [];
    for (let i = 0; i < bits.length; i += 8) cw.push(parseInt(bits.slice(i, i + 8).join(""), 2));
    for (let pad = 236; cw.length < dataCap; pad ^= 236 ^ 17) cw.push(pad);
    const dBlocks = [];
    const eBlocks = [];
    for (let i = 0; i < blocks; i++) {
      const d = cw.slice(i * dPer, (i + 1) * dPer);
      dBlocks.push(d);
      eBlocks.push(rsEncode(d, ePer));
    }
    const all = [];
    for (let i = 0; i < dPer; i++) for (const b of dBlocks) all.push(b[i]);
    for (let i = 0; i < ePer; i++) for (const b of eBlocks) all.push(b[i]);
    const n = 17 + 4 * version;
    const mod = Array.from({ length: n }, () => new Array(n).fill(false));
    const fn = Array.from({ length: n }, () => new Array(n).fill(false));
    const set = (r, c, v) => {
      if (r < 0 || c < 0 || r >= n || c >= n) return;
      mod[r][c] = v;
      fn[r][c] = true;
    };
    const finder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++)
        for (let dc = -1; dc <= 7; dc++) {
          const ring = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
          set(r0 + dr, c0 + dc, ring !== 2 && ring !== 4);
        }
    };
    finder(0, 0);
    finder(0, n - 7);
    finder(n - 7, 0);
    for (let i = 8; i < n - 8; i++) {
      set(6, i, i % 2 === 0);
      set(i, 6, i % 2 === 0);
    }
    if (version >= 2) {
      const a = ALIGN[version];
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(a + dr, a + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
    set(n - 8, 8, true);
    for (let i = 0; i < 9; i++) {
      if (!fn[8][i]) set(8, i, false);
      if (!fn[i][8]) set(i, 8, false);
    }
    for (let i = 0; i < 8; i++) {
      if (!fn[8][n - 1 - i]) set(8, n - 1 - i, false);
      if (!fn[n - 1 - i][8]) set(n - 1 - i, 8, false);
    }
    const dataBits = [];
    for (const b of all) for (let i = 7; i >= 0; i--) dataBits.push((b >> i & 1) === 1);
    const place = (mask) => {
      const m = mod.map((row) => row.slice());
      let k = 0;
      let up = true;
      for (let c = n - 1; c > 0; c -= 2) {
        if (c === 6) c = 5;
        for (let i = 0; i < n; i++) {
          const r = up ? n - 1 - i : i;
          for (let dc = 0; dc < 2; dc++) {
            const cc = c - dc;
            if (fn[r][cc]) continue;
            const bit = k < dataBits.length ? dataBits[k++] : false;
            m[r][cc] = bit !== MASKS[mask](r, cc);
          }
        }
        up = !up;
      }
      const f = bchFormat(0 << 3 | mask);
      const fb = (i) => (f >> i & 1) === 1;
      for (let i = 0; i <= 5; i++) m[i][8] = fb(i);
      m[7][8] = fb(6);
      m[8][8] = fb(7);
      m[8][7] = fb(8);
      for (let i = 9; i < 15; i++) m[8][14 - i] = fb(i);
      for (let i = 0; i < 8; i++) m[8][n - 1 - i] = fb(i);
      for (let i = 8; i < 15; i++) m[n - 15 + i][8] = fb(i);
      m[n - 8][8] = true;
      return m;
    };
    let best = place(0);
    let bestP = penalty(best);
    for (let mk = 1; mk < 8; mk++) {
      const m = place(mk);
      const p = penalty(m);
      if (p < bestP) {
        best = m;
        bestP = p;
      }
    }
    return best;
  }
  return __toCommonJS(qr_exports);
})();
