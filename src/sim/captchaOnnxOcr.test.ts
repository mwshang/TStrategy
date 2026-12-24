import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as ort from "onnxruntime-web";
import { PNG } from "pngjs";
import {
  type CaptchaOcrModel,
  type DigitMlpJson,
  type RgbaImage,
  ctcDecode,
  detectOpGeometry,
  parseDigitMlpJson,
  recognizeCaptchaRgba,
  recognizeCaptchaWithMlp,
  resizeGrayLanczos,
  resizeRgbaBilinear,
} from "./captchaOnnxOcr";
import { solveCaptchaMath } from "./cmsBroker";

const fixtureDir = path.join(__dirname, "__fixtures__", "captcha");
const modelPath = path.join(process.cwd(), "public", "captcha-ocr", "common_old.onnx");
const charsetPath = path.join(process.cwd(), "public", "captcha-ocr", "charset-old.json");
const mlpPath = path.join(process.cwd(), "public", "captcha-ocr", "digit-mlp.json");

function loadPng(name: string): RgbaImage {
  const png = PNG.sync.read(readFileSync(path.join(fixtureDir, name)));
  return { width: png.width, height: png.height, data: new Uint8ClampedArray(png.data) };
}

// 样本与 Python ddddocr_worker.py 的识别结果一一对应（均为真实招商验证码截图）
const SAMPLES: Array<{ file: string; raw: string; answer: string }> = [
  { file: "cms_captcha_1plus1.png", raw: "1 + 1", answer: "2" },
  { file: "cms_captcha_2plus2.png", raw: "2 + 2", answer: "4" },
  { file: "cms_captcha_3plus7.png", raw: "3 + 7", answer: "10" },
  { file: "cms_captcha_7plus1.png", raw: "7 + 1", answer: "8" },
  { file: "cms_captcha_live.png", raw: "8 + 3", answer: "11" },
];

let model: CaptchaOcrModel;

describe("captchaOnnxOcr 纯函数", () => {
  it("CTC 解码会合并连续重复并跳过 blank", () => {
    const charset = ["", "a", "b", "c"];
    expect(ctcDecode([0, 1, 1, 0, 2, 2, 3], charset, "abc")).toBe("abc");
    expect(ctcDecode([1, 1, 0, 1], charset, "abc")).toBe("aa");
  });

  it("CTC 解码会按允许字符集过滤", () => {
    const charset = ["", "1", "+", "2"];
    expect(ctcDecode([1, 2, 3], charset, "12")).toBe("12");
    expect(ctcDecode([1, 2, 3], charset, "+")).toBe("+");
  });

  it("缩放后尺寸正确且保持单色纯白", () => {
    const src = new Uint8Array(10 * 10).fill(255);
    const out = resizeGrayLanczos(src, 10, 10, 5, 5);
    expect(out.length).toBe(25);
    expect(out.every((v) => v === 255)).toBe(true);
  });

  it("几何判断：竖长+横长为加号，仅横长为减号", () => {
    const w = 20;
    const h = 20;
    const plus = new Uint8Array(w * h);
    for (let x = 0; x < w; x++) plus[10 * w + x] = 1;
    for (let y = 0; y < h; y++) plus[y * w + 10] = 1;
    expect(detectOpGeometry(plus, w, h)).toBe("+");

    const minus = new Uint8Array(w * h);
    for (let x = 0; x < w; x++) minus[10 * w + x] = 1;
    expect(detectOpGeometry(minus, w, h)).toBe("-");

    expect(detectOpGeometry(new Uint8Array(w * h), w, h)).toBeNull();
  });
});

