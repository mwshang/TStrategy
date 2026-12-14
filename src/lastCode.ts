import type { Market } from "./quotes";

export interface LastCode {
  market: Market;
  code: string;
}

const KEY = "t-calculator.last-code.v1";

function isMarket(value: unknown): value is Market {
  return value === "sh" || value === "sz";
}

/**
 * 读取最近一次输入的六位证券代码。任何异常或脏数据都返回 null，
 * 保证输入框回填不会因本机存储损坏而失败。
 */
export function loadLastCode(storage: Pick<Storage, "getItem">): LastCode | null {
  try {
    const raw = JSON.parse(storage.getItem(KEY) || "null");
    if (!raw || typeof raw !== "object") return null;
    const { market, code } = raw as Record<string, unknown>;
    if (!isMarket(market) || typeof code !== "string" || !/^\d{6}$/.test(code))
      return null;
    return { market, code };
  } catch {
    return null;
  }
}

/** 记住一次输入；只有合法的市场 + 六位代码才写入。 */
export function saveLastCode(
  storage: Pick<Storage, "setItem">,
  market: string,
  code: string,
): void {
  if (!isMarket(market) || !/^\d{6}$/.test(code)) return;
  try {
    storage.setItem(KEY, JSON.stringify({ market, code }));
  } catch {
    /* 本机存储不可用时静默跳过，不影响输入与测算。 */
  }
}
