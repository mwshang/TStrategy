import { runAutoT, type AutoTConfig, type AutoTDirection, type PricePoint } from "./autoT";
import type { RuleDefConfig, RuleGroupConfig } from "./autoTradeSettings";

export interface TuneCandidate {
  direction: AutoTDirection;
  label: string;
  entryGroup: RuleGroupConfig;
  exitGroup: RuleGroupConfig;
  entryGroups?: RuleGroupConfig[];
  exitGroups?: RuleGroupConfig[];
  net: string;
  cycles: number;
  winRate: string;
  maxDrawdown: string;
}

export interface TuneResult {
  best: TuneCandidate | null;
  currentNet: string;
  tried: number;
}

export interface TuneInput {
  config: AutoTConfig;
  points: PricePoint[];
  entryGroups: RuleGroupConfig[];
  exitGroups: RuleGroupConfig[];
  onProgress?: (done: number, total: number) => void;
}

const DIRECTIONS: AutoTDirection[] = ["both", "forward", "reverse"];
const CHANGE = ["0.8", "1.2", "1.5", "2.0"];
const VOLUME = ["1.5", "2", "3"];
const DEVIATION = ["0.4", "0.6", "1.0"];
const TAKE = ["0.8", "1.2", "1.5", "2.0", "2.5"];
const STOP = ["0.8", "1.0", "1.5"];
const COOLDOWN = [1, 2];

const directionLabel = (direction: AutoTDirection) =>
  direction === "forward" ? "只做正T" : direction === "reverse" ? "只做反T" : "正T和反T";

function keptEntryRules(groups: RuleGroupConfig[]): RuleDefConfig[] {
  const kept: RuleDefConfig[] = [];
  for (const group of groups) {
    if (group.enabled === false) continue;
    for (const rule of group.rules) {
      if (rule.kind === "time" || rule.kind === "streak" || rule.kind === "deadline")
        kept.push({ ...rule });
    }
  }
  return kept;
}

function keptExitRules(groups: RuleGroupConfig[]): RuleDefConfig[] {
  const kept: RuleDefConfig[] = [];
  for (const group of groups) {
    if (group.enabled === false) continue;
    for (const rule of group.rules) {
      if (rule.kind !== "move" && rule.kind !== "profit" && rule.kind !== "stop")
        kept.push({ ...rule });
    }
  }
  return kept;
}

function entryShapes(): Array<{ logic: "and" | "or"; rules: RuleDefConfig[]; text: string }> {
  const shapes: Array<{ logic: "and" | "or"; rules: RuleDefConfig[]; text: string }> = [];
  for (const change of CHANGE)
    shapes.push({ logic: "and", rules: [{ kind: "change", threshold: change }], text: `涨跌${change}%` });
  for (const volume of VOLUME)
    shapes.push({ logic: "and", rules: [{ kind: "volume", threshold: volume }], text: `量${volume}倍` });
  for (const deviation of DEVIATION)
    shapes.push({
      logic: "and",
      rules: [{ kind: "deviation", threshold: deviation }],
      text: `偏离${deviation}%`,
    });
  for (const change of CHANGE) {
    for (const volume of VOLUME) {
      shapes.push({
        logic: "and",
        rules: [
          { kind: "change", threshold: change },
          { kind: "volume", threshold: volume },
        ],
        text: `涨跌${change}%且量${volume}倍`,
      });
      shapes.push({
        logic: "or",
        rules: [
          { kind: "change", threshold: change },
          { kind: "volume", threshold: volume },
        ],
        text: `涨跌${change}%或量${volume}倍`,
      });
    }
    for (const deviation of DEVIATION) {
      shapes.push({
        logic: "and",
        rules: [
          { kind: "change", threshold: change },
          { kind: "deviation", threshold: deviation },
        ],
        text: `涨跌${change}%且偏离${deviation}%`,
      });
      shapes.push({
        logic: "or",
        rules: [
          { kind: "change", threshold: change },
          { kind: "deviation", threshold: deviation },
        ],
        text: `涨跌${change}%或偏离${deviation}%`,
      });
    }
  }
  for (const volume of VOLUME)
    for (const deviation of DEVIATION)
      shapes.push({
        logic: "and",
        rules: [
          { kind: "volume", threshold: volume },
          { kind: "deviation", threshold: deviation },
        ],
        text: `量${volume}倍且偏离${deviation}%`,
      });
  for (const change of CHANGE)
    for (const volume of VOLUME)
      for (const deviation of DEVIATION)
        shapes.push({
          logic: "and",
          rules: [
            { kind: "change", threshold: change },
            { kind: "volume", threshold: volume },
            { kind: "deviation", threshold: deviation },
          ],
          text: `涨跌${change}%且量${volume}倍且偏离${deviation}%`,
        });
  return shapes;
}