describe("captchaOnnxOcr 与 Python 版结果一致", () => {
  it("加载本地 common_old.onnx 与字符集", async () => {
    const charset = JSON.parse(readFileSync(charsetPath, "utf-8")) as string[];
    const session = await ort.InferenceSession.create(new Uint8Array(readFileSync(modelPath)), {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "disabled",
    });
    model = { session, charset };
    expect(charset.length).toBe(8210);
    expect(charset[0]).toBe("");
  });

  for (const sample of SAMPLES) {
    it(`${sample.file} 识别为 ${sample.raw}，计算结果 ${sample.answer}`, async () => {
      const raw = await recognizeCaptchaRgba(model, loadPng(sample.file));
      expect(raw).toBe(sample.raw);
      expect(solveCaptchaMath(raw)).toBe(sample.answer);
    });

    it(`${sample.file} 缩小到 100×40（桌面原生 1x）仍识别为 ${sample.raw}`, async () => {
      const small = resizeRgbaBilinear(loadPng(sample.file), 100, 40);
      const raw = await recognizeCaptchaRgba(model, small);
      expect(raw).toBe(sample.raw);
      expect(solveCaptchaMath(raw)).toBe(sample.answer);
    });
  }

  it("桌面小尺寸截图 cms_captcha_3plus9_small.png (80×21) 识别为 3 + 9，计算结果 12", async () => {
    const raw = await recognizeCaptchaRgba(model, loadPng("cms_captcha_3plus9_small.png"));
    expect(solveCaptchaMath(raw)).toBe("12");
  });

  it("桌面小尺寸截图 cms_captcha_5plus1_small.png (80×21) 识别为 5 + 1，计算结果 6", async () => {
    const raw = await recognizeCaptchaRgba(model, loadPng("cms_captcha_5plus1_small.png"));
    expect(raw).toBe("5 + 1");
    expect(solveCaptchaMath(raw)).toBe("6");
  });

  it("桌面小尺寸截图 cms_captcha_3plus3_small.png (80×21) 识别为 3 + 3，计算结果 6", async () => {
    const raw = await recognizeCaptchaRgba(model, loadPng("cms_captcha_3plus3_small.png"));
    expect(solveCaptchaMath(raw)).toBe("6");
  });

  it("桌面小尺寸截图 cms_captcha_5plus2_small.png (80×21) 识别为 5 + 2，计算结果 7", async () => {
    const raw = await recognizeCaptchaRgba(model, loadPng("cms_captcha_5plus2_small.png"));
    expect(raw).toBe("5 + 2");
    expect(solveCaptchaMath(raw)).toBe("7");
  });

  it("桌面小尺寸截图 cms_captcha_4plus1_small.png (80×21) 结合 MLP 补槽识别为 4 + 1，计算结果 5", async () => {
    const mlp = parseDigitMlpJson(JSON.parse(readFileSync(mlpPath, "utf-8")) as DigitMlpJson);
    const raw = await recognizeCaptchaRgba(model, loadPng("cms_captcha_4plus1_small.png"), mlp);
    expect(raw).toBe("4 + 1");
    expect(solveCaptchaMath(raw)).toBe("5");
  });

  it("桌面小尺寸截图 cms_captcha_3plus7_small.png (80×21) 识别为 3 + 7，计算结果 10", async () => {
    const raw = await recognizeCaptchaRgba(model, loadPng("cms_captcha_3plus7_small.png"));
    expect(raw).toBe("3 + 7");
    expect(solveCaptchaMath(raw)).toBe("10");
  });
});

describe("captchaOnnxOcr 纯 TS MLP 回退（零 WASM，macOS WKWebView 兼容）", () => {
  const mlp = parseDigitMlpJson(JSON.parse(readFileSync(mlpPath, "utf-8")) as DigitMlpJson);

  for (const sample of SAMPLES) {
    it(`${sample.file} 纯 TS 识别为 ${sample.raw}，计算结果 ${sample.answer}`, () => {
      const raw = recognizeCaptchaWithMlp(mlp, loadPng(sample.file));
      expect(raw).toBe(sample.raw);
      expect(solveCaptchaMath(raw)).toBe(sample.answer);
    });
  }

  it("桌面小尺寸截图 cms_captcha_3plus9_small.png (80×21) 纯 TS 识别为 3 + 9，计算结果 12", () => {
    const raw = recognizeCaptchaWithMlp(mlp, loadPng("cms_captcha_3plus9_small.png"));
    expect(raw).toBe("3 + 9");
    expect(solveCaptchaMath(raw)).toBe("12");
  });

  it("桌面小尺寸截图 cms_captcha_3plus3_small.png (80×21) 纯 TS 识别为 3 + 3，计算结果 6", () => {
    const raw = recognizeCaptchaWithMlp(mlp, loadPng("cms_captcha_3plus3_small.png"));
    expect(raw).toBe("3 + 3");
    expect(solveCaptchaMath(raw)).toBe("6");
  });

  it("桌面小尺寸截图 cms_captcha_8plus3_small.png (80×21) 纯 TS 识别为 8 + 3，计算结果 11", () => {
    const raw = recognizeCaptchaWithMlp(mlp, loadPng("cms_captcha_8plus3_small.png"));
    expect(raw).toBe("8 + 3");
    expect(solveCaptchaMath(raw)).toBe("11");
  });

  it("桌面小尺寸截图 cms_captcha_4plus1_small.png (80×21) 纯 TS 识别为 4 + 1，计算结果 5", () => {
    const raw = recognizeCaptchaWithMlp(mlp, loadPng("cms_captcha_4plus1_small.png"));
    expect(raw).toBe("4 + 1");
    expect(solveCaptchaMath(raw)).toBe("5");
  });
});
