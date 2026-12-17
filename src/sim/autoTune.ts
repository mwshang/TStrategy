import { runAutoT, type AutoTConfig, type AutoTDirection, type PricePoint } from "./autoT";
import type { RuleDefConfig, RuleGroupConfig } from "./autoTradeSettings";

export interface TuneCandidate {
  direction: AutoTDirection;
  label: string;
  entryGroup: RuleGroupConfig;
  exitGroup: RuleGroupConfig;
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
