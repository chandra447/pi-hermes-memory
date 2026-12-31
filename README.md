<div align="center">

<img src="docs/images/logo.svg" alt="Pi Hermes Memory" width="96" height="96">

# Pi Hermes Memory

**Persistent memory, session search and reusable skills for the Pi coding agent**

[![omp status](https://omppackages.com/badge/pi-hermes-memory.svg)](https://omppackages.com/packages/pi-hermes-memory)
[![CI](https://github.com/chandra447/pi-hermes-memory/actions/workflows/ci.yml/badge.svg)](https://github.com/chandra447/pi-hermes-memory/actions/workflows/ci.yml)

**[Documentation](https://chandra447.github.io/pi-hermes-memory/)** · [Getting started](https://chandra447.github.io/pi-hermes-memory/getting-started/) · [How it works](https://chandra447.github.io/pi-hermes-memory/architecture/) · [Benchmarks](https://chandra447.github.io/pi-hermes-memory/performance/) · [Contributing](https://chandra447.github.io/pi-hermes-memory/contributing/)

</div>

Pi forgets everything when a session ends. This extension keeps project decisions, preferences and hard-won fixes in local Markdown files, indexes them with your past conversations in SQLite, and lets the agent search them in later sessions.

## Quick start

```bash
pi install npm:pi-hermes-memory
```

Then, inside Pi:

```text
/memory-maintenance      # check background indexing and consolidation
/memory-index-sessions   # explicitly import past conversations
/learn-memory-tool       # a short tour of the memory tools
```

Ask the agent to remember something, start a new session and ask for it back. Requires Node 22.19 or newer, or Bun. See [Getting started](https://chandra447.github.io/pi-hermes-memory/getting-started/) for DeepSeek Harness, upgrades and local development installs.

## What you get

| | |
|---|---|
| 🧠 **Memory** | Global, per-project and user-profile facts in plain Markdown you can edit. [Guide](https://chandra447.github.io/pi-hermes-memory/memory/) |
| 🔍 **Session search** | Full-text search across every past conversation. [Guide](https://chandra447.github.io/pi-hermes-memory/sessions/) |
| 📚 **Skills** | Reusable procedures stored as Pi-native `SKILL.md` files. [Guide](https://chandra447.github.io/pi-hermes-memory/skills/) |
| ⚡ **Background learning** | Periodic review, correction detection and consolidation of oversized stores. [Guide](https://chandra447.github.io/pi-hermes-memory/learning/) |
| 🛡️ **Content scanning** | Secrets and prompt-injection patterns are blocked before anything is stored. [Storage and privacy](https://chandra447.github.io/pi-hermes-memory/storage/) |
| 💾 **Local only** | Everything lives under `~/.pi/agent/`. Nothing is sent anywhere except the model calls Pi already makes. |

In an interactive session, use `memory_patch` to edit one fact without resending the entry.
For example, `{"target":"project","old_text":"npm test","new_text":"pnpm test"}` changes only the matching fragment.
The match must be unique, including across lines and overlapping occurrences. An empty `new_text` deletes the fragment;
use `memory_remove` for a whole entry. Ambiguous edits, entry separators and duplicate results are refused.
If another writer changes the matched entry, read it again before retrying. Background maintenance tools are unchanged.

All commands and settings are in the [command reference](https://chandra447.github.io/pi-hermes-memory/commands/) and [configuration reference](https://chandra447.github.io/pi-hermes-memory/configuration/).

## Pairs well with pi-shake

This extension remembers things between sessions. [pi-shake](https://github.com/chandra447/pi-shake), from the same author, makes room within one: `/shake` replaces old tool output with short pointers and keeps your conversation. The model can read any original back.

```bash
pi install npm:@chandra447/pi-shake
```

[Try the interactive demo](https://chandra447.github.io/pi-shake/). If you use omp, `/shake` is already built in.

## Reliability

<a href="https://effect.website/"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/effect-white.svg">
  <img src="docs/images/effect-black.svg" alt="Effect" width="110">
</picture></a>

Background work uses [Effect](https://effect.website/) for deadlines, cancellation and cleanup. A memory write takes a cross-process lock, publishes atomically and reads the file back before reporting success. Startup integrity checks run in a worker, and live indexing never waits more than 25 ms for another writer. CI runs the full suite and an upgrade from the previous release on Linux and Windows.

Measured results and how to reproduce them: [Performance and reliability](https://chandra447.github.io/pi-hermes-memory/performance/). Design rationale: [RFC 0001](docs/rfcs/0001-effect.md).

## Contributing

Behavior is specified with [OpenSpec](https://openspec.dev/) under `openspec/specs/`. Start with the [contributor guide](https://chandra447.github.io/pi-hermes-memory/contributing/).

```bash
git clone https://github.com/chandra447/pi-hermes-memory.git && cd pi-hermes-memory
npm install
npm run check && npm test       # or, with mise: mise run check && mise run test
```

## Credits

Ported from the [Hermes agent](https://github.com/nousresearch/hermes-agent) by Nous Research: its memory store, content scanner, background review loop and prompt fencing.

## License

MIT · [Changelog](CHANGELOG.md)
