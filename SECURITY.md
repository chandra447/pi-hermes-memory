# Security policy

## Report a vulnerability

Report privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Do not
open a public issue or pull request for a security problem.

Include the version (`package.json`), your Node or Bun version, and steps that reproduce the problem. A failing test or a
sample memory entry helps most.

One maintainer reads reports, so replies can take a few days.

## In scope

- Content scanner bypass. Text that `scanContent` should block (secrets, injection patterns, exfiltration commands, invisible
  Unicode) reaches memory, a skill or a session index.
- Prompt injection into memory. Stored or recalled text escapes the `<memory-context>` fence or changes the system prompt
  after the session snapshot.
- Path traversal. A tool, a skill name, a project name or a config value reads or writes outside the memory directory,
  the project skills directory or the repo's `.agents/skills`, including through symlinks.

## Out of scope

- Bugs in Pi itself or in a model provider. Report those upstream.
- Attacks that need write access to the user's memory directory or home directory.
- Output a user's own model produced from content the user chose to store.

## Supported versions

Only the latest release on npm gets fixes.
