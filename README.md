# nettmon

The network's state, for alerts, at a glance and for the record: a daemon that polls the devices, publishes what it
finds to MQTT and checks it against what normal looks like; and the command-line tools for ports, PoE and wifi that
it shares its code with.

| | |
|---|---|
| **nettmon** | polls each configured device over SNMP every 30 s; publishes its state and its ports' (link, speed, PoE, traffic, errors, supply), and checks the expectations |
| `port-status.js` | every switch and router port in one table: link, speed, PoE, traffic, RouterOS and RouterBOOT versions, supply voltage; `--check` has each device ask MikroTik for a newer RouterOS (installs nothing) |
| `poe-mikrotik.js` | one MikroTik's ports and PoE in detail; turns PoE on, off or power-cycles it, enables and disables ports |
| `wifi-status.js` | every AP's radios and clients in one view, with signal and rates (`--rssi` for the Edimax's signal over SSH); and MAC blocking across the APs: `blocks [<ap>]`, `block-add <ap\|all> <mac> [comment]`, `block-del <ap\|all> <mac>` |
| `wifi-mikrotik.js`, `wifi-edimax.js`, `wifi-tplink.js` | the per-vendor readers `wifi-status.js` uses, runnable on their own (`wifi-tplink.js`: a TP-Link EAP, over its web UI) |
| `wifi-channel.js` | the channel plan: shows it against what the radios are on, applies it, reverts the last apply |
| `wifi-ft.js` | turns 802.11r (fast transition) on or off across the MikroTik APs; `off` restores what `on` changed |

Each tool has a header comment with its usage, and `help`.

One of a small family of MQTT monitor daemons (hostmon, connmon, nasmon, ...) publishing under `system/`.

## MQTT

| topic | retained | |
|---|---|---|
| `system/network/devices/<host>` | yes | each device's state, every round — see below |
| `system/network/summary` | yes | each expectation, met or not, and each group's state, every round — see below |
| `system/network/status` | yes | `online`, or `offline` (the will) once nettmon has gone |
| `system/network/wifi` | yes | the APs' radios and clients, every 5 min — see below |

A device that does not answer is still published, as `"reachable": false` with the error, so the stream only stops
if nettmon itself does.

```json
{ "timestamp": 1795600070, "host": "uh-sw8p4s", "label": "sw8p4s", "reachable": true, "os": "RouterOS",
  "board": "CRS112-8P-4S", "version": "6.49.23", "firmware": "6.49.23", "firmware_upgrade": "6.49.23",
  "uptime": 2917154, "temperature": 53, "voltage": 53.1, "psu1": 0, "psu2": 53.1, "ports_up": 7, "watts": 22.2,
  "ports": [ { "name": "webcam-front", "index": 1, "link": "up", "speed": 1000, "poe": "powered-on", "watts": 6,
               "poe_fault": false, "rx": 78334779826, "tx": 4063951531, "rx_bps": 5210344, "tx_bps": 160220,
               "errors": 0 }, ... ] }
```

- `uptime` is seconds; `voltage` is the board's supply, or the best of its inputs (`psu1`, `psu2`, ...) on a board
  with more than one, since it runs on whichever is fed.
- `on_battery` only for a device with a `battery.<label>` setting: its supply below that means the mains feed is gone.
- Per port: `speed` in Mbps (with the link up); `rx`, `tx` the byte counters (into the port from what it connects,
  and out to it) since the device started; `rx_bps`, `tx_bps` over the last round; `errors` the error counter (in and
  out). `poe`, `watts`, `poe_fault` only on a PoE port; `poe_fault` is any PoE state other than disabled, waiting
  for a load, powered on or PoE-in detected (overload, short circuit, voltage or current too low, ...).
- Fields that do not apply are left out, not null.

## Expectations

What normal looks like, for a device or one of its ports, as conditions on the fields published for it, so anything
published can be expected; or for several, each with its own conditions - a word that isn't a condition starts the
next - so one thing is one check (an AP: its switch port, and the AP itself):

```
expect.<group>.<name>=<device>[:<port>] <field><op><value> ... [<device>[:<port>] <field><op><value> ...]

expect.internet.wan=rbpro:wan link==up speed==1g rx==changing tx==changing errors==steady
expect.links.ulrikashus=rbpro:uplink-ulrikashus link==up speed==1g rx==changing errors==steady
expect.power.mormorshus=rbpro on_battery==false
expect.wifi.hapbelite=sw8p4s:network-wifi-mikrotik_hapbelite link==up poe==powered-on watts>2 rx==changing hapbelite reachable==true uptime>15m temperature<70
expect.wifi.rb911g=rb911g reachable==true uptime>15m rb911g:uplink-mormorshus link==up
```

