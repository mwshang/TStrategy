import { invoke, isTauri } from "@tauri-apps/api/core";
import { validateAccount } from "./ledger";
import { manualAccount, upgradeAccount } from "./record";
import { addToWatchlist } from "./workspaceState";
import type { Account } from "./model";
const KEY = "t-calculator.simulation.v2";
interface Stored {
  revision: number;
  payload: string | null;
}

/** 新五丰(600975)，做T回测常用标的。 */
const PINNED_SECURITY: Account["securities"][number] = {
  id: "sh600975",
  market: "sh",
  code: "600975",
  name: "新五丰",
  asset: "stock",
  category: "stock",
  settlement: "T+1",
};

/**
 * Idempotently add the pinned security to both the account's security list and
 * its watchlist. Runs on every load, so existing local data needs no manual
 * import; already-added accounts are returned untouched.
 */
function ensurePinnedSecurity(account: Account): Account {
  if (account.securities.some((s) => s.id === PINNED_SECURITY.id)) return account;
  const next: Account = {
    ...account,
    securities: [...account.securities, { ...PINNED_SECURITY }],
  };
  if (next.workspace) {
    next.workspace = {
      ...next.workspace,
      watchlist: [...next.workspace.watchlist],
      ...(next.workspace.watchlistOrder
        ? { watchlistOrder: [...next.workspace.watchlistOrder] }
        : {}),
    };
    addToWatchlist(next.workspace, [PINNED_SECURITY.id]);
  }
  return next;
}
export async function loadAccount(): Promise<{
  account: Account;
  revision: number;
}> {
  const saved: Stored = isTauri()
    ? await invoke("load_account")
    : JSON.parse(localStorage.getItem(KEY) || '{"revision":0,"payload":null}');
  if (saved.payload)
    return {
      account: ensurePinnedSecurity(upgradeAccount(JSON.parse(saved.payload))),
      revision: saved.revision,
    };
  let legacy;
  try {
    legacy = JSON.parse(localStorage.getItem("t-calculator.v1") || "null");
  } catch {}
  return { account: ensurePinnedSecurity(manualAccount(legacy)), revision: 0 };
}
export async function saveAccount(
  account: Account,
  revision: number,
): Promise<number> {
  validateAccount(account);
  const payload = JSON.stringify(account);
  if (isTauri())
    return (
      await invoke<Stored>("save_account", {
        payload,
        expectedRevision: revision,
      })
    ).revision;
  const current = JSON.parse(localStorage.getItem(KEY) || '{"revision":0}');
  if (current.revision !== revision)
    throw new Error("其他窗口已更新账户，请重新加载");
  if (current.payload) {
    const rows = JSON.parse(
      localStorage.getItem("t-calculator.recovery.v1") || "[]",
    );
    rows.unshift({
      revision: current.revision,
      payload: current.payload,
      time: new Date().toISOString(),
    });
    localStorage.setItem(
      "t-calculator.recovery.v1",
      JSON.stringify(rows.slice(0, 20)),
    );
  }
  localStorage.setItem(
    KEY,
    JSON.stringify({ revision: revision + 1, payload }),
  );
  return revision + 1;
}
export async function exportAccount(account: Account): Promise<string> {
  if (isTauri())
    return (await invoke<string | null>("export_account")) || "已取消导出";
  const blob = new Blob(
    [
      JSON.stringify(
        {
          format: "t-calculator-backup",
          version: account.schemaVersion,
          exportedAt: new Date().toISOString(),
          account,
        },
        null,
        2,
      ),
    ],
    { type: "application/json" },
  );
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "T刻-证券账本备份.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return "已导出备份";
}
