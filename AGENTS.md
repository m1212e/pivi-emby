# Emby, a pivi app

This is an app for pivi, a TV box. It is a small program that the pivi host runs in a sandbox and
talks to over JSON-RPC on stdin/stdout. It sends data (home cards, screens as a tree of nodes)
and answers requests (resolve a stream). The host renders everything.

**Read `node_modules/@pivi/sdk/skills/pivi-app/SKILL.md` first.** It is the guide to building a
pivi app, and `node_modules/@pivi/sdk/skills/pivi-app/references/protocol.md` is the exact
protocol. The comments in `node_modules/@pivi/sdk/src/*.ts` are the specification of every field.

## Files

- `manifest.json`: what the app is, which features it implements, and which hosts it may reach
  (`network.domains`). Every host the app contacts must be listed, or it fails silently in pivi.
  For this app the entry is the media server's own hostname, which its owner must set
  (see README.md) and publish their own image for.
- `config.ts`: the server's origin, kept next to the manifest so both change together.
- `main.ts`: connects the app to pivi with `defineApp`: the libraries, search, series and
  sign-in screens and the home cards.
- `api.ts`: the Emby HTTP API (emby.org/docs/api): libraries, items, seasons, episodes,
  the direct stream of an item and the account's name-and-password sign-in.
- `auth.ts`: the session (access token and user id), the only thing kept in `/storage`.

## What is implemented

Sign-in with the account's name and password, libraries, a library's content, a series page
with its seasons' episodes, search, and playback of any episode or movie via its direct
stream (`/Videos/{id}/stream?Static=true`, no transcoding: the host's player decodes it).

Not implemented: multiple servers, the next-up row, watch progress.

## Commands

- `bun install`
- `bun run dev`: run the app against a fake pivi host. Try `status`, `dashboard`, `screen main`,
  `stream <id>`, `domains`, `problems`. `bun run dev -- --exec "domains"` runs commands once
  and exits non-zero when the host would reject something.
- `bun run validate`: static checks. `bun test`, `bun run typecheck`.
- `bun run image`: bundle the app and build its image from `Containerfile` with buildah (or podman).
- `bun run publish -- <registry>/<repository>`: build and push to any OCI registry, tagged with
  the manifest version and `latest`. Credentials: `PIVI_REGISTRY_USERNAME` and
  `PIVI_REGISTRY_PASSWORD`, or `docker login`.

## Tools for agents

`pivi-app mcp` serves the dev harness as MCP tools (validate, start, status, screen, event,
stream, domains, problems, logs, build), registered for Claude Code in `.mcp.json`.
`bun run dev -- --preview` also shows the screens in a browser.

## Rules

- The app is bundled into one file with tsdown and runs on Node (`Containerfile`), and
  `bun run dev` runs that same bundle on Node. Use web standards and `node:` built-ins: no
  `Bun.*`, no `Deno.*`. Bun is the package manager and test runner, not an API.
- Never write to stdout: it is the protocol channel. Use `app.log` or `console.error`.
- Declare a feature for every handler you add, and add every contacted host to `network.domains`.
- Run `bun run dev` and check `problems` and `domains` after every change that touches the network
  or what the app publishes.
