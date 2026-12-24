/**
 * 桌面端（Tauri）免 Python 的图形验证码本地识别。
 *
 * 完整移植 scripts/ddddocr_worker.py 的算法，保证与浏览器预览模式的结果一致：
 * 1. cleanNeutralSlot：只保留中性灰色字符像素，去掉彩色干扰线，修补纵向微断缝，输出黑字白底图；
 * 2. detectOpGeometry：根据字符形态判断加号/减号（不依赖模型）；
 * 3. resizeGrayLanczos：与 PIL LANCZOS 等价的缩放到高 64；
 * 4. classifyGray：onnxruntime-web 推理 common_old.onnx，CTC 贪心解码 + 字符集过滤。
 */
import * as ort from "onnxruntime-web";

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA 像素，长度 = width * height * 4 */
  data: Uint8ClampedArray | Uint8Array;
}

export interface CaptchaOcrModel {
  session: ort.InferenceSession;
  /** 字符集（与 ddddocr 的 CharsetManager.charset 顺序一致，索引 0 为 CTC blank） */
  charset: string[];
}

interface QuantizedMatrixJson {
  scale: number;
  shape: [number, number];
  b64: string;
}

export interface DigitMlpJson {
  W1: QuantizedMatrixJson;
  b1: number[];
  W2: QuantizedMatrixJson;
  b2: number[];
}

export interface DigitMlpModel {
  W1: Float32Array;
  b1: Float32Array;
  W2: Float32Array;
  b2: Float32Array;
  hidden: number;
  classes: number;
}

interface CleanedSlot {
  /** 带白边的黑字白底灰度图（与 Python 输出的 PNG 对应） */
  gray: Uint8Array;
  grayWidth: number;
  grayHeight: number;
  /** 未加白边的前景网格，供几何判断使用 */
  grid: Uint8Array;
  width: number;
  height: number;
  ink: number;
}

const SLOT_PAD = 14;
const TARGET_HEIGHT = 64;
const DIGIT_CHARS = "0123456789";
const OP_CHARS = "+-";
const FULL_CHARS = "0123456789+-=?";

/** 双线性 RGBA 缩放：桌面端原生验证码（如 100×40）放大到与 CDP 2x 截图（200×80）一致的尺度 */
export function resizeRgbaBilinear(img: RgbaImage, dw: number, dh: number): RgbaImage {
  const sw = img.width;
  const sh = img.height;
  const out = new Uint8ClampedArray(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const sy = ((y + 0.5) * sh) / dh - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(sh - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < dw; x++) {
      const sx = ((x + 0.5) * sw) / dw - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(sw - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));
      const dst = (y * dw + x) * 4;
      for (let c = 0; c < 4; c++) {
        const v00 = img.data[(y0 * sw + x0) * 4 + c];
        const v10 = img.data[(y0 * sw + x1) * 4 + c];
        const v01 = img.data[(y1 * sw + x0) * 4 + c];
        const v11 = img.data[(y1 * sw + x1) * 4 + c];
        out[dst + c] = Math.round((v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy);
      }
    }
  }
  return { width: dw, height: dh, data: out };
}

/** 与 Python clean_neutral_slot 一致：截取 [x0,x1) × [0,y1) 区域并清洗 */
export function cleanNeutralSlot(img: RgbaImage, x0: number, x1: number, y1: number): CleanedSlot {
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1);
  const grid = new Uint8Array(w * h);
  let ink = 0;
  for (let y = 0; y < h; y++) {
    if (y >= img.height) break;
    for (let x = 0; x < w; x++) {
      const sx = x0 + x;
      if (sx >= img.width) break;
      const i = (y * img.width + sx) * 4;
      const r = img.data[i];
      const g = img.data[i + 1];
      const b = img.data[i + 2];
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      const gray = Math.trunc(0.299 * r + 0.587 * g + 0.114 * b);
      if (sat <= 24 && gray >= 75 && gray <= 195) {
        grid[y * w + x] = 1;
        ink++;
      }
    }
  }

  // 纵向 3px 微断缝修补：修复细干扰线横穿字符留下的裂口
  for (let x = 0; x < w; x++) {
    for (let y = 1; y < h - 3; y++) {
      if (grid[y * w + x] === 0 && grid[(y - 1) * w + x] === 1) {
        for (const gap of [1, 2, 3]) {
          if (grid[(y + gap) * w + x] === 1) {
            for (let k = 0; k < gap; k++) grid[(y + k) * w + x] = 1;
            break;
          }
        }
      }
    }
  }

  const grayWidth = w + SLOT_PAD * 2;
  const grayHeight = h + SLOT_PAD * 2;
  const gray = new Uint8Array(grayWidth * grayHeight).fill(255);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (grid[y * w + x]) gray[(y + SLOT_PAD) * grayWidth + x + SLOT_PAD] = 0;
    }
  }
  return { gray, grayWidth, grayHeight, grid, width: w, height: h, ink };
}

