# Next Prompt

A bb plugin that suggests your next message after each agent turn.

When a thread goes idle, the plugin sends your last few messages, the thread
title and the agent's reply to a model and asks it to write a few different messages you might type next, most likely first. Each
appears as a chip above the composer. Click one to put its text in the
composer, or click × to dismiss them all.

The banner always says where the suggestions stand:

- **Writing next prompts… 12s** while the model works. It gives up after 120s.
- **No next prompts: <reason>** with a **Retry** button when the request
  failed or timed out, such as a signed-out `claude`, a missing OpenCode Go
  key or an unknown model.
- **No obvious next step** when the model answers `NONE`.

## Install

On the bb server machine, sign in to the harness you will use first: run
`claude` and log in with your Claude subscription (the default), or run
`opencode auth login` and choose OpenCode Go.

```sh
bb plugin install 'git:https://github.com/scowalt/bb-plugin-next-prompt.git@^0.1.0'
bb plugin update next-prompt   # later releases in the same range
```

## Settings

- **Suggest next prompts** — on by default.
- **Harness** — **Claude Code** (default) runs `claude -p` on the bb server,
  billed to your Claude subscription. **OpenCode Go** calls its API with your
  OpenCode Go key.
- **Claude Code model** — anything `claude --model` accepts; default `sonnet`, run at low effort. Sonnet writes sharper suggestions than `haiku` and answers NONE when a thread is finished; `haiku` uses about a fifth of the quota.
- **OpenCode Go model** — an OpenCode Go model id; default `glm-5.3-flash`.
- **Suggestions** — how many options to ask for, 1 to 5; default 3. The model
  may offer fewer when there are fewer sensible next steps.

## What it sends where

The thread title, your last 10 messages (up to 2,400 characters each) and the
end of the agent's reply (up to 24,000 characters) go to the harness you
picked:

- **Claude Code**: `claude -p --model <model> --effort low` with no tools, no
  MCP servers, no settings files (so no CLAUDE.md or hooks) and no saved
  session. The prompt goes in on stdin and Anthropic receives it under your
  Claude login.
- **OpenCode Go**: `https://opencode.ai/inference/go/openai/v1/chat/completions`,
  with the key `opencode auth login` stores in
  `$XDG_DATA_HOME/opencode/auth.json`, falling back to `OPENCODE_GO_API_KEY`.

Suggestions persist in bb plugin storage across restarts, and opening an
already-idle thread with no cached suggestion generates them on demand. They
show in existing threads only, not on the new-thread screen.

## Develop

```sh
bun install
bun run check             # typecheck, test, build
bun run check:git-install # build the way `bb plugin install git:` does
```

## Release

```sh
bun pm version patch   # or minor / major
git push --follow-tags
```

A `vX.Y.Z` tag runs the Release workflow, which checks that the tag matches
`package.json`, runs the same checks as CI and publishes a GitHub release.
bb installs releases from these tags and never accepts a moved tag, so publish
fixes as new versions.