- ops: `==` `!=` `>` `<` `>=` `<=`; values: a number, `true`/`false` or a word, with units where the field has them:
  `speed` 1g, 100m (Mbps); `uptime` 30s, 15m, 2h, 1d; `rx_bps`, `tx_bps` 500k, 10m, 1g (bits/s).
- counters (`rx`, `tx`, `errors`): `==changing` (it moved within the window) or `==steady` (it did not), the window
  being `changing-window` (default 5m) or its own: `rx==changing/15m` for a quiet port.
- `<port>` is its name, or `#<ifIndex>` for a name with spaces.

A failed `reachable` or `link` is **down** (the thing is gone); any other failure is **degraded** (it works, but not
as it should: a slow link, no traffic, errors, low power, a reboot). A device that does not answer is **down** where
it's expected to answer (`reachable==true`), and anything else read through it is **unknown**: not seen, so not known
to be wrong. A switch that doesn't answer says nothing of what's on its ports, so one hung switch is its own check
down, not every device behind it as well (2026-12-30: a CRS112 whose management hung for six hours, while it switched
on as normal, made eight checks down every time it missed a poll). With several subjects, a check is the worst of
them, ok < unknown < degraded < down, with that one's problems (and `subjects`, all of them; `subject` stays the
first). A group is its worst expectation, the whole its worst group:

```json
{ "timestamp": 1795600070, "state": "degraded",
  "groups": { "internet": "ok", "links": "degraded", "power": "ok", "wifi": "ok", "devices": "ok", "gear": "ok" },
  "checks": [ { "id": "links.ulrikashus", "group": "links", "name": "ulrikashus", "subject": "rbpro:uplink-ulrikashus",
                "ok": false, "state": "degraded", "since": "2026-11-25 11:02:30",
                "problem": "speed is 100M (expected 1g); errors +14 in 5m",
                "values": { "link": "up", "speed": 100, "rx": 28140000000, "rx_bps": 4400000, "errors": 14 } }, ... ] }
```

Failures describe themselves (`problem`); `since` is when the check entered its state; `values` are the fields its
conditions read, and a port's `rx_bps` and `tx_bps` always (its traffic both ways, to show; the port's view: rx is what
came in from what's plugged into it). A counter has a window's grace after nettmon starts before it can be "not changing".

## Wifi

With `wifi.<label>=<host> mikrotik|edimax|tplink [rssi]` lines, nettmon also reads the APs themselves (`wifi-status.js`'s
readers) every `wifi-interval` seconds (default 300), on a loop of its own so a slow AP never holds up the devices:

```json
{ "timestamp": 1795601000, "total": 20, "bands": { "2.4": 18, "5": 2 },
  "aps": [ { "label": "hapbelite", "host": "uh-hapbelite", "reachable": true, "board": "...", "version": "7.24.6",
             "uptime": 1345727, "clients": 4, "rx_bps": 2141, "tx_bps": 17289,
             "radios": [ { "name": "wlan-ulrikashus-5ghz", "band": 5, "channel": 36, "clients": 2, "rx_bps": 0, "tx_bps": 0 }, ... ] },
           ... ],
  "clients": [ { "name": "device-google_nest+hub+gen2", "mac": "dc:e5:5b:42:eb:f0", "ap": "hapbelite",
                 "radio": "wlan-ulrikashus-5ghz", "band": 5, "ssid": "ulrikashus", "signal_dbm": -68,
                 "tx_mbps": 433.3, "rx_mbps": 390, "uptime": 19013 }, ... ] }
```

`total` counts each client once, even one seen on two APs. Names come from devices-known.conf. An AP's `uptime` is in
seconds. A radio's `rx_bps` / `tx_bps` are its traffic over the air since the last round - rx from its clients, tx to them
(its interface's byte counters: a MikroTik's over the API, an Edimax's over SNMP, a TP-Link's from its web UI) - and the AP's, its radios' together;
none until the second round, or after a counter restarts. A WiFi 7 hAP counts its multi-link traffic on the MLD interface,
not the per-band ones (which read 0): together they're still the AP's. A MikroTik is read over
its RouterOS API, which needs `ROUTEROS_USER` / `ROUTEROS_PASS` in the environment: the unit reads them from
`/var/lib/nettmon/credentials` (root only; a read-only user with the `api` and `read` policies is enough). An Edimax
answers SNMP, its signal in % (`signal_pct`); with `rssi`, dBm over SSH as well, which needs `WIFI_PASS` and takes a
dozen seconds a time. A TP-Link EAP (Omada, standalone) has neither a station table in SNMP nor a usable CLI, so it is
read over its web UI's JSON, as its own pages do: `TPLINK_USER` / `TPLINK_PASS`, also from the credentials file. It gives
real dBm, and one rate per client (as `tx_mbps`). Its login locks after repeated failures, so a wrong password stops at once.

