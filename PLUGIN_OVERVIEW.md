Suggests your next message after each agent turn, written by your Claude subscription through Claude Code, or by OpenCode Go.

## What you get

- Chips above the thread composer with a few predicted next messages, most likely first. Click one to insert its text, or × to dismiss them.
- A spinner while they're being written, the reason and a Retry button when they fail, and a note when the model sees no obvious next step.

## What it sends where

The thread title, your last 10 messages and the end of the agent's latest reply go to the harness you pick in settings: `claude -p` on the server machine, signed in to your Claude subscription (default model Sonnet), or OpenCode Go with the key `opencode auth login` stored there.