function scoreOf(result: ReturnType<typeof runAutoT>) {
  return {
    net: result.summary.cumulativeWithFloating,
    cycles: result.summary.cycles,
    winRate: result.summary.winRate,
    maxDrawdown: result.summary.maxDrawdown,
  };
}

function better(next: TuneCandidate, best: TuneCandidate | null): boolean {
  if (!best) return true;
  if (next.cycles <= 0) return false;
  if (best.cycles <= 0) return true;
  const net = Number(next.net) - Number(best.net);
  if (net !== 0) return net > 0;
  const win = Number(next.winRate) - Number(best.winRate);
  if (win !== 0) return win > 0;
  return Number(next.maxDrawdown) < Number(best.maxDrawdown);
}

function runCandidate(
  input: TuneInput,
  direction: AutoTDirection,
  entryGroup: RuleGroupConfig,
  exitGroup: RuleGroupConfig,
  label: string,
): TuneCandidate | null {
  const take = exitGroup.rules.find((rule) => rule.kind === "move" || rule.kind === "profit");
  try {
    const result = runAutoT(
      {
        ...input.config,
        direction,
        forceCloseAtEnd: true,
        movePercent: take?.threshold || input.config.movePercent,
        rules: {
          change: false,
          changeThreshold: input.config.rules?.changeThreshold ?? "1.2",
          volume: false,
          volumeMultiple: input.config.rules?.volumeMultiple ?? "2",
          deviation: false,
          logic: "and",
          groups: [entryGroup],
          stop: input.config.rules?.stop,
          stopPercent: input.config.rules?.stopPercent,
          lateBars: input.config.rules?.lateBars,
          time: input.config.rules?.time,
          timeFrom: input.config.rules?.timeFrom,
          timeTo: input.config.rules?.timeTo,
        },
        exitGroups: [exitGroup],
        exitComposite: true,
      },
      input.points,
    );
    const score = scoreOf(result);
    return {
      direction,
      label,
      entryGroup,
      exitGroup,
      net: score.net,
      cycles: score.cycles,
      winRate: score.winRate,
      maxDrawdown: score.maxDrawdown,
    };
  } catch {
    return null;
  }
}

function pause() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/** 只在传入的这一段K线上搜索。调用方负责传入当前证券、当前周期的序列。 */
export async function tuneAutoStrategy(input: TuneInput): Promise<TuneResult> {
  const filters = keptEntryRules(input.entryGroups);
  const exitKeeps = keptExitRules(input.exitGroups);
  const shapes = entryShapes();
  const exitCount = 2 * TAKE.length * STOP.length * COOLDOWN.length;
  const total = 1 + DIRECTIONS.length * shapes.length + exitCount;
  let done = 0;
  const tick = async () => {
    done += 1;
    input.onProgress?.(done, total);
    if (done % 16 === 0) await pause();
  };

  let current: TuneCandidate | null = null;
  try {
    const result = runAutoT({ ...input.config, forceCloseAtEnd: true }, input.points);
    const score = scoreOf(result);
    current = {
      direction: input.config.direction,
      label: "当前参数",
      entryGroup: input.entryGroups[0] ?? { logic: "and", type: "entry", rules: [] },
      exitGroup: input.exitGroups[0] ?? { logic: "or", type: "exit", rules: [] },
      net: score.net,
      cycles: score.cycles,
      winRate: score.winRate,
      maxDrawdown: score.maxDrawdown,
    };
  } catch {
    current = null;
  }
  await tick();
  let best = current && current.cycles > 0 ? current : null;

  const baseExit: RuleGroupConfig = {
    logic: "or",
    type: "exit",
    enabled: true,
    rules: [
      { kind: "move", threshold: input.config.movePercent || "1.5" },
      { kind: "stop", threshold: "1", cooldownBars: 2 },
      ...exitKeeps,
    ],
  };

  let bestEntry = shapes[0];
  let bestDirection: AutoTDirection = input.config.direction;
  for (const direction of DIRECTIONS) {
    for (const shape of shapes) {
      const entryGroup: RuleGroupConfig = {
        logic: shape.logic,
        type: "entry",
        enabled: true,
        rules: [...shape.rules, ...filters],
      };
      const candidate = runCandidate(
        input,
        direction,
        entryGroup,
        baseExit,
        `${directionLabel(direction)} · ${shape.text}`,
      );
      if (candidate && better(candidate, best)) {
        best = candidate;
        bestEntry = shape;
        bestDirection = direction;
      }
      await tick();
    }
  }

  for (const kind of ["move", "profit"] as const) {
    for (const take of TAKE) {
      for (const stop of STOP) {
        for (const cooldown of COOLDOWN) {
          const entryGroup: RuleGroupConfig = {
            logic: bestEntry.logic,
            type: "entry",
            enabled: true,
            rules: [...bestEntry.rules, ...filters],
          };
          const exitGroup: RuleGroupConfig = {
            logic: "or",
            type: "exit",
            enabled: true,
            rules: [
              { kind, threshold: take },
              { kind: "stop", threshold: stop, cooldownBars: cooldown },
              ...exitKeeps,
            ],
          };
          const takeText = kind === "profit" ? `盈利${take}%` : `浮度${take}%`;
          const candidate = runCandidate(
            input,
            bestDirection,
            entryGroup,
            exitGroup,
            `${directionLabel(bestDirection)} · ${bestEntry.text} · ${takeText} · 止损${stop}%/${cooldown}根`,
          );
          if (candidate && better(candidate, best)) best = candidate;
          await tick();
        }
      }
    }
  }

  return {
    best,
    currentNet: current?.net ?? "0.00",
    tried: done,
  };
}