`wifi-status.js` polls the same `wifi.*` lines (from `/etc/default/nettmon`, or `NETTMON_CONFIG`), so one edit there
changes the APs for both. That is how an AP is swapped: the TP-Link EAP653 took the Edimax's place on 2026-12-26, on
the same port of the CRS112, and the Edimax's `wifi`, `expect` lines are commented out rather than removed.

## Links' latency

A link's view of the internet, from connmon on the hosts behind it: their internet probes (an HTTP request out, every
few minutes), each on `system/connect/<host>/connectivity` - or, from an older connmon, among its events on
`system/connect/<host>`:

```
connect.<group>.<name>=<host> ...
connect.links.stolpe=vader adsb iotgate bastu
```

adds to that check's `values`, from the probes heard within `connect-stale` (default 15m): `latency_ms`, the best of those
that answered (one slow or busy host doesn't make a slow link), `latency_at` (unix seconds: when that was), `probes` (how
many were heard) and `answered` (how many of them got an answer; none: `latency_at` the newest one's):

```json
"values": { "link": "up", "speed": 1000, "rx_bps": 46000, "tx_bps": 167000, "latency_ms": 36, "latency_at": 1798388211, "probes": 3, "answered": 3 }
```

Shown (huuscon's network page puts it on the link's row), not yet checked: the check's state is still its expectation's, so
nothing alerts on it. A host can be behind more than one link (the washhouse's bastu, behind the pole's too); the best
answer is the link's figure, so a host further out only matters when it's the only one. `--once` doesn't wait for them.

## Alerts

nettmon raises no alerts itself. mqtt-watchdog already turns JSON on MQTT into ntfy and email notifications, with hold
times, reminders and recovery notices, so it alerts on the checks (an array alert, one entity per check) and on any
device field. On the workshop (`mqtt-watchdog.workshop.cfg`):

```
alert.13.name=Network down
alert.13.topic=system/network/summary
alert.13.array=checks
alert.13.key=id
alert.13.field=state
alert.13.equals=down
alert.13.since=since
alert.13.details=problem,subject
```

and the same for `degraded` with a longer hold, `alert.12` on `system/network/devices/+`'s `on_battery`, and a
`topic.N` watch on `system/network/summary`, which goes quiet only if nettmon stops. `unknown` raises nothing: the
device that isn't answering is down in its own check, and that's the alert.

## Configuration

`nettmon.cfg`, plain `key=value`: the MQTT server and topic, the interval, the SNMP community, `device.<label>=<host>`
for each device to poll, `battery.<label>=<volts>` for a device fed from mains and a DC UPS at once, `changing-window`
the `expect.<group>.<name>` lines, `wifi.<label>` with `wifi-interval`, and `connect.<group>.<name>` with `connect-topic` and
`connect-stale`. Installed as `/etc/default/nettmon`; a per-host `nettmon.<hostname>.cfg` is used
instead when present, and is not committed. A config error (a bad condition, an unknown device) stops nettmon at start,
saying which line.

The tools take their credentials from the environment, as before: `ROUTEROS_USER` / `ROUTEROS_PASS` for the
RouterOS API (the wifi tools, PoE control), `WIFI_PASS` for the Edimax, `TPLINK_USER` / `TPLINK_PASS` for a TP-Link EAP.
nettmon reads over SNMP, and needs the RouterOS and TP-Link logins only for the wifi clients (above).
Names for MACs come from `/opt/ostratakenebranna/devices/devices-known.conf` (`DEVICES_KNOWN` overrides it).

## Install

```
make            # syntax check
make test       # one round of polling and the checks, printed
make install    # the daemon and its readers to /usr/local/lib/nettmon, the config to /etc/default/nettmon, the service
make status
```

## License

CC BY-NC-SA 4.0 — see [LICENSE](LICENSE).
