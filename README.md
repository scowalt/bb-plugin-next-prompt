# Next Prompt

A bb plugin that suggests your next message after each agent turn.

When a thread goes idle, the plugin sends your last few messages, the thread
title and the agent's reply to a model and asks it to write a few different messages you might type next, most likely first. Each
appears as a chip above the composer. Click one to put its text in the
composer, or click × to dismiss them all.

The banner always says where the suggestions stand:

- **Writing next prompts… 12s** while the model works. It gives up after 120s.
- **No next prompts: <reason>** with a **Retry** button when the request
  failed or timed out, such as a signed-out `agy` or an unknown model.
- **No obvious next step** when the model answers `NONE`.

## Install

On the bb server machine, sign in to the harness you will use first: run
`agy login` with your Google account (the default), or run `claude` and log in
with your Claude subscription.

```sh
bb plugin install 'git:https://github.com/scowalt/bb-plugin-next-prompt.git@^0.1.0'
bb plugin update next-prompt   # later releases in the same range
```

## Settings

- **Suggest next prompts** — on by default.
- **Harness** — **Antigravity** (default) runs `agy` on the bb server, on your
  Google AI subscription. **Claude Code** runs `claude -p` there, on your Claude
  subscription.
- **Antigravity model** — a model id from `agy models`; default
  `gemini-helium-medium`. On 14 real threads it answered in about 5 seconds and
  its suggestions read as well as Sonnet's. `gemini-4-neon-medium` takes about
  8 seconds.
- **Claude Code model** — anything `claude --model` accepts; default `sonnet`, run at low effort. Sonnet writes sharper suggestions than `haiku` and answers NONE when a thread is finished; `haiku` uses about a fifth of the quota.
- **Suggestions** — how many options to ask for, 1 to 5; default 3. The model
  may offer fewer when there are fewer sensible next steps.

## What it sends where

The thread title, your last 10 messages (up to 2,400 characters each) and the
end of the agent's reply (up to 24,000 characters) go to the harness you
picked:

- **Antigravity**: `agy` with only this plugin's instructions and none of its
  file, shell, browser or web tools. It keeps one built-in tool, which manages
  background tasks but can't start one. Each run gets a temporary home folder
  that holds a link to your `agy` sign-in, so your rules, hooks and plugins stay
  out of the prompt and no conversation is saved on the machine. The plugin's
  setup adds about 400 tokens to a run. A default `agy` run adds about 12,000,
  plus your own rules and skills. The prompt goes in on stdin and Google
  receives it under your Antigravity login.
- **Claude Code**: `claude -p --model <model> --effort low` with no tools, no
  MCP servers, no settings files (so no CLAUDE.md or hooks) and no saved
  session. The prompt goes in on stdin and Anthropic receives it under your
  Claude login.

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

Merge to `main`. When the `check` job passes, the `release` job in the CI
workflow tags the next patch version and publishes a GitHub release, unless
only the README, tests, CI files or scripts changed since the last tag. There is no
tag or version bump to do by hand.

The tagged commit sits on top of the `main` commit and sets the version in
`package.json`, so the version on `main` stays behind the latest tag. To
release a minor or major version, set a version above the latest tag in
`package.json` in your pull request. It must be plain `X.Y.Z`; the `check` job
refuses prereleases.

A job releases only what `main` holds when it runs. If a newer commit changed
what ships, that commit's run releases both, so nothing is released while the
newest shipping commit fails its checks.

A `^0.x.y` install range admits patches only, so after a minor bump each
install needs `bb plugin update next-prompt --range '^<version>'`.

bb installs releases from these tags and never accepts a moved tag, so never
move or delete one. Ship a fix as a new version.
