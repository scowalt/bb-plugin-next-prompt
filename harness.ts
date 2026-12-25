export interface ChatMessage {
  role: "system" | "user";
  content: string;
}

export const HARNESSES = ["antigravity", "claude-code"] as const;

export type Harness = (typeof HARNESSES)[number];

export const DEFAULT_HARNESS: Harness = "antigravity";

export const HARNESS_LABELS: Record<Harness, string> = {
  antigravity: "Antigravity",
  "claude-code": "Claude Code",
};

export function isHarness(value: string): value is Harness {
  return HARNESSES.some((harness) => harness === value);
}

/** The system and user text for a CLI that takes them apart. */
export function splitMessages(messages: readonly ChatMessage[]): {
  system: string;
  user: string;
} {
  const text = (role: ChatMessage["role"]) =>
    messages
      .filter((message) => message.role === role)
      .map((message) => message.content)
      .join("\n\n");
  return { system: text("system"), user: text("user") };
}
