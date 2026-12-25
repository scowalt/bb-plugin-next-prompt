import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const STORAGE_KEY = "usage";
const KEEP_DAYS = 30;

export const USAGE_TASKS = ["next-prompt", "title-or-commit"] as const;

export type UsageTask = (typeof USAGE_TASKS)[number];

const entrySchema = z.object({
  day: z.string(),
  task: z.enum(USAGE_TASKS),
  model: z.string(),
  calls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
});

export type UsageEntry = z.output<typeof entrySchema>;

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface UsageLog {
  /** Counts a call before it runs, so calls running at once can't pass a limit together. */
  start(task: UsageTask, model: string): (tokens: TokenUsage) => Promise<void>;
  callsToday(task: UsageTask, model: string): number;
  entries(): readonly UsageEntry[];
}

export function localDay(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

type Kv = BbPluginApi["storage"]["kv"];

export async function openUsageLog(
  kv: Kv,
  onError: (error: unknown) => void,
  now: () => number = Date.now,
): Promise<UsageLog> {
  let entries: UsageEntry[] = [];
  try {
    const stored = await kv.get<unknown>(STORAGE_KEY);
    if (stored !== undefined) entries = z.array(entrySchema).parse(stored);
  } catch (error) {
    onError(error);
  }
  let saving = Promise.resolve();

  function save(): Promise<void> {
    saving = saving.then(() => kv.set(STORAGE_KEY, entries)).catch(onError);
    return saving;
  }

  function find(day: string, task: UsageTask, model: string) {
    return entries.find(
      (entry) =>
        entry.day === day && entry.task === task && entry.model === model,
    );
  }

  return {
    start(task, model) {
      const day = localDay(now());
      let entry = find(day, task, model);
      if (!entry) {
        const oldest = localDay(now() - KEEP_DAYS * 24 * 60 * 60 * 1000);
        entry = { day, task, model, calls: 0, inputTokens: 0, outputTokens: 0 };
        entries = [...entries.filter((kept) => kept.day > oldest), entry];
      }
      entry.calls += 1;
      void save();
      const counted = entry;
      return ({ inputTokens, outputTokens }) => {
        counted.inputTokens += inputTokens;
        counted.outputTokens += outputTokens;
        return save();
      };
    },
    callsToday: (task, model) =>
      find(localDay(now()), task, model)?.calls ?? 0,
    entries: () => entries,
  };
}

export function usageTable(entries: readonly UsageEntry[]): string {
  if (entries.length === 0) return "No Antigravity calls counted yet.";
  const rows = [
    ["day", "task", "model", "calls", "input tokens", "output tokens"],
    ...entries.map((entry) => [
      entry.day,
      entry.task,
      entry.model,
      String(entry.calls),
      String(entry.inputTokens),
      String(entry.outputTokens),
    ]),
  ];
  const widths = rows[0].map((_, column) =>
    Math.max(...rows.map((row) => row[column].length)),
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) =>
          column < 3 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]),
        )
        .join("  "),
    )
    .join("\n");
}
