import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { createWorker, PSM, type Worker } from "tesseract.js";

let workerPromise: Promise<Worker> | null = null;

interface DdddWorkerClient {
  recognize(imageBase64: string): Promise<string>;
}

let ddddClientPromise: Promise<DdddWorkerClient | null> | null = null;

function createDdddWorkerClient(): Promise<DdddWorkerClient | null> {
  if (ddddClientPromise) return ddddClientPromise;
  ddddClientPromise = new Promise<DdddWorkerClient | null>((resolve) => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const scriptPath = path.join(dir, "ddddocr_worker.py");
    if (!fs.existsSync(scriptPath)) {
      resolve(null);
      return;
    }

    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn("python", [scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }

    const rl = readline.createInterface({ input: proc.stdout });
    let ready = false;
    let queue: Promise<unknown> = Promise.resolve();
    let pending:
      | { resolve: (val: string) => void; reject: (err: Error) => void }
      | null = null;

    const cleanup = () => {
      ddddClientPromise = null;
      if (pending) {
        pending.reject(new Error("ddddocr worker 已退出"));
        pending = null;
      }
      if (!ready) {
        ready = true;
        resolve(null);
      }
    };

    const startupTimer = setTimeout(() => {
      if (!ready) {
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
        cleanup();
      }
    }, 15_000);

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as {
          ready?: boolean;
          ok?: boolean;
          rawText?: string;
          error?: string;
        };
        if (!ready && msg.ready) {
          ready = true;
          clearTimeout(startupTimer);
          const client: DdddWorkerClient = {
            recognize(imageBase64: string) {
              const run = queue.then(
                () =>
                  new Promise<string>((res, rej) => {
                    pending = { resolve: res, reject: rej };
                    try {
                      proc.stdin.write(`${JSON.stringify({ imageBase64 })}\n`);
                    } catch (err) {
                      pending = null;
                      rej(err instanceof Error ? err : new Error(String(err)));
                    }
                  }),
              );
              queue = run.catch(() => {});
              return run;
            },
          };
          resolve(client);
          return;
        }
        if (pending) {
          const cur = pending;
          pending = null;
          if (msg.ok) cur.resolve(msg.rawText ?? "");
          else cur.reject(new Error(msg.error || "ddddocr 识别失败"));
        }
      } catch {
        /* 忽略非 JSON 输出 */
      }
    });

    proc.on("error", () => {
      clearTimeout(startupTimer);
      cleanup();
    });
    proc.on("exit", () => {
      clearTimeout(startupTimer);
      cleanup();
    });
  });
  return ddddClientPromise;
}

async function getOcrWorker(): Promise<Worker> {
  if (!workerPromise) {
    workerPromise = (async () => {
      const worker = await createWorker("eng", 1, {
        cachePath: path.join(os.tmpdir(), "t-calculator-tess-cache"),
      });
      await worker.setParameters({
        tessedit_char_whitelist: "0123456789+-*/=?xX",
        tessedit_pageseg_mode: PSM.SINGLE_LINE,
      });
      return worker;
    })();
  }
  return workerPromise;
}

interface DecodedBinaryCaptcha {
  w: number;
  h: number;
  /** 中性灰字符像素（过滤彩色干扰线与纯黑噪点）并修补纵向微断缝的二值图 */
  neutralBin: Uint8Array;
  /** 通用亮度二值图（兼容非中性灰配色验证码） */
  grayBin: Uint8Array;
}

/** 纵向 3px 内微断缝修补：修复彩色细干扰线横穿字符竖笔画后留下的微小裂口。 */
function repairVerticalMicroGaps(w: number, h: number, bin: Uint8Array): Uint8Array {
  const fixed = new Uint8Array(bin);
  for (let x = 0; x < w; x++) {
    for (let y = 1; y < h - 3; y++) {
      if (bin[y * w + x] === 255 && bin[(y - 1) * w + x] === 0) {
        for (let g = 1; g <= 3; g++) {
          if (bin[(y + g) * w + x] === 0) {
            for (let k = 0; k < g; k++) fixed[(y + k) * w + x] = 0;
            break;
          }
        }
      }
    }
  }
  return fixed;
}

function decodePngToBinary(buf: Buffer): DecodedBinaryCaptcha | null {
  if (
    buf.length < 33 ||
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47
  ) {
    return null;
  }
  let pos = 8;
  let w = 0;
  let h = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR" && data.length >= 10) {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (!w || !h || !idatChunks.length) return null;
  const bpp =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (!bpp) return null;

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = w * bpp;
  const recon = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    const outStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? recon[outStart + x - bpp] : 0;
      const b = y > 0 ? recon[outStart - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[outStart - stride + x - bpp] : 0;
      let v = raw[rowStart + x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      recon[outStart + x] = v;
    }
  }

  const rawNeutral = new Uint8Array(w * h).fill(255);
  const grayBin = new Uint8Array(w * h).fill(255);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * bpp;
      const r = recon[i];
      const g = bpp >= 3 ? recon[i + 1] : r;
      const bl = bpp >= 3 ? recon[i + 2] : r;
      const sat = Math.max(r, g, bl) - Math.min(r, g, bl);
      const gray = Math.round(0.299 * r + 0.587 * g + 0.114 * bl);
      // 招商算术验证码字符为低饱和中灰（允许淡色干扰线晕染 sat <= 24），高饱和彩色干扰线与深黑噪点直接剔除
      if (sat <= 24 && gray >= 75 && gray <= 195) {
        rawNeutral[y * w + x] = 0;
      }
      if (gray < 215) {
        grayBin[y * w + x] = 0;
      }
    }
  }
  const neutralBin = repairVerticalMicroGaps(w, h, rawNeutral);
  return { w, h, neutralBin, grayBin };
}

