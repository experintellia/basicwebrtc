# basicWebRTC

Private, peer-to-peer voice and video calls for 2–4 people, straight in the browser: share a link, talk. No accounts, no app, and the server never sees or hears your call.

<p align="center">
  <img src="docs/call.png" alt="A call with Alice, Bob and Carol; Carol is muted" width="62%">
  <img src="docs/lobby.png" alt="The start page: name, microphone and camera check before joining" width="34%">
</p>

## What it does

* **Voice first**, with optional camera and screen share
* **End-to-end encrypted**: browsers talk to each other directly (WebRTC, DTLS-SRTP). The server only introduces them; a TURN relay, if needed, only ever sees encrypted packets
* **A room is just a link**: `https://your.server/#roomname=anything`; pick a hard-to-guess name
* **Lobby** to pick your name, mic and camera and check the mic level before joining
* **Closed rooms**: lock the room and newcomers knock; anyone inside can let them in or turn them away
* Text chat, per-person volume (right-click a person, 0–150 %), picture-in-picture, a chime when someone joins or leaves
* Dark mode, keyboard and screen-reader friendly, works on phones (Chrome, Firefox, Edge, Safari)

## How this fork differs

This is a fork of [cracker0dks/basicwebrtc](https://github.com/cracker0dks/basicwebrtc), rebuilt around one goal: **calls for 2–3 people that reliably connect and stay connected**, with as little code as possible.

* **Survives bad networks**: switching wifi ↔ mobile data, short outages and dropped peers recover on their own (ICE restarts, fresh TURN credentials, rejoin within 15 s keeps your seat)
* **TURN done right**: short-lived credentials signed by the server, TCP and TLS on port 443 for networks that block UDP, and the TURN secret kept out of git
* **New UI**: lobby, closed rooms with knocking, chat, per-person volume, dark mode, accessibility
* **Tested**: an end-to-end suite drives real browsers: the full suite in headless Chromium, including dropping UDP mid-call, plus Chromium↔Firefox and Chromium↔Safari calls in CI
* **Smaller and safer**: one runtime dependency (socket.io), plain DOM, no build step; the server only serves `web/` and limits rooms to 4 seats

## Self-hosting

You need Node.js 22+ and, for calls outside one network, HTTPS and a TURN server.

### 1. Run it

```bash
git clone https://github.com/experintellia/basicwebrtc && cd basicwebrtc
npm ci --omit=dev
node server.js
```

Open http://localhost:3001. Other devices need **https**: browsers only allow mic and camera on https or localhost.

Or with Docker (create `iceservers.json` first, see step 3; until then a copy of the example works):

```bash
cp -n iceservers.example.json iceservers.json
docker build -t basicwebrtc .
docker run -d --restart=always -p 3001:3001 -v "$PWD/iceservers.json:/opt/app/iceservers.json:ro" basicwebrtc
```

Settings (environment variables):

| Variable | Default | |
|---|---|---|
| `listen_ip` | `0.0.0.0` | address to listen on |
| `listen_port` | `3001` | port to listen on |
| `ICESERVERS_FILE` | `./iceservers.json` | STUN/TURN config, see step 3 |

### 2. HTTPS via a reverse proxy

nginx, serving the app under `/basicwebrtc/` (WebSocket upgrade needed for signaling):

```nginx
location /basicwebrtc/ {
	resolver 127.0.0.1 valid=30s;
	proxy_set_header HOST $host;
	proxy_http_version 1.1;
	proxy_set_header Upgrade $http_upgrade;
	proxy_set_header Connection upgrade;
	proxy_pass http://127.0.0.1:3001/;
}
```

Or Caddy, which gets the certificate and proxies WebSockets on its own:

```caddy
call.example.com {
	reverse_proxy 127.0.0.1:3001
}
```

Under a subpath instead, like the nginx example (`handle_path` strips the prefix):

```caddy
example.com {
	handle_path /basicwebrtc/* {
		reverse_proxy 127.0.0.1:3001
	}
}
```

### 3. TURN server

Calls go peer to peer whenever they can. But two phones on mobile data (carrier-grade NAT), a symmetric NAT or a network that blocks UDP can only connect through a TURN relay. Without one such calls never connect, and the tile says "no relay configured: some networks can't connect".

Run [coturn](https://github.com/coturn/coturn) on a **second server** (it listens on 443, which many firewalls allow). With Docker, for a server at 10.10.10.10 named turn.example.com with a Let's Encrypt certificate:

```bash
docker run -d --net=host --restart=always -v /etc/letsencrypt/live/turn.example.com/fullchain.pem:/etc/ssl/turn_server_cert.pem:ro -v /etc/letsencrypt/live/turn.example.com/privkey.pem:/etc/ssl/turn_server_pkey.pem:ro rofl256/turnserver usernameAdmin passwordAdmin realm "10.10.10.10" "10.10.10.10" "10.10.10.10" authSecret
```

Change the admin username, password and `authSecret`. More options: [turn-server-docker-image](https://github.com/cracker0dks/turn-server-docker-image).

Then copy `iceservers.example.json` (public STUN only) to `iceservers.json` and add your TURN server. `turnServerCredential` is the `authSecret` from above; the server turns it into short-lived credentials for each client, so the secret never reaches a browser:

```json
[
    {
        "urls": "stun:turn.example.com:443"
    },
    {
        "urls": ["turn:turn.example.com:443", "turn:turn.example.com:443?transport=tcp", "turns:turn.example.com:443?transport=tcp"],
        "turnServerCredential": "authSecret",
        "username": "webrtcuser"
    }
]
```

* `?transport=tcp` lets clients on UDP-blocked networks connect.
* `turns:` (TURN over TLS) gets through firewalls that inspect traffic and drop plain TURN over TCP. It needs the certificate mounted above; the image rewrites its coturn config on every start, so `cert=`/`pkey=` edits don't stick. Restart the container after a renewal.

Restart basicwebrtc after changing `iceservers.json`. Without the file it still runs, with public STUN only.

### Upgrading from an older version

Older versions tracked `iceservers.json` in git, so a plain `git pull` deletes yours. Keep a copy:

```bash
cp iceservers.json ~/ && git checkout iceservers.json && git pull && cp ~/iceservers.json .
```

Those versions also committed the TURN secret: change `authSecret` (coturn) and `turnServerCredential`, and add the TCP and TLS urls shown above.

## Development

```bash
npm ci
npm test
```

The tests run the real server and headless Chromium with fake camera and mic (see `test/`). Changes are test-driven; open work is tracked in [issues](https://github.com/experintellia/basicwebrtc/issues).

## Credits

Originally by [cracker0dks](https://github.com/cracker0dks/basicwebrtc). MIT licensed, see [LICENSE](LICENSE).
Icons: [Font Awesome Free](https://fontawesome.com) 5.13.1 (CC BY 4.0), as an SVG sprite in `web/index.html`, see `web/icons-LICENSE.txt`.
