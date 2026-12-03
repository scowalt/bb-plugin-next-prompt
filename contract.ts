import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const threadInput = z.object({ threadId: z.string().min(1) }).strict();

/** What the banner above a thread's composer shows. */
export const suggestionViewSchema = z.discriminatedUnion("state", [
  /** Nothing to show: the agent is running, the user dismissed, or the plugin is off. */
  z.object({ state: z.literal("hidden") }),
  /** The model is writing suggestions; `startedAt` is epoch milliseconds. */
  z.object({ state: z.literal("pending"), startedAt: z.number() }),
  z.object({ state: z.literal("ready"), options: z.array(z.string()).min(1) }),
  /** The model saw no obvious next step. */
  z.object({ state: z.literal("none") }),
  z.object({ state: z.literal("failed"), error: z.string() }),
]);

export type SuggestionView = z.infer<typeof suggestionViewSchema>;

export const rpcContract = defineRpcContract({
  suggestion: { input: threadInput, output: suggestionViewSchema },
  retry: { input: threadInput, output: suggestionViewSchema },
  dismiss: {
    input: threadInput,
    output: z.object({ ok: z.literal(true) }),
  },
});
