# CrossGhost server

This is the server behind [CrossGhost](https://github.com/ReisMiner/hitman-crossghost), the mod that lets Epic Games and Steam players play HITMAN 3 Ghost Mode together. One Node.js process serves the game backend, the room code API and a UDP relay that carries the game traffic between both players.

There are two public servers. The EU server runs at https://hitmanghost.ramon.cc and is the default in the mod. The US server at https://gm.hitmaps.com is hosted by HITMAPS. Players can pick either one in the mod settings.

The server is a fork of [LocalGhost](https://gitlab.com/grappigegovert/localghost) by grappigegovert. Players do not need to install it. They only install the CrossGhost mod as described on https://hitmanghost.ramon.cc, and the mod connects the game to the server by itself.

## Install for local use

You need Node.js 22. Install the dependencies once and start the server from the `Server` folder:

```sh
cd Server
npm ci --omit=dev
PUBLIC_ORIGIN=http://127.0.0.1:47047 PORT=47047 npm start
```

The game only talks to servers that are listed in the mod. To test a local server, add `http://127.0.0.1:47047` to the server list of the mod and build your own DLL (see Connect the mod below).

## Deployment

The easiest way to deploy is Docker Compose. Clone the repository on your server and run this in its root folder:

```sh
docker compose up -d --build
```

This starts one container called `crossghost` with two ports:

- TCP 47047 is the HTTP server. Put an HTTPS reverse proxy such as Caddy or nginx in front of it and forward the whole domain to this port with the paths unchanged.
- UDP 30002 is the game relay. It must be reachable from the internet directly and cannot go through the HTTP proxy. Open it in your firewall.

The domain must point to the same machine for HTTP and UDP. Players never need to open ports themselves.

The defaults are set up for hitmanghost.ramon.cc. For your own domain, create a `.env` file next to `compose.yaml`:

```sh
PUBLIC_ORIGIN=https://ghost.example.com
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUBLIC_ORIGIN` | `https://hitmanghost.ramon.cc` | Public address of the server, without a path |
| `HTTP_PORT` | `47047` | Host port of the HTTP server |
| `RELAY_PORT` | `30002` | Host port of the UDP relay, also sent to players |
| `TRUST_PROXY` | `single` | Which proxy is trusted for the client address used in rate limits. `single` trusts one proxy in front of the server. `loopback` and `none` also work |

All URLs the server sends to the game use `PUBLIC_ORIGIN`, no matter which host name the request came in on. If the origin uses HTTPS, the proxy must have a valid certificate. If it uses HTTP, the proxy must not redirect HTTP to HTTPS, because the mod does not follow redirects.

Check that everything works:

```sh
docker compose ps
docker compose logs --tail=100
curl --fail https://ghost.example.com/healthz    # returns ok
```

### Updates and backups

To update, pull the new code and run `docker compose up -d --build` again. Open rooms are kept in memory and end when the container restarts, so update when nobody is playing.

Player profiles are stored in the Docker volume `localghost_userdata`. It kept its old name so that profiles from before the rename are not lost. `docker compose down` keeps the volume. `docker compose down -v` deletes it. To make a backup, run:

```sh
docker compose stop crossghost
docker compose run --rm --no-deps -T crossghost tar -C /app/userdata -czf - . > userdata-backup.tar.gz
docker compose start crossghost
```

## Connect the mod

The mod only offers servers that are built into it. To add your server, add an entry to `src/backend/servers.h` in the CrossGhost mod and build a new DLL. The README of the mod explains this step. The origin in the mod must be exactly the same as `PUBLIC_ORIGIN`, including the scheme and the port. Otherwise Host fails with a configuration mismatch. Both players must use the same server.

## Tests

The tests for the room API and the relay need Node.js 22. Run `npm ci` and then `npm test` in the `Server` folder.

## Project layout

- `Server/serb.js` starts the HTTP server and the UDP relay.
- `Server/components/ghostRooms` has the room API and the relay.
- `Server/contractdata` has the Ghost Mode contract of every map.
- `Server/menudata` has the game menus and the list of maps in Invite Player.
- `Server/static/index.html` is the player instruction page.
- `Patcher` is the old LocalGhost patcher. CrossGhost does not need it.
- `docs` has notes about the maps and the room protocol.

## Credits and license

The original LocalGhost code was written by grappigegovert with help from AnthonyFuller1, rdil, mike-koch, hardIware and Notex. All code is under the zlib license, which you can find in the LICENSE file.