interface CroppedComponent {
  bmp: Buffer;
  pixels: number[];
  cw: number;
  ch: number;
  bw: number;
  bh: number;
}

/**
 * 提取指定槽位内的有效前景像素并按紧致边界裁剪输出黑白 BMP：
 * - keepAllLarge=true（用于已过滤彩色干扰线的 neutralBin）：保留全部面积 >= 12 的连通块，避免字符被干扰线横穿切段后丢失一半；
 * - keepAllLarge=false（用于普通 grayBin 回退）：仅保留面积最大的连通块。
 */
function cropSlotToBmp(
  w: number,
  bin: Uint8Array,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  keepAllLarge: boolean,
  pad = 24,
): CroppedComponent {
  const cw = Math.max(1, x1 - x0);
  const ch = Math.max(1, y1 - y0);
  const vis = new Uint8Array(cw * ch);
  let best: number[] = [];
  const merged: number[] = [];

  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const idx = y * cw + x;
      if (vis[idx] || bin[(y0 + y) * w + (x0 + x)] !== 0) continue;
      const stack = [idx];
      const comp: number[] = [];
      vis[idx] = 1;
      while (stack.length) {
        const cur = stack.pop()!;
        comp.push(cur);
        const cx = cur % cw;
        const cy = (cur / cw) | 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx >= 0 && nx < cw && ny >= 0 && ny < ch) {
              const ni = ny * cw + nx;
              if (!vis[ni] && bin[(y0 + ny) * w + (x0 + nx)] === 0) {
                vis[ni] = 1;
                stack.push(ni);
              }
            }
          }
        }
      }
      if (comp.length > best.length) {
        best = comp;
      }
      if (keepAllLarge && comp.length >= 12) {
        for (const p of comp) merged.push(p);
      }
    }
  }

  const chosen = keepAllLarge && merged.length ? merged : best;
  if (!chosen.length) {
    return { bmp: Buffer.alloc(0), pixels: [], cw, ch, bw: 0, bh: 0 };
  }

  let minX = cw;
  let maxX = 0;
  let minY = ch;
  let maxY = 0;
  for (const cur of chosen) {
    const cx = cur % cw;
    const cy = (cur / cw) | 0;
    if (cx < minX) minX = cx;
    if (cx > maxX) maxX = cx;
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
  }

  const bw = Math.max(1, maxX - minX + 1);
  const bh = Math.max(1, maxY - minY + 1);
  const nw = bw + pad * 2;
  const nh = bh + pad * 2;
  const rowSize = Math.ceil((nw * 3) / 4) * 4;
  const imgSize = rowSize * nh;
  const bmp = Buffer.alloc(54 + imgSize, 255);
  bmp.write("BM", 0);
  bmp.writeUInt32LE(54 + imgSize, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(nw, 18);
  bmp.writeInt32LE(nh, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(imgSize, 34);

  for (const cur of chosen) {
    const cx = (cur % cw) - minX;
    const cy = ((cur / cw) | 0) - minY;
    const dy = nh - 1 - (cy + pad);
    const dx = cx + pad;
    const off = 54 + dy * rowSize + dx * 3;
    bmp[off] = 0;
    bmp[off + 1] = 0;
    bmp[off + 2] = 0;
  }
  return { bmp, pixels: chosen, cw, ch, bw, bh };
}

/**
 * 基于几何笔画特征判定运算符槽位（抗斜干扰线粘连）：
 * - "+"：存在贯穿中部的正竖线（连续黑像素 >= 15px）和正横线（连续黑像素 >= 12px）；
 * - "-"：仅存在正横线（>= 12px），无明显正竖线（<= 7px）；
 * - 其余（如 "×" / "÷"）返回 null，交由 OCR 判定。
 */
function detectOperatorByGeometry(
  cw: number,
  ch: number,
  pixels: number[],
): "+" | "-" | null {
  if (!pixels.length) return null;
  const grid = new Uint8Array(cw * ch);
  for (const idx of pixels) grid[idx] = 1;

  let maxVert = 0;
  for (let x = 0; x < cw; x++) {
    let run = 0;
    for (let y = 0; y < ch; y++) {
      if (grid[y * cw + x]) {
        run++;
        if (run > maxVert) maxVert = run;
      } else {
        run = 0;
      }
    }
  }

  let maxHoriz = 0;
  for (let y = 0; y < ch; y++) {
    let run = 0;
    for (let x = 0; x < cw; x++) {
      if (grid[y * cw + x]) {
        run++;
        if (run > maxHoriz) maxHoriz = run;
      } else {
        run = 0;
      }
    }
  }

  if (maxVert >= 15 && maxHoriz >= 12) return "+";
  if (maxHoriz >= 12 && maxVert <= 7) return "-";
  return null;
}

/** 单数字识别：依次尝试多 PSM，若仍被拒识且外接框为窄长竖条（宽 <= 19、高 >= 34）则几何兜底为 "1"。 */
async function recognizeSingleDigit(worker: Worker, crop: CroppedComponent): Promise<string> {
  if (!crop.bmp.length) return "";
  for (const psm of [PSM.SINGLE_CHAR, PSM.SINGLE_WORD, PSM.SINGLE_LINE, PSM.RAW_LINE]) {
    await worker.setParameters({
      tessedit_char_whitelist: "0123456789",
      tessedit_pageseg_mode: psm,
    });
    const res = await worker.recognize(crop.bmp);
    const digits = (res.data.text || "").replace(/\D/g, "");
    if (digits) return digits[0];
  }
  if (crop.bw > 0 && crop.bw <= 19 && crop.bh >= 34 && crop.bh / crop.bw >= 2.1) {
    return "1";
  }
  return "";
}

async function recognizeSlotsFromBinary(
  worker: Worker,
  w: number,
  h: number,
  bin: Uint8Array,
  keepAllLarge: boolean,
): Promise<string> {
  const yEnd = Math.round(h * 0.68);
  const leftCrop = cropSlotToBmp(w, bin, 0, Math.round(w * 0.21), 0, yEnd, keepAllLarge);
  const opCrop = cropSlotToBmp(
    w,
    bin,
    Math.round(w * 0.22),
    Math.round(w * 0.41),
    0,
    yEnd,
    keepAllLarge,
  );
  const rightCrop = cropSlotToBmp(
    w,
    bin,
    Math.round(w * 0.42),
    Math.round(w * 0.61),
    0,
    yEnd,
    keepAllLarge,
  );

  if (leftCrop.pixels.length < 25 || rightCrop.pixels.length < 25) {
    return "";
  }

  const leftNum = await recognizeSingleDigit(worker, leftCrop);
  const rightNum = await recognizeSingleDigit(worker, rightCrop);
  if (!leftNum || !rightNum) return "";

  let op: string | null = detectOperatorByGeometry(opCrop.cw, opCrop.ch, opCrop.pixels);
  if (!op && opCrop.bmp.length) {
    await worker.setParameters({
      tessedit_char_whitelist: "+-*/xX",
      tessedit_pageseg_mode: PSM.SINGLE_CHAR,
    });
    const opRes = await worker.recognize(opCrop.bmp);
    const rawOp = (opRes.data.text || "").replace(/\s+/g, "");
    op = rawOp[0] || "+";
  }

  return `${leftNum} ${op || "+"} ${rightNum}`;
}

/**
 * 免 API Key 本地离线图形验证码识别（基于 tesseract.js）：
 * 1. 优先用 RGB 中性灰过滤直接消除彩色干扰线（蓝/红/绿/紫）和纯黑噪点，并修补纵向 3px 微断缝；
 * 2. 针对招商算术验证码按 3 槽位合并有效连通块并紧致裁剪，左右数字采用多 PSM + 窄条 "1" 兜底；
 * 3. 中间运算符优先用几何笔画特征（抗干扰线粘连）判定；
 * 4. 若非招商中性灰配色，自动回退普通亮度二值槽位及原图整行识别。
 */
export async function recognizeCaptchaLocal(imageBase64: string): Promise<string> {
  const cleaned = imageBase64.replace(/^data:image\/\w+;base64,/i, "").trim();
  if (!cleaned) {
    throw new Error("验证码图片内容为空");
  }

  // 优先走本机免费离线 ddddocr ONNX 专用验证码引擎（常驻进程 ~25ms/张，抗干扰线极强）
  try {
    const dddd = await createDdddWorkerClient();
    if (dddd) {
      const text = (await dddd.recognize(cleaned)).trim();
      if (text) return text;
    }
  } catch {
    /* 若 ddddocr 不可用或异常，自动无缝回退 tesseract.js */
  }

  const buffer = Buffer.from(cleaned, "base64");
  const worker = await getOcrWorker();

  const decoded = decodePngToBinary(buffer);
  if (decoded && decoded.w >= 140 && decoded.h >= 45) {
    const neutralExpr = await recognizeSlotsFromBinary(
      worker,
      decoded.w,
      decoded.h,
      decoded.neutralBin,
      true,
    );
    if (neutralExpr) return neutralExpr;

    const grayExpr = await recognizeSlotsFromBinary(
      worker,
      decoded.w,
      decoded.h,
      decoded.grayBin,
      false,
    );
    if (grayExpr) return grayExpr;
  }

  // 兜底：原图单行识别
  await worker.setParameters({
    tessedit_char_whitelist: "0123456789+-*/=?xX",
    tessedit_pageseg_mode: PSM.SINGLE_LINE,
  });
  const result = await worker.recognize(buffer);
  return (result.data.text || "").replace(/\s+/g, "").trim();
}
