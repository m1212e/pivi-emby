# Emby

Browse and watch your Emby media server on the TV. An app for
[pivi](https://github.com/m1212e/pivi).

Home shows what to watch next and what's new, every video library is browsable, shows
play episode after episode, and anything the TV can't play as is gets transcoded by your
server. Subtitles, quality choice, watched state and favorites sync with Emby.

**Point it at your server first**: the pivi sandbox only lets an app reach the hosts its
manifest allows, and that list is fixed at build time. It also only allows https on port
443 to public hostnames, so a server at `http://192.168.1.10:8096` is not reachable:
put it behind a reverse proxy with a certificate (Caddy, nginx, a Cloudflare tunnel) at a
hostname like `emby.example.org`. Set that origin in `config.ts` and the hostname in
`manifest.json`'s `network.domains`, then publish your own image:

```sh
bun install
bun run dev        # run against a fake pivi host, type "help" for commands
bun run validate   # static checks
bun test
bun run image      # bundle the app and build its image with buildah (or podman)
bun run publish -- ghcr.io/<you>/pivi-emby
```

See `AGENTS.md` for what each file does.

Install your build by entering the printed reference on pivi's Apps page. The image is
described by `Containerfile`: your `main.ts`, bundled with tsdown into one file, on Node,
for linux/amd64 and linux/arm64.