const PARAM_CHANGE = ["0.2", "0.3", "0.5", "0.8", "1.0", "1.2", "1.5", "2.0", "2.5"];
const PARAM_VOLUME = ["1.2", "1.5", "2", "2.5", "3", "4"];
const PARAM_DEVIATION = ["0.1", "0.2", "0.3", "0.5", "0.8", "1.0", "1.5", "2.0"];
const PARAM_STREAK = ["0.5", "0.8", "1.2", "1.5", "2.0", "3.0"];
const PARAM_STREAK_BARS = [2, 3, 4, 5];
const PARAM_TAKE = ["0.3", "0.5", "0.8", "1.0", "1.2", "1.5", "2.0", "2.5", "3.0"];
const PARAM_STOP = ["0.5", "0.8", "1.0", "1.5", "2.0"];
const PARAM_COOLDOWN = [1, 2, 3];
const PARAM_HOLD = [3, 5, 8, 12, 16];
const PARAM_HOLD_DAYS = [2, 3, 5, 10];
const PARAM_STAGNATION_BARS = [2, 3, 4, 5];

function cloneGroups(groups: RuleGroupConfig[]): RuleGroupConfig[] {
  return groups.map((group) => ({
    ...group,
    rules: group.rules.map((rule) => ({ ...rule })),
  }));
}

function uniqueStrings(base: string[], current?: string): string[] {
  const list = current && current.trim() ? [current.trim(), ...base] : [...base];
  return Array.from(new Set(list));
}

function uniqueNumbers(base: number[], current?: number): number[] {
  const list = typeof current === "number" && Number.isFinite(current) ? [current, ...base] : [...base];
  return Array.from(new Set(list));
}

interface ParamSlot {
  side: "entry" | "exit";
  groupIndex: number;
  ruleIndex: number;
  field: "threshold" | "bars" | "cooldownBars";
  values: Array<string | number>;
}

