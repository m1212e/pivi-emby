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
- `main.ts`: connects the app to pivi with `defineApp`: one screen with a sidebar (search,
  home, one entry per video library, the account) and a stack of pages beside it (home
  shelves, a library or folder, a show, a movie's details, search results), the home cards,
  and `resolveStream`/`resolveNext`.
- `api.ts`: the Emby HTTP API (dev.emby.media), always under `/emby`. Emby answers in
  PascalCase and the types mirror that wire format as is.
- `playback.ts`: how an item plays, pure and unit tested: the file itself when the TV's
  browser plays it (mp4/mov with H.264 and AAC/MP3/Opus/FLAC, webm with VP9/AV1, the codec
  in the player's `codecs` preference, default audio first), else Emby's HLS
  (`master.m3u8`, H.264/AAC, remuxed or transcoded by the server). Quality tiers are the
  source height plus the usual ones below it, lower tiers are HLS transcodes with `MaxHeight`.
  Text subtitles become WebVTT tracks.
- `auth.ts`: the session (user id, name, token, device id) and a per-profile device id,
  the only things kept in `/storage`.

## What is implemented

- Sign-in with name and password (Enter on the password field signs in), the server's name
  shown, clear errors for a wrong password and an unreachable server, and a token the server
  revoked sends the user back to sign-in.
- Home: Next up and the latest additions of each video library. Music, photo and book
  libraries are left out (no audio playback in pivi).
- Libraries listed flat (all movies, all shows) and paged with infinite scroll, other
  libraries and collections folder by folder.
- A show's page: the next episode to play, every season as a shelf, watched badges and
  progress. A movie's page: facts, overview, play, mark watched, favorite.
- Search as you type, grouped into movies, shows and episodes.
- Playback reports to the server (now playing, stopped), the transcode is stopped when
  the next item starts, an item is marked watched when it plays to the end, and an episode
  continues with the next one (`context` `series:<id>`).
- Dashboard cards: next up and the latest additions, playing directly.

Resume and progress: `resolveStream` answers with `startPosition` from the item's
`UserData.PlaybackPositionTicks` (or the last position the player reported in this run, which
the server may not have yet). `onPlaybackProgress` passes the player's position on to
`/Sessions/Playing/Progress` (playing, paused) and `/Sessions/Playing/Stopped` (stopped, ended),
so Emby keeps the resume point and marks items played the way its own clients do. A detail page
with a saved position offers "Resume" and "Play from start" (session id `<itemId>:start`, which
ignores the position). Nothing is stored locally; `progress.ts` decides when a position is worth
resuming.

## Testing against a server

The unit tests (`bun test`) cover playback decisions. For the rest, point `config.ts` and
`network.domains` at a server reachable over https on port 443 and run `bun run dev`.
A throwaway one: `docker run -p 8096:8096 -v <media>:/media emby/embyserver`, finish the
setup wizard over its API, and put a TLS proxy for a name in `/etc/hosts` in front of it,
running the harness with `NODE_EXTRA_CA_CERTS` set to the proxy's certificate.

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