/** 与 Python detect_op_geometry 一致：通过最长纵向/横向连续像素判断 + 或 - */
export function detectOpGeometry(grid: Uint8Array, w: number, h: number): "+" | "-" | null {
  let maxVert = 0;
  for (let x = 0; x < w; x++) {
    let run = 0;
    for (let y = 0; y < h; y++) {
      if (grid[y * w + x]) {
        run++;
        if (run > maxVert) maxVert = run;
      } else {
        run = 0;
      }
    }
  }
  let maxHoriz = 0;
  for (let y = 0; y < h; y++) {
    let run = 0;
    for (let x = 0; x < w; x++) {
      if (grid[y * w + x]) {
        run++;
        if (run > maxHoriz) maxHoriz = run;
      } else {
        run = 0;
      }
    }
  }
  if (maxVert >= 10 && maxHoriz >= 10) return "+";
  if (maxHoriz >= 12 && maxVert <= 5) return "-";
  return null;
}

function lanczos3(x: number): number {
  const ax = Math.abs(x);
  if (ax >= 3) return 0;
  if (ax < 1e-12) return 1;
  const px = Math.PI * ax;
  const px3 = px / 3;
  return ((Math.sin(px) / px) * Math.sin(px3)) / px3;
}

interface ResampleCoeffs {
  starts: number[];
  weights: number[][];
}

/** 与 PIL precompute_coeffs 一致的 LANCZOS 系数 */
function precomputeCoeffs(inSize: number, outSize: number): ResampleCoeffs {
  const scale = inSize / outSize;
  const filterScale = Math.max(scale, 1);
  const support = 3 * filterScale;
  const ss = 1 / filterScale;
  const starts: number[] = [];
  const weights: number[][] = [];
  for (let xx = 0; xx < outSize; xx++) {
    const center = (xx + 0.5) * scale;
    let xmin = Math.trunc(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.trunc(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    xmax -= xmin;
    const k: number[] = [];
    let total = 0;
    for (let x = 0; x < xmax; x++) {
      const wgt = lanczos3((x + xmin - center + 0.5) * ss);
      k.push(wgt);
      total += wgt;
    }
    if (total !== 0) for (let x = 0; x < k.length; x++) k[x] /= total;
    starts.push(xmin);
    weights.push(k);
  }
  return { starts, weights };
}

function clamp8(v: number): number {
  const r = Math.round(v);
  return r < 0 ? 0 : r > 255 ? 255 : r;
}

/** 灰度图 LANCZOS 缩放：先横向、后纵向，与 PIL 的两阶段重采样一致 */
export function resizeGrayLanczos(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Uint8Array {
  const hx = precomputeCoeffs(sw, dw);
  const tmp = new Uint8Array(dw * sh);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < dw; x++) {
      const start = hx.starts[x];
      const ws = hx.weights[x];
      let s = 0;
      for (let k = 0; k < ws.length; k++) s += ws[k] * src[y * sw + start + k];
      tmp[y * dw + x] = clamp8(s);
    }
  }
  const vy = precomputeCoeffs(sh, dh);
  const out = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const start = vy.starts[y];
    const ws = vy.weights[y];
    for (let x = 0; x < dw; x++) {
      let s = 0;
      for (let k = 0; k < ws.length; k++) s += ws[k] * tmp[(start + k) * dw + x];
      out[y * dw + x] = clamp8(s);
    }
  }
  return out;
}

/** 与 ddddocr 的 _ctc_decode_indices + 字符集过滤一致 */
export function ctcDecode(indices: number[], charset: string[], allowed: string): string {
  const firstIndex = new Map<string, number>();
  charset.forEach((ch, i) => {
    if (!firstIndex.has(ch)) firstIndex.set(ch, i);
  });
  const allowedIdx = new Set<number>();
  for (const ch of allowed) {
    const idx = firstIndex.get(ch);
    if (idx !== undefined) allowedIdx.add(idx);
  }
  let out = "";
  let prev = -1;
  for (const idx of indices) {
    if (idx !== prev && idx !== 0 && allowedIdx.has(idx) && idx < charset.length) {
      out += charset[idx];
    }
    prev = idx;
  }
  return out;
}