function collectParamSlots(
  entryGroups: RuleGroupConfig[],
  exitGroups: RuleGroupConfig[],
): ParamSlot[] {
  const slots: ParamSlot[] = [];
  const pushFrom = (side: "entry" | "exit", groups: RuleGroupConfig[]) => {
    groups.forEach((group, groupIndex) => {
      if (group.enabled === false) return;
      group.rules.forEach((rule, ruleIndex) => {
        if (rule.kind === "change") {
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "threshold",
            values: uniqueStrings(PARAM_CHANGE, rule.threshold),
          });
        } else if (rule.kind === "volume") {
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "threshold",
            values: uniqueStrings(PARAM_VOLUME, rule.threshold),
          });
        } else if (rule.kind === "deviation") {
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "threshold",
            values: uniqueStrings(PARAM_DEVIATION, rule.threshold),
          });
        } else if (rule.kind === "streak") {
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "threshold",
            values: uniqueStrings(PARAM_STREAK, rule.threshold),
          });
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "bars",
            values: uniqueNumbers(PARAM_STREAK_BARS, rule.bars),
          });
        } else if (rule.kind === "move" || rule.kind === "profit") {
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "threshold",
            values: uniqueStrings(PARAM_TAKE, rule.threshold),
          });
        } else if (rule.kind === "stop") {
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "threshold",
            values: uniqueStrings(PARAM_STOP, rule.threshold),
          });
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "cooldownBars",
            values: uniqueNumbers(PARAM_COOLDOWN, rule.cooldownBars),
          });
        } else if (rule.kind === "hold") {
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "bars",
            values: uniqueNumbers(PARAM_HOLD, rule.bars),
          });
        } else if (rule.kind === "holdDays") {
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "bars",
            values: uniqueNumbers(PARAM_HOLD_DAYS, rule.bars),
          });
        } else if (rule.kind === "stagnation") {
          slots.push({
            side,
            groupIndex,
            ruleIndex,
            field: "bars",
            values: uniqueNumbers(PARAM_STAGNATION_BARS, rule.bars),
          });
        }
      });
    });
  };
  pushFrom("entry", entryGroups);
  pushFrom("exit", exitGroups);
  return slots;
}

function summarizeRuleParam(rule: RuleDefConfig): string | null {
  if (rule.kind === "change") return `涨跌${rule.threshold}%`;
  if (rule.kind === "volume") return `量${rule.threshold}倍`;
  if (rule.kind === "deviation") return `均价偏离${rule.threshold}%`;
  if (rule.kind === "streak") return `连涨跌${rule.threshold}%/${rule.bars ?? 3}根`;
  if (rule.kind === "move") return `浮度${rule.threshold}%`;
  if (rule.kind === "profit") return `盈利${rule.threshold}%`;
  if (rule.kind === "stop") return `止损${rule.threshold}%/${rule.cooldownBars ?? 2}根`;
  if (rule.kind === "hold") return `持有${rule.bars ?? 8}根`;
  if (rule.kind === "holdDays") return `持有${rule.bars ?? 5}天`;
  if (rule.kind === "stagnation") return `回落${rule.bars ?? 3}根`;
  return null;
}

function summarizeGroups(entryGroups: RuleGroupConfig[], exitGroups: RuleGroupConfig[]): string {
  const parts: string[] = [];
  for (const group of [...entryGroups, ...exitGroups]) {
    if (group.enabled === false) continue;
    for (const rule of group.rules) {
      const text = summarizeRuleParam(rule);
      if (text) parts.push(text);
    }
  }
  return parts.length ? `参数调优 · ${parts.join(" · ")}` : "参数调优";
}

function runGroupsCandidate(
  input: TuneInput,
  entryGroups: RuleGroupConfig[],
  exitGroups: RuleGroupConfig[],
  label: string,
): TuneCandidate | null {
  const clonedEntry = cloneGroups(entryGroups);
  const clonedExit = cloneGroups(exitGroups);
  const take = clonedExit
    .filter((group) => group.enabled !== false)
    .flatMap((group) => group.rules)
    .find((rule) => rule.kind === "move" || rule.kind === "profit");
  try {
    const result = runAutoT(
      {
        ...input.config,
        forceCloseAtEnd: true,
        movePercent: take?.threshold || input.config.movePercent,
        rules: {
          change: false,
          changeThreshold: input.config.rules?.changeThreshold ?? "1.2",
          volume: false,
          volumeMultiple: input.config.rules?.volumeMultiple ?? "2",
          deviation: false,
          logic: "and",
          groups: clonedEntry,
          stop: input.config.rules?.stop,
          stopPercent: input.config.rules?.stopPercent,
          lateBars: input.config.rules?.lateBars,
          time: input.config.rules?.time,
          timeFrom: input.config.rules?.timeFrom,
          timeTo: input.config.rules?.timeTo,
        },
        exitGroups: clonedExit,
        exitComposite: true,
      },
      input.points,
    );
    const score = scoreOf(result);
    return {
      direction: input.config.direction,
      label,
      entryGroup: clonedEntry[0] ?? { logic: "and", type: "entry", rules: [] },
      exitGroup: clonedExit[0] ?? { logic: "or", type: "exit", rules: [] },
      entryGroups: clonedEntry,
      exitGroups: clonedExit,
      net: score.net,
      cycles: score.cycles,
      winRate: score.winRate,
      maxDrawdown: score.maxDrawdown,
    };
  } catch {
    return null;
  }
}

