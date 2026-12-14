import { describe, expect, it } from "vitest";
import { loadLastCode, saveLastCode } from "./lastCode";

function memStorage(seed?: Record<string, string>) {
  const data = { ...(seed ?? {}) };
  return {
    getItem: (k: string) => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => {
      data[k] = v;
    },
    data,
  };
}

describe("上次输入的证券代码", () => {
  it("无记录时返回 null", () => {
    expect(loadLastCode(memStorage())).toBeNull();
  });

  it("保存后可读回市场与六位代码", () => {
    const s = memStorage();
    saveLastCode(s, "sh", "600519");
    expect(loadLastCode(s)).toEqual({ market: "sh", code: "600519" });
  });

  it("再次保存会覆盖为最新输入", () => {
    const s = memStorage();
    saveLastCode(s, "sh", "600519");
    saveLastCode(s, "sz", "000001");
    expect(loadLastCode(s)).toEqual({ market: "sz", code: "000001" });
  });

  it("拒绝非法市场或非六位代码", () => {
    const s = memStorage();
    saveLastCode(s, "bj", "600519");
    saveLastCode(s, "sh", "60051");
    saveLastCode(s, "sh", "600519A");
    expect(loadLastCode(s)).toBeNull();
  });

  it("脏数据或损坏存储返回 null 而不抛错", () => {
    expect(loadLastCode(memStorage({ "t-calculator.last-code.v1": "not json" }))).toBeNull();
    expect(
      loadLastCode(memStorage({ "t-calculator.last-code.v1": '{"market":"sz","code":"abc"}' })),
    ).toBeNull();
    expect(loadLastCode({ getItem: () => { throw new Error("disabled"); } })).toBeNull();
  });

  it("存储写入失败时静默跳过", () => {
    expect(() =>
      saveLastCode(
        { setItem: () => { throw new Error("disabled"); } },
        "sh",
        "600519",
      ),
    ).not.toThrow();
  });
});