/** 对任意灰度图做模型推理并按字符集限制进行 CTC 解码 */
async function classifyGrayImage(
  model: CaptchaOcrModel,
  gray: Uint8Array,
  width: number,
  height: number,
  allowed: string,
): Promise<string> {
  if (width <= 0 || height <= 0) return "";
  const targetWidth = Math.trunc(width * (TARGET_HEIGHT / height));
  if (targetWidth <= 0) return "";
  const resized = resizeGrayLanczos(gray, width, height, targetWidth, TARGET_HEIGHT);
  const input = new Float32Array(resized.length);
  for (let i = 0; i < resized.length; i++) input[i] = resized[i] / 255;
  const inputName = model.session.inputNames[0];
  const feeds: Record<string, ort.Tensor> = {
    [inputName]: new ort.Tensor("float32", input, [1, 1, TARGET_HEIGHT, targetWidth]),
  };
  const outputs = await model.session.run(feeds);
  const out = outputs[model.session.outputNames[0]];
  const dims = out.dims;
  const classes = dims[dims.length - 1];
  const data = out.data as Float32Array;
  const steps = Math.floor(data.length / classes);
  // 与 ddddocr.set_ranges 一致：在 blank(0) + allowed 候选索引内取 argmax，避免数字 1 被误判为 i/l 后被过滤成空
  const candidateIdx: number[] = [0];
  const seen = new Set<number>([0]);
  const firstIndex = new Map<string, number>();
  model.charset.forEach((ch, i) => {
    if (!firstIndex.has(ch)) firstIndex.set(ch, i);
  });
  for (const ch of allowed) {
    const idx = firstIndex.get(ch);
    if (idx !== undefined && idx < classes && !seen.has(idx)) {
      seen.add(idx);
      candidateIdx.push(idx);
    }
  }
  const indices: number[] = [];
  for (let t = 0; t < steps; t++) {
    const base = t * classes;
    let best = candidateIdx[0];
    let bestVal = data[base + best];
    for (let k = 1; k < candidateIdx.length; k++) {
      const c = candidateIdx[k];
      const v = data[base + c];
      if (v > bestVal) {
        bestVal = v;
        best = c;
      }
    }
    indices.push(best);
  }
  return ctcDecode(indices, model.charset, allowed);
}

/** 对清洗后的单个字符槽做模型推理，返回受字符集限制的文本 */
export async function classifySlot(model: CaptchaOcrModel, slot: CleanedSlot, allowed: string): Promise<string> {
  return classifyGrayImage(model, slot.gray, slot.grayWidth, slot.grayHeight, allowed);
}

/**
 * 识别“数字 运算符 数字”形式的验证码，返回如 `2 + 2` 的原始文本（交给 solveCaptchaMath 计算）。
 * - 桌面端原生图片往往只有 1x 尺寸（如 100×40），先等比放大到 >=200×48 再走三槽清洗切分；
 * - 若切槽未命中，则回退整图识别（与 Python ddddocr_worker.py 的 ocr_full 一致）。
 */
export async function recognizeCaptchaRgba(
  model: CaptchaOcrModel,
  img: RgbaImage,
  mlp?: DigitMlpModel,
): Promise<string> {
  if (img.width <= 0 || img.height <= 0) return "";
  let work = img;
  if (work.width < 140 || work.height < 45) {
    const scale = Math.max(200 / work.width, 48 / work.height);
    work = resizeRgbaBilinear(work, Math.round(work.width * scale), Math.round(work.height * scale));
  }
  const W = work.width;
  const H = work.height;
  // 标准招商验证码宽高比约 2.5，底部 32% 是留白/噪点；手工紧裁截图（宽高比 >3）则保留全高
  const y1 = W / H > 3.0 ? H : Math.trunc(H * 0.68);
  const left = cleanNeutralSlot(work, 0, Math.trunc(W * 0.21), y1);
  const op = cleanNeutralSlot(work, Math.trunc(W * 0.22), Math.trunc(W * 0.41), y1);
  const right = cleanNeutralSlot(work, Math.trunc(W * 0.42), Math.trunc(W * 0.61), y1);
  if (left.ink >= 25 && right.ink >= 25) {
    let leftNum = await classifySlot(model, left, DIGIT_CHARS);
    let rightNum = await classifySlot(model, right, DIGIT_CHARS);
    if (!leftNum && mlp) leftNum = classifyDigitMlp(mlp, left.grid, left.width, left.height);
    if (!rightNum && mlp) rightNum = classifyDigitMlp(mlp, right.grid, right.width, right.height);
    if (leftNum && rightNum) {
      let operator: string | null = detectOpGeometry(op.grid, op.width, op.height);
      if (!operator) {
        const rawOp = (await classifySlot(model, op, OP_CHARS)).trim();
        operator = rawOp ? rawOp.charAt(0) : "+";
      }
      return `${leftNum} ${operator} ${rightNum}`;
    }
  }

  // 回退：整图灰度识别（对齐 Python ocr_full.classification）
  const fullGray = new Uint8Array(img.width * img.height);
  for (let i = 0; i < fullGray.length; i++) {
    const p = i * 4;
    fullGray[i] = Math.round(0.299 * img.data[p] + 0.587 * img.data[p + 1] + 0.114 * img.data[p + 2]);
  }
  return (await classifyGrayImage(model, fullGray, img.width, img.height, FULL_CHARS)).trim();
}