/**
 * 只调当前已选中（已启用）开仓/平仓规则的数值参数，不增删或替换规则类型与组合结构。
 */
export async function tuneCurrentParams(input: TuneInput): Promise<TuneResult> {
  const baseEntry = cloneGroups(input.entryGroups);
  const baseExit = cloneGroups(input.exitGroups);
  const slots = collectParamSlots(baseEntry, baseExit);

  let current = runGroupsCandidate(input, baseEntry, baseExit, "当前参数");
  if (!current) {
    try {
      const result = runAutoT({ ...input.config, forceCloseAtEnd: true }, input.points);
      const score = scoreOf(result);
      current = {
        direction: input.config.direction,
        label: "当前参数",
        entryGroup: baseEntry[0] ?? { logic: "and", type: "entry", rules: [] },
        exitGroup: baseExit[0] ?? { logic: "or", type: "exit", rules: [] },
        entryGroups: baseEntry,
        exitGroups: baseExit,
        net: score.net,
        cycles: score.cycles,
        winRate: score.winRate,
        maxDrawdown: score.maxDrawdown,
      };
    } catch {
      current = null;
    }
  }

  let best = current && current.cycles > 0 ? current : null;
  if (!slots.length) {
    input.onProgress?.(1, 1);
    return { best, currentNet: current?.net ?? "0.00", tried: 1 };
  }

  const cartesianSize = slots.reduce((acc, slot) => acc * slot.values.length, 1);
  const useFullGrid = cartesianSize <= 200;
  const total = useFullGrid
    ? 1 + cartesianSize
    : 1 + slots.reduce((acc, slot) => acc + slot.values.length, 0) * 2;
  let done = 1;
  input.onProgress?.(done, total);
  const tick = async () => {
    done += 1;
    input.onProgress?.(done, total);
    if (done % 16 === 0) await pause();
  };

  const applySlot = (
    entry: RuleGroupConfig[],
    exit: RuleGroupConfig[],
    slot: ParamSlot,
    value: string | number,
  ) => {
    const target = slot.side === "entry" ? entry : exit;
    const rule = target[slot.groupIndex].rules[slot.ruleIndex];
    if (slot.field === "threshold") rule.threshold = String(value);
    else if (slot.field === "bars") rule.bars = Number(value);
    else rule.cooldownBars = Number(value);
  };

  if (useFullGrid) {
    const curEntry = cloneGroups(baseEntry);
    const curExit = cloneGroups(baseExit);
    const walk = async (slotIndex: number) => {
      if (slotIndex === slots.length) {
        const candidate = runGroupsCandidate(
          input,
          curEntry,
          curExit,
          summarizeGroups(curEntry, curExit),
        );
        if (candidate && better(candidate, best)) best = candidate;
        await tick();
        return;
      }
      const slot = slots[slotIndex];
      for (const value of slot.values) {
        applySlot(curEntry, curExit, slot, value);
        await walk(slotIndex + 1);
      }
    };
    await walk(0);
  } else {
    let bestEntry = cloneGroups(baseEntry);
    let bestExit = cloneGroups(baseExit);
    for (let round = 0; round < 2; round++) {
      let improved = false;
      for (const slot of slots) {
        let localBest = best;
        let localEntry = bestEntry;
        let localExit = bestExit;
        for (const value of slot.values) {
          const nextEntry = cloneGroups(bestEntry);
          const nextExit = cloneGroups(bestExit);
          applySlot(nextEntry, nextExit, slot, value);
          const candidate = runGroupsCandidate(
            input,
            nextEntry,
            nextExit,
            summarizeGroups(nextEntry, nextExit),
          );
          if (candidate && better(candidate, localBest)) {
            localBest = candidate;
            localEntry = nextEntry;
            localExit = nextExit;
            improved = true;
          }
          await tick();
        }
        best = localBest;
        bestEntry = localEntry;
        bestExit = localExit;
      }
      if (!improved) break;
    }
  }

  return {
    best,
    currentNet: current?.net ?? "0.00",
    tried: done,
  };
}
