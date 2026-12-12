export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

export const HARNESSES = ["claude-code", "opencode-go"] as const;

export type Harness = (typeof HARNESSES)[number];

export const DEFAULT_HARNESS: Harness = "claude-code";

export const HARNESS_LABELS: Record<Harness, string> = {
  "claude-code": "Claude Code",
  "opencode-go": "OpenCode Go",
};

export function isHarness(value: string): value is Harness {
  return HARNESSES.some((harness) => harness === value);
}