let modelPromise: Promise<CaptchaOcrModel> | null = null;
let onnxUnavailable = false;
let digitMlpPromise: Promise<DigitMlpModel> | null = null;

function decodeQuantizedMatrix(m: QuantizedMatrixJson): Float32Array {
  const bin = atob(m.b64);
  const out = new Float32Array(bin.length);
  const scale = m.scale;
  for (let i = 0; i < bin.length; i++) {
    const u = bin.charCodeAt(i);
    const s = u >= 128 ? u - 256 : u;
    out[i] = s * scale;
  }
  return out;
}

/** 解析量化后的纯 TS 数字 MLP 权重 JSON（用于 WASM/ONNX 不可用时的零依赖回退） */
export function parseDigitMlpJson(raw: DigitMlpJson): DigitMlpModel {
  return {
    W1: decodeQuantizedMatrix(raw.W1),
    b1: Float32Array.from(raw.b1),
    W2: decodeQuantizedMatrix(raw.W2),
    b2: Float32Array.from(raw.b2),
    hidden: raw.W1.shape[1],
    classes: raw.W2.shape[1],
  };
}

/** 保留主要连通域，去除独立散点噪点 */
function filterMainComponents(grid: Uint8Array, w: number, h: number): Uint8Array {
  const vis = new Uint8Array(w * h);
  const comps: number[][] = [];
  const stack: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (!grid[idx] || vis[idx]) continue;
      vis[idx] = 1;
      stack.length = 0;
      stack.push(idx);
      const pts: number[] = [];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        pts.push(cur);
        const cy = Math.trunc(cur / w);
        const cx = cur - cy * w;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = cy + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx;
            if (nx < 0 || nx >= w) continue;
            const nidx = ny * w + nx;
            if (grid[nidx] && !vis[nidx]) {
              vis[nidx] = 1;
              stack.push(nidx);
            }
          }
        }
      }
      comps.push(pts);
    }
  }
  if (comps.length === 0) return grid;
  let maxSz = 0;
  for (const c of comps) if (c.length > maxSz) maxSz = c.length;
  const keepMin = Math.max(12, Math.trunc(maxSz * 0.2));
  const out = new Uint8Array(w * h);
  for (const c of comps) {
    if (c.length >= keepMin) {
      for (const idx of c) out[idx] = 1;
    }
  }
  return out;
}

