Suggests your next message after each agent turn, written by your Google AI subscription through Antigravity, or by your Claude subscription through Claude Code.

## What you get

- Chips above the thread composer with a few predicted next messages, most likely first. Click one to insert its text, or × to dismiss them.
- A spinner while they're being written, the reason and a Retry button when they fail, and a note when the model sees no obvious next step.
- A daily limit on the Antigravity model you pick, after which Gemini Helium takes over, and `bb next-prompt usage` to see the calls and tokens.
- An Antigravity AI service for bb's thread titles and commit messages. Automatic uses it ahead of Codex and OpenCode Go.

## What it sends where

The thread title, your last 10 messages and the end of the agent's latest reply go to the harness you pick in settings: `agy` on the server machine, signed in to your Google account (default model Gemini Helium), or `claude -p` there, signed in to your Claude subscription (default model Sonnet).

For titles and commit messages, the prompt bb writes goes to `agy`: the thread's messages and shortened agent replies, or the changed files with part of the diff.
