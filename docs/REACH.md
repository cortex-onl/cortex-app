# Reach the host on a private network

The host listens on `127.0.0.1` unless you name another address. This page is how to reach it from a phone on a Tailscale or WireGuard network you already run. Cortex does not open a tunnel and does not forward a port for you.

The host speaks plain HTTP. Do not bind it to a public address, do not pass `0.0.0.0`, and do not forward a router port to it. A client that can reach the host and pass its Host check can use an owner token or a device token within its scopes.

## Bind the host

These examples use IPv4. `ADDR` is the private-network IPv4 address of this machine, such as its Tailscale address. `NAME` is the Host name the phone will send. Use `ADDR` when the phone opens `http://ADDR:7717`. Pass `--allow-host NAME` when the phone uses a different name, such as a MagicDNS name. The listen address is already accepted as a Host name. The same names can be listed in `allow_hosts` in the host `config.json`.

From a checkout:

```sh
node packages/host/src/cli.js serve --listen ADDR --port 7717 --allow-host NAME
```

`--port` and `CORTEX_HOST_PORT` select the port. When both are absent, the port is 7717. When you start the host this way, it prints a warning that the address is reachable from other machines.

Leave the default listen in place when you only use the host on that same machine:

```sh
node packages/host/src/cli.js serve
```

## Address for the phone

The `url` command prints the browser address with a `#token=` fragment. It uses `CORTEX_HOST_TOKEN` when nonempty. Otherwise it uses the trimmed contents of the host token file, with an empty value if the file cannot be read. It uses `CORTEX_HOST_URL` when set, or `http://127.0.0.1` with `CORTEX_HOST_PORT` or port 7717. When starting the host with `serve --port N`, give the client the matching `CORTEX_HOST_URL` or, for loopback, set `CORTEX_HOST_PORT=N`. Set `CORTEX_HOST_URL` to the private-network URL before you print a link for the phone.

```sh
CORTEX_HOST_URL=http://ADDR:7717 node packages/host/src/cli.js url
```

By default that link carries the owner token. It is not a pairing code. Open it in a browser that can reach `ADDR`.

`pair` asks the running host for a one-time phone link, a browser link, and a QR for the phone link. The CLI sends `CORTEX_HOST_URL` as the address it calls. The links use the Host header of that call, or `public_origin` in `config.json` when you set one.

```sh
CORTEX_HOST_URL=http://ADDR:7717 node packages/host/src/cli.js pair --scopes read,approve --name "Phone"
```

For an invitation with read scope, scan the QR with the iPhone Camera app or paste the phone link into Cortex. For a browser, open the browser link. Each invitation expires and works once. When pairing scopes are omitted, the host uses read and approve if the issuer holds both. The admin-only Devices screen preselects admin.

When the package bin `cortex-host` is on `PATH`, the same subcommands are `cortex-host serve`, `cortex-host url` and `cortex-host pair`. A source checkout does not put that name on `PATH` by itself. Use `node packages/host/src/cli.js` there.

## What this does not do

This does not encrypt HTTP. On a network you do not control, terminate TLS in front of the host and set `public_origin` to that exact `https` origin so pairing links keep `https`. The host still checks Host names and requires a token for authenticated operations.

This does not add a managed relay.