/** 将二值前景网格裁剪并等比居中缩放到 28×28 浮点向量（支持微平移 dx） */
function normalizeGridTo28x28(grid: Uint8Array, w: number, h: number, dx = 0): Float32Array {
  const cleaned = filterMainComponents(grid, w, h);
  let x0 = w;
  let x1 = -1;
  let y0 = h;
  let y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (cleaned[y * w + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  const canvas = new Float32Array(28 * 28);
  if (x1 < x0 || y1 < y0) return canvas;
  // 若外接框被横向/斜向细干扰线异常拉宽（宽 > 高 * 0.55），裁掉首尾墨水 < 4px 的稀疏干扰线尾列
  if (x1 - x0 + 1 > (y1 - y0 + 1) * 0.55) {
    let tx0 = x0;
    let tx1 = x1;
    while (tx0 < tx1) {
      let s = 0;
      for (let y = y0; y <= y1; y++) s += cleaned[y * w + tx0];
      if (s >= 4) break;
      tx0++;
    }
    while (tx1 > tx0) {
      let s = 0;
      for (let y = y0; y <= y1; y++) s += cleaned[y * w + tx1];
      if (s >= 4) break;
      tx1--;
    }
    if (tx1 >= tx0) {
      x0 = tx0;
      x1 = tx1;
    }
    let ty0 = y0;
    let ty1 = y1;
    while (ty0 < ty1) {
      let s = 0;
      for (let x = x0; x <= x1; x++) s += cleaned[ty0 * w + x];
      if (s >= 2) break;
      ty0++;
    }
    while (ty1 > ty0) {
      let s = 0;
      for (let x = x0; x <= x1; x++) s += cleaned[ty1 * w + x];
      if (s >= 2) break;
      ty1--;
    }
    if (ty1 >= ty0) {
      y0 = ty0;
      y1 = ty1;
    }
  }
  const cw = x1 - x0 + 1;
  const ch = y1 - y0 + 1;
  const scale = 20 / Math.max(ch, cw);
  const nw = Math.max(1, Math.min(26, Math.round(cw * scale)));
  const nh = Math.max(1, Math.min(26, Math.round(ch * scale)));
  const ox = Math.max(0, Math.min(28 - nw, Math.trunc((28 - nw) / 2) + dx));
  const oy = Math.trunc((28 - nh) / 2);
  for (let y = 0; y < nh; y++) {
    const sy = ((y + 0.5) * ch) / nh - 0.5;
    const sy0 = Math.max(0, Math.min(ch - 1, Math.floor(sy)));
    const sy1 = Math.max(0, Math.min(ch - 1, sy0 + 1));
    const fy = Math.max(0, Math.min(1, sy - sy0));
    for (let x = 0; x < nw; x++) {
      const sx = ((x + 0.5) * cw) / nw - 0.5;
      const sx0 = Math.max(0, Math.min(cw - 1, Math.floor(sx)));
      const sx1 = Math.max(0, Math.min(cw - 1, sx0 + 1));
      const fx = Math.max(0, Math.min(1, sx - sx0));
      const v00 = cleaned[(y0 + sy0) * w + (x0 + sx0)];
      const v10 = cleaned[(y0 + sy0) * w + (x0 + sx1)];
      const v01 = cleaned[(y0 + sy1) * w + (x0 + sx0)];
      const v11 = cleaned[(y0 + sy1) * w + (x0 + sx1)];
      const val = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
      canvas[(oy + y) * 28 + (ox + x)] = val;
    }
  }
  return canvas;
}

/** 纯 TypeScript 数字分类（0-9），零 WASM 依赖，兼容 macOS WKWebView */
export function classifyDigitMlp(mlp: DigitMlpModel, grid: Uint8Array, w: number, h: number): string {
  const feat = normalizeGridTo28x28(grid, w, h, 0);
  const hidden = mlp.hidden;
  const classes = mlp.classes;
  const a1 = new Float32Array(hidden);
  for (let j = 0; j < hidden; j++) a1[j] = mlp.b1[j];
  for (let i = 0; i < feat.length; i++) {
    const xi = feat[i];
    if (xi === 0) continue;
    const row = i * hidden;
    for (let j = 0; j < hidden; j++) a1[j] += xi * mlp.W1[row + j];
  }
  for (let j = 0; j < hidden; j++) if (a1[j] < 0) a1[j] = 0;
  let best = 0;
  let bestVal = -Infinity;
  for (let c = 0; c < classes; c++) {
    let s = mlp.b2[c];
    for (let j = 0; j < hidden; j++) s += a1[j] * mlp.W2[j * classes + c];
    if (s > bestVal) {
      bestVal = s;
      best = c;
    }
  }
  return String(best);
}

/** 使用纯 TS MLP 分类器 + 几何运算符判断识别“数字 运算符 数字”验证码 */
export function recognizeCaptchaWithMlp(mlp: DigitMlpModel, img: RgbaImage): string {
  if (img.width <= 0 || img.height <= 0) return "";
  let work = img;
  if (work.width < 140 || work.height < 45) {
    const scale = Math.max(200 / work.width, 48 / work.height);
    work = resizeRgbaBilinear(work, Math.round(work.width * scale), Math.round(work.height * scale));
  }
  const W = work.width;
  const H = work.height;
  const y1 = W / H > 3.0 ? H : Math.trunc(H * 0.68);
  const left = cleanNeutralSlot(work, 0, Math.trunc(W * 0.21), y1);
  const op = cleanNeutralSlot(work, Math.trunc(W * 0.22), Math.trunc(W * 0.41), y1);
  const right = cleanNeutralSlot(work, Math.trunc(W * 0.42), Math.trunc(W * 0.61), y1);
  if (left.ink < 25 || right.ink < 25) return "";
  const leftNum = classifyDigitMlp(mlp, left.grid, left.width, left.height);
  const rightNum = classifyDigitMlp(mlp, right.grid, right.width, right.height);
  const operator = detectOpGeometry(op.grid, op.width, op.height) ?? "+";
  return `${leftNum} ${operator} ${rightNum}`;
}

/** 懒加载纯 TS 数字分类器权重（public/captcha-ocr/digit-mlp.json，约 100KB） */
export function loadDigitMlpModel(baseUrl = "/captcha-ocr"): Promise<DigitMlpModel> {
  if (!digitMlpPromise) {
    digitMlpPromise = (async () => {
      const res = await fetch(`${baseUrl}/digit-mlp.json`);
      if (!res.ok) throw new Error(`备用验证码模型加载失败（HTTP ${res.status}）`);
      return parseDigitMlpJson((await res.json()) as DigitMlpJson);
    })().catch((err) => {
      digitMlpPromise = null;
      throw err;
    });
  }
  return digitMlpPromise;
}

/** 懒加载 common_old.onnx 与字符集（放在 public/captcha-ocr 下随应用打包） */
export function loadCaptchaOcrModel(baseUrl = "/captcha-ocr"): Promise<CaptchaOcrModel> {
  if (!modelPromise) {
    modelPromise = (async () => {
      // 单线程 WASM：Tauri 页面未开启跨域隔离，无法使用多线程 SharedArrayBuffer
      ort.env.wasm.numThreads = 1;
      const [modelRes, charsetRes] = await Promise.all([
        fetch(`${baseUrl}/common_old.onnx`),
        fetch(`${baseUrl}/charset-old.json`),
      ]);
      if (!modelRes.ok) throw new Error(`验证码识别模型加载失败（HTTP ${modelRes.status}）`);
      if (!charsetRes.ok) throw new Error(`验证码字符集加载失败（HTTP ${charsetRes.status}）`);
      const modelBytes = new Uint8Array(await modelRes.arrayBuffer());
      const charset = (await charsetRes.json()) as string[];
      // 按 basic -> all -> disabled 顺序尝试创建会话，兼顾 macOS WKWebView 与 Windows WebView2 的 WASM 兼容性
      let session: ort.InferenceSession | null = null;
      let lastErr: unknown;
      for (const level of ["basic", "all", "disabled"] as const) {
        try {
          session = await ort.InferenceSession.create(modelBytes, {
            executionProviders: ["wasm"],
            graphOptimizationLevel: level,
          });
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      if (!session) throw lastErr ?? new Error("ONNX 推理会话创建失败");
      return { session, charset };
    })().catch((err) => {
      modelPromise = null;
      throw err;
    });
  }
  return modelPromise;
}

/** 将 base64 PNG/JPEG 解码为 RGBA 像素（依赖浏览器 canvas，桌面 WebView 可用） */
export async function decodeCaptchaImageBase64(imageBase64: string): Promise<RgbaImage> {
  const clean = imageBase64.replace(/^data:image\/[a-z]+;base64,/i, "").trim();
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const bitmap = await createImageBitmap(new Blob([bytes]));
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建画布解析验证码图片");
  ctx.drawImage(bitmap, 0, 0);
  const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  bitmap.close?.();
  return { width: pixels.width, height: pixels.height, data: pixels.data };
}

/**
 * 桌面端入口：base64 图片 → 本地识别 → 原始文本（如 `2 + 2`）。
 * 优先走 ONNX（ddddocr）；若当前 WebView 的 WASM 不支持该 ONNX 会话（如 macOS WKWebView），
 * 自动无缝回退到纯 TypeScript 轻量数字分类器（零 WASM 依赖）。
 */
export async function recognizeCaptchaOnDevice(imageBase64: string): Promise<string> {
  const image = await decodeCaptchaImageBase64(imageBase64);
  const mlp = await loadDigitMlpModel().catch(() => undefined);
  if (!onnxUnavailable) {
    try {
      const model = await loadCaptchaOcrModel();
      const raw = await recognizeCaptchaRgba(model, image, mlp);
      if (raw) return raw;
    } catch {
      onnxUnavailable = true;
    }
  }
  const fallbackMlp = mlp ?? (await loadDigitMlpModel());
  return recognizeCaptchaWithMlp(fallbackMlp, image);
}
