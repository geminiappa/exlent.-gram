# Exlent voice/video calls — TURN setup

Exlent uses WebRTC for audio/video and Socket.IO for authenticated call signaling. STUN is enabled as a fallback. For reliable calls across carrier NATs, strict firewalls and networks that block UDP, configure a public TURN relay.

## Important hosting split

Keep the Exlent web app and Socket.IO signaling on Render. Run TURN on a separate VPS with a public IPv4 address. Render web services expose their public HTTP/WebSocket listener on one port; a TURN relay needs public UDP/TCP listeners and a UDP relay port range.

## Coturn (Ubuntu VPS)

Install:

```bash
sudo apt update
sudo apt install coturn
```

Enable the service in `/etc/default/coturn`:

```ini
TURNSERVER_ENABLED=1
```

Create a long random shared secret (keep it private; do not commit it):

```bash
openssl rand -hex 32
```

Example `/etc/turnserver.conf` (replace the example host, public IP, and secret):

```ini
listening-port=3478
tls-listening-port=5349
alt-tls-listening-port=443
listening-ip=0.0.0.0
relay-ip=YOUR_VPS_PUBLIC_IPV4
external-ip=YOUR_VPS_PUBLIC_IPV4
realm=turn.example.com
fingerprint
use-auth-secret
static-auth-secret=REPLACE_WITH_LONG_RANDOM_SECRET
total-quota=200
user-quota=12
stale-nonce
no-multicast-peers
no-loopback-peers
min-port=49160
max-port=49200
# Add these after installing a valid TLS certificate for turn.example.com:
cert=/etc/letsencrypt/live/turn.example.com/fullchain.pem
pkey=/etc/letsencrypt/live/turn.example.com/privkey.pem
no-tlsv1
no-tlsv1_1
```

Open these inbound firewall ports on the VPS and its provider firewall:

- UDP 3478 (TURN/STUN)
- TCP 3478 (TURN over TCP)
- TCP 5349 and TCP 443 (TURN over TLS; 443 is useful on restrictive networks)
- UDP 49160–49200 (media relay range configured above)

Use a DNS A record such as `turn.example.com` pointing to the VPS. Obtain a valid TLS certificate before enabling TURN/TLS. Restart and inspect coturn:

```bash
sudo systemctl enable --now coturn
sudo systemctl restart coturn
sudo journalctl -u coturn -f
```

## Render environment variables

Set these on the existing Exlent web service:

- `TURN_URLS`: comma-separated URLs, for example `turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:5349?transport=tcp,turns:turn.example.com:443?transport=tcp`
- `TURN_SHARED_SECRET`: exactly the same value as coturn's `static-auth-secret`
- `TURN_TTL_SECONDS`: optional; defaults to 3600

The backend creates short-lived TURN credentials per signed-in user. Never put the shared secret in frontend code or a public repository.

## Test checklist

1. Sign in on two different devices/accounts.
2. Start an audio call, accept it, verify two-way audio, mute and hang up.
3. Repeat with video and camera toggle.
4. Repeat with one device on mobile data and the other on Wi-Fi.
5. In browser WebRTC diagnostics, verify the selected candidate pair is `relay` when testing TURN.
6. Test from the actual Russian carriers and ISPs used by your audience. No single hosting or TURN setup can guarantee access when a provider or regulator blocks the app domain, server IP, or network transport.
