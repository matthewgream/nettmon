#!/usr/bin/env node
//
// wifi-status.js — one view of every AP on the network: what each radio is doing, and
// every associated client in a single table.
//
// Replaces wifi-status.sh, which ran wifi-mikrotik.js and wifi-edimax.js back to back and
// left you reading four separate headers and four separate client tables. The useful
// questions cut across APs — where is this client, which AP is it on, is it on the band I
// expect, is the same client associated to two APs at once — and none of them are easy to
// answer from output that is grouped by AP.
//
// So the client table is ONE table with a Device column, sorted by client name. Sorting by
// name rather than by AP is deliberate: it puts a client that appears on two APs on adjacent
// rows, which is how a ping-ponging client becomes visible rather than something you have to
// notice across two screens of output.
//
//   Usage:
//     ./wifi-status.js                          radios and clients across all configured APs
//     ./wifi-status.js json                     the same data as JSON, for piping
//     ./wifi-status.js blocks [<ap>] [json]     the MAC block lists, on one AP or all of them
//     ./wifi-status.js block-add <ap|all> <mac> [comment...]
//     ./wifi-status.js block-del <ap|all> <mac>
//     ./wifi-status.js help
//
//   <ap> is a label (hapbelite, omnitik, rb911g, eap653 or edimax) or a host. Every AP broadcasts
//   the same SSID, so a client blocked on one AP just joins another: `all` is usually the one you want.
//
//   The APs are nettmon's: the wifi.<label>=<host> <kind> lines of its config (NETTMON_CONFIG, default
//   /etc/default/nettmon), so the daemon and this tool follow one list, and swapping an AP (the Edimax
//   and the TP-Link EAP653 that stands in for it) is one edit there. Without that file, a built-in list.
//
//   Live view:  watch -n5 ./wifi-status.js
//
//   Environment:
//     ROUTEROS_USER / ROUTEROS_PASS   RouterOS API credentials (required)
//     WIFI_USER / WIFI_PASS           Edimax admin credentials (its dBm reading, and its blocks)
//     TPLINK_USER / TPLINK_PASS       TP-Link EAP web login (everything it reports comes that way)
//     NETTMON_CONFIG                  nettmon's config, for its wifi.* lines (the APs)
//     DEVICES_KNOWN                   devices-known.conf
//
// Blocking: on the MikroTiks a block is an access-list entry placed at the top of the list.
// On the wave2 hAP that is action=reject; on the legacy OmniTik and RB911G it is
// authentication=no. A block on a MikroTik also disconnects the client if it is connected.
// On the Edimax a block is an entry in its MAC filter, which must already be in Blacklist mode.
// Each Edimax change takes ~25s and restarts its radios, so all of its clients reconnect.
// On a TP-Link EAP a block is an entry in its blocked-client list: at once, no restart, and a
// connected client is disconnected. See the MAC blocking sections in wifi-mikrotik.js,
// wifi-edimax.js and wifi-tplink.js.
//
// Each AP is read concurrently — they are separate connections, so nothing races. Within a
// single RouterOS box the reads stay sequential, for the reason wifi-mikrotik.js documents.
//
// An AP that is unreachable is reported in place and the rest still print: a box being down
// is exactly when you want to see what the others are carrying.

const mikrotik = require('./wifi-mikrotik.js');
const edimax = require('./wifi-edimax.js');
const tplink = require('./wifi-tplink.js');
const { nameFor, loadKnownDevices } = require('./devices-known.js');

const KINDS = ['mikrotik', 'edimax', 'tplink'];

// The APs to poll. `label` is what appears in the Device column — short on purpose, because
// it repeats on every client row; the full host is shown once in the Devices table.
const BUILT_IN = [
    { host: 'uh-hapbelite', label: 'hapbelite', kind: 'mikrotik' },
    { host: 'st-rbomnitikpg-5hacd', label: 'omnitik', kind: 'mikrotik' },
    { host: '192.168.0.29', label: 'rb911g', kind: 'mikrotik' },
    { host: 'EAP653-F0-09-0D-F6-D4-64', label: 'eap653', kind: 'tplink' },
];

// nettmon's wifi.<label>=<host> <kind> [rssi] lines, the same list the daemon polls; null without its config.
function configuredAps(file = process.env.NETTMON_CONFIG || '/etc/default/nettmon') {
    let text;
    try {
        text = require('fs').readFileSync(file, 'utf8');
    } catch {
        return null;
    }
    const aps = [];
    for (const line of text.split('\n')) {
        const m = /^\s*wifi\.([^=\s]+)\s*=\s*(\S+)(?:\s+(\S+))?/.exec(line);
        if (!m) continue;
        const kind = m[3] || 'mikrotik';
        if (KINDS.includes(kind)) aps.push({ host: m[2], label: m[1], kind });
    }
    return aps.length ? aps : null;
}

// Here, interactively, the Edimax is always read with rssi: an SSH login to a 2008-vintage dropbear
// (~12s) is the only way to get dBm out of it, worth it because dBm is the column compared across APs.
const DEVICES = (configuredAps() || BUILT_IN).map((d) => (d.kind === 'edimax' ? { ...d, rssi: true } : d));

// The loser of the race must be cleared. A pending setTimeout keeps the event loop alive, so
// leaving it behind means the process sits there after the report has printed, until the
// longest timeout expires — which looks exactly like a hang.
function withTimeout(p, ms, what) {
    let timer;
    const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what}: timed out after ${ms / 1000}s`)), ms);
    });
    return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

// A channel number is more use than a frequency when comparing APs, but the Edimax reports
// only the channel and MikroTik only the frequency, so derive whichever is missing.
const freqOf = (channel, band) => (band === 2.4 ? 2407 + 5 * channel : 5000 + 5 * channel);
// The Edimax station table spells uptime out ("16 hours 57 min 8 secs") while RouterOS uses
// "16h57m1s". Two formats in one column is unreadable, so normalise onto the compact one.
function compactUptime(v) {
    if (!v) return null;
    const s = String(v);
    if (/^\d+[dhms]/.test(s)) return s; // already compact
    const g = (re) => {
        const m = s.match(re);
        return m ? Number(m[1]) : 0;
    };
    const d = g(/(\d+)\s*day/),
        h = g(/(\d+)\s*hour/),
        m = g(/(\d+)\s*min/),
        sec = g(/(\d+)\s*sec/);
    return (d ? `${d}d` : '') + (d || h ? `${h}h` : '') + (d || h || m ? `${m}m` : '') + `${sec}s`;
}

const bandOf = (freq) => (freq >= 2400 && freq < 2500 ? 2.4 : freq >= 5900 ? 6 : freq >= 5000 ? 5 : null);

// ---------------------------------------------------------------- collection

async function readMikrotik(dev) {
    const r = await withTimeout(mikrotik.readClients({ host: dev.host }), 45000, dev.label);
    const byIface = {};
    for (const radio of r.radios) if (radio.freq) byIface[radio.name] = radio;
    // An extra SSID rides on its master's radio: the band comes from the master, the SSID is its own.
    for (const radio of r.radios) if (radio.slave && byIface[radio.master]) byIface[radio.name] = { ...byIface[radio.master], ssid: radio.ssid };

    return {
        ...dev,
        board: r.sys.board,
        version: r.sys.version ? r.sys.version.replace(/ \(.*\)/, '') : null,
        uptime: r.sys.uptime,
        stack: r.stack || (r.path || '').replace('/print', ''),
        radios: r.radios.map((radio) => ({
            name: radio.name,
            mac: radio.mac,
            channel: radio.channel,
            freq: radio.freq,
            band: radio.freq ? bandOf(radio.freq) : null,
            width: radio.width,
            proto: radio.proto,
            power: radio.txPower,
            noise: radio.noise,
            ccq: radio.ccq,
            peers: radio.peers,
            slave: radio.slave,
            disabled: radio.disabled,
            rx_bytes: r.traffic && r.traffic[radio.name] ? r.traffic[radio.name].rx : null, // over the air: from its clients
            tx_bytes: r.traffic && r.traffic[radio.name] ? r.traffic[radio.name].tx : null, // ... to them
        })),
        clients: r.clients.map((c) => {
            const mac = mikrotik.pick(c, 'mac-address');
            const iface = mikrotik.pick(c, 'interface');
            const radio = byIface[iface];
            // A Wi-Fi 7 client using MLO is registered on the MLD interface, which has no radio
            // of its own, so its bands come from the registration's band field, e.g.
            // "5ghz-be,2ghz-be". The same field covers any other interface not found in byIface.
            const regBands = [...String(mikrotik.pick(c, 'band') || '').matchAll(/(\d+(?:\.\d+)?)ghz/g)].map((m) => (m[1] === '2' ? 2.4 : Number(m[1])));
            return {
                device: dev.label,
                name: nameFor(mac, r.known),
                mac,
                radio: iface,
                band: radio ? bandOf(radio.freq) : regBands.length === 1 ? regBands[0] : null,
                ...(regBands.length > 1 ? { mlo: true, bands: regBands } : {}),
                // The legacy registration table has no ssid field, so fall back to the one the
                // radio itself advertises rather than printing '-' for every legacy-stack client.
                ssid: (mikrotik.pick(c, 'ssid') ?? '') || (radio ? radio.ssid : null) || null,
                signal: mikrotik.fmtSignal(mikrotik.pick(c, 'signal', 'signal-strength', 'rx-signal')),
                tx: mikrotik.fmtRate(mikrotik.pick(c, 'tx-rate')),
                rx: mikrotik.fmtRate(mikrotik.pick(c, 'rx-rate')),
                uptime: mikrotik.pick(c, 'uptime'),
            };
        }),
    };
}

async function readEdimax(dev) {
    // Longer budget than the MikroTiks: the dBm reading is an interactive SSH session with
    // fixed delays between commands, not a query.
    const r = await withTimeout(edimax.readClients({ host: dev.host, rssi: dev.rssi }), dev.rssi ? 90000 : 30000, dev.label);
    return {
        ...dev,
        board: (r.sysDescr || 'Edimax').split(/[,(]/)[0].trim(),
        version: null,
        uptime: compactUptime(r.uptime),
        stack: 'snmp',
        radios: r.radios.map((radio) => ({
            name: radio.name,
            mac: radio.mac,
            channel: radio.channel || null,
            freq: radio.channel ? freqOf(radio.channel, radio.band_ghz) : null,
            band: radio.band_ghz,
            // Width, protocol, tx power, noise floor and CCQ are simply not in this firmware's
            // MIB — blank here means unavailable, not zero. See wifi-edimax.js.
            width: null,
            proto: null,
            power: null,
            noise: null,
            ccq: null,
            peers: r.clients.filter((c) => c.radio === radio.name).length,
            disabled: radio.disabled,
            rx_bytes: radio.rx_bytes ?? null, // over the air: from its clients
            tx_bytes: radio.tx_bytes ?? null, // ... to them
        })),
        clients: r.clients.map((c) => ({
            device: dev.label,
            name: c.name,
            mac: c.mac,
            radio: c.radio,
            band: c.band_ghz === '2' ? 2.4 : Number(c.band_ghz) || null,
            ssid: c.ssid || null,
            // Prefer real dBm when the SSH reading got it; the SNMP percentage is a vendor
            // scale that is not comparable with the MikroTiks' dBm, so it is labelled as %.
            signal: c.rssi_dbm != null ? `${c.rssi_dbm}dBm` : c.signal_pct != null ? `${c.signal_pct}%` : '-',
            tx: '-', // not exposed by this firmware, by any route
            rx: '-',
            uptime: compactUptime(c.uptime),
        })),
    };
}

async function readTplink(dev) {
    const r = await withTimeout(tplink.readClients({ host: dev.host }), 45000, dev.label);
    return {
        ...dev,
        board: r.board,
        version: r.version,
        uptime: r.uptime,
        stack: 'web',
        radios: r.radios.map((radio) => ({
            name: radio.name,
            mac: radio.mac, // not reported: see wifi-tplink.js
            channel: radio.channel,
            freq: radio.freq,
            band: radio.band_ghz,
            width: radio.width,
            proto: radio.proto,
            power: radio.power,
            noise: null,
            ccq: null,
            peers: r.clients.filter((c) => c.radio === radio.name).length,
            disabled: radio.disabled,
            rx_bytes: radio.rx_bytes, // over the air: from its clients
            tx_bytes: radio.tx_bytes, // ... to them
        })),
        clients: r.clients.map((c) => ({
            device: dev.label,
            name: c.name,
            mac: c.mac,
            radio: c.radio,
            band: c.band_ghz,
            ssid: c.ssid,
            signal: c.rssi_dbm != null ? `${c.rssi_dbm}dBm` : '-',
            // the EAP gives one rate per client, not a TX and an RX: shown as the TX rate
            tx: c.rate_mbps != null ? `${c.rate_mbps}Mbps` : '-',
            rx: '-',
            uptime: c.uptime,
        })),
    };
}

// One AP, whatever its kind: what nettmon's wifi round calls.
function readAp(dev) {
    return dev.kind === 'edimax' ? readEdimax(dev) : dev.kind === 'tplink' ? readTplink(dev) : readMikrotik(dev);
}

// ---------------------------------------------------------------- output

function table(head, rows, indent = '  ') {
    if (!rows.length) return;
    const all = [head, ...rows].map((r) => r.map((c) => (c === null || c === undefined || c === '' ? '-' : String(c))));
    const w = head.map((_, i) => Math.max(...all.map((r) => (r[i] || '').length)));
    for (const r of all)
        console.log(
            indent +
                r
                    .map((c, i) => c.padEnd(w[i]))
                    .join('  ')
                    .trimEnd()
        );
}

function report(results) {
    const ok = results.filter((r) => !r.error);
    const clients = ok.flatMap((r) => r.clients);

    console.log(`WiFi status  ·  ${ok.length}/${results.length} devices  ·  ${clients.length} clients\n`);

    console.log('Devices');
    table(
        ['Device', 'Host', 'Board', 'Version', 'Uptime', 'Stack'],
        results.map((r) => (r.error ? [r.label, r.host, `UNREACHABLE — ${r.error}`, '', '', ''] : [r.label, r.host, r.board, r.version, r.uptime, r.stack]))
    );

    console.log('\nRadios');
    table(
        ['Device', 'Radio', 'BSSID', 'Channel', 'Width', 'Proto', 'Power', 'Noise', 'CCQ', 'Peers'],
        ok.flatMap((r) =>
            r.radios.map((radio) => {
                // A disabled radio, or a slave SSID sharing a master's radio, has no figures of
                // its own — say which it is rather than printing a row of dashes that reads like
                // a fault.
                if (radio.disabled) return [r.label, radio.name, radio.mac, 'DISABLED', '', '', '', '', '', ''];
                if (radio.slave) return [r.label, radio.name, radio.mac, '(extra BSSID on a shared radio)', '', '', '', '', '', ''];
                return [
                    r.label,
                    radio.name,
                    radio.mac,
                    radio.channel != null ? `${radio.channel} (${radio.freq}MHz)` : null,
                    radio.width ? `${radio.width}MHz` : null,
                    radio.proto,
                    radio.power ? `${radio.power}dBm` : null,
                    radio.noise ? `${radio.noise}dBm` : null,
                    radio.ccq ? `${radio.ccq}%` : null,
                    radio.peers,
                ];
            })
        )
    );

    console.log('\nClients');
    if (!clients.length) {
        console.log('  (none associated on any device)');
        return;
    }
    // By name, then device: a client on two APs lands on adjacent rows.
    const sorted = [...clients].sort((a, b) => (a.name === b.name ? String(a.device).localeCompare(b.device) : String(a.name).localeCompare(String(b.name))));
    table(
        ['Device', 'Name', 'MAC', 'Radio', 'Band', 'SSID', 'Signal', 'TX-Rate', 'RX-Rate', 'Uptime'],
        sorted.map((c) => [c.device, c.name, c.mac, c.radio, c.mlo ? `${c.bands.join('+')}G (MLO)` : c.band ? `${c.band}G` : null, c.ssid, c.signal, c.tx, c.rx, c.uptime])
    );

    // The same MAC on two APs at once means the client is mid-flap, not that it is connected
    // twice — the registration tables just have not aged out yet. It is the signature of the
    // ping-pong problem, so it is worth calling out rather than leaving to be spotted.
    const seen = {};
    for (const c of clients) (seen[c.mac] = seen[c.mac] || []).push(c.device);
    const dup = Object.entries(seen).filter(([, d]) => d.length > 1);
    if (dup.length) {
        console.log('');
        for (const [mac, devs] of dup) {
            const c = clients.find((x) => x.mac === mac);
            console.log(`  note: ${c.name} (${mac}) is registered on ${devs.length} APs at once — ${devs.join(', ')}; a client mid-roam, not two connections`);
        }
    }
}

// ---------------------------------------------------------------- MAC blocking

// Accepts aa:bb:cc:dd:ee:ff, aa-bb-..., aabb.ccdd.eeff or aabbccddeeff, in either case.
function normMac(s) {
    const str = String(s || '');
    const hex = str.replace(/[:.\-\s]/g, '');
    return /^[0-9a-fA-F]{12}$/.test(hex) ? hex.toLowerCase().match(/../g).join(':') : null;
}

const macName = (mac, known) => {
    const n = nameFor(mac, known);
    return n && n !== '-' ? `${n} (${mac})` : mac;
};

function pickDevices(arg, allowAll) {
    if (allowAll && (!arg || arg === 'all')) return DEVICES;
    const a = String(arg || '').toLowerCase();
    const d = DEVICES.find((x) => x.label.toLowerCase() === a || x.host.toLowerCase() === a);
    if (!d) throw new Error(`unknown AP '${arg || ''}': use one of ${DEVICES.map((x) => x.label).join(', ')}${allowAll ? ', or all' : ''}`);
    return [d];
}

async function readBlocksOf(dev) {
    if (dev.kind === 'edimax') {
        const r = await withTimeout(edimax.readBlocks({ host: dev.host }), 30000, dev.label);
        const blocking = r.enabled && r.mode === 'blacklist';
        return {
            ...dev,
            list: `MAC filter: ${r.enabled ? r.mode : 'off'}`,
            count: `${r.entries.length}/${r.max}`,
            entries: r.entries.map((e) => ({ mac: e.mac, rule: blocking ? 'block' : r.enabled ? 'allow' : 'block (filter off)', block: blocking, interface: null, disabled: e.disabled, comment: e.comment })),
        };
    }
    if (dev.kind === 'tplink') {
        const r = await withTimeout(tplink.readBlocks({ host: dev.host }), 45000, dev.label);
        return { ...dev, list: 'blocked clients', count: String(r.entries.length), entries: r.entries.map((e) => ({ mac: e.mac, rule: 'block', block: true, interface: null, disabled: false, comment: e.comment })) };
    }
    const r = await withTimeout(mikrotik.readBlocks({ host: dev.host }), 30000, dev.label);
    return { ...dev, list: `${r.stack}/access-list`, count: String(r.entries.length), entries: r.entries };
}

async function cmdBlocks(apArg, asJson) {
    const devs = pickDevices(apArg, true);
    const known = loadKnownDevices();
    const settled = await Promise.allSettled(devs.map(readBlocksOf));
    const results = settled.map((s, i) => (s.status === 'fulfilled' ? s.value : { ...devs[i], error: s.reason.message, entries: [] }));
    if (asJson) {
        console.log(JSON.stringify(results, null, 2));
        return results;
    }
    const ok = results.filter((r) => !r.error);
    const blocks = ok.flatMap((r) => r.entries.filter((e) => e.block));
    console.log(`MAC blocks  ·  ${ok.length}/${results.length} devices  ·  ${blocks.length} block${blocks.length === 1 ? '' : 's'}\n`);
    console.log('Devices');
    table(
        ['Device', 'Host', 'List', 'Entries'],
        results.map((r) => (r.error ? [r.label, r.host, `UNREACHABLE — ${r.error}`, ''] : [r.label, r.host, r.list, r.count]))
    );
    const rows = ok.flatMap((r) =>
        r.entries.map((e) => [
            r.label,
            e.mac ? (e.mask ? `${e.mac}/${e.mask}` : e.mac) : '(any)',
            e.mac ? nameFor(e.mac, known) : null,
            e.rule + (e.disabled ? ' (disabled)' : ''),
            [e.interface, e.ssid && `ssid~${e.ssid}`, e.signal && `signal ${e.signal}`, e.time && `time ${e.time}`].filter(Boolean).join(' ') || null,
            e.comment,
        ])
    );
    console.log('\nEntries');
    if (!rows.length) console.log('  (none on any device)');
    else table(['Device', 'MAC', 'Name', 'Rule', 'Applies to', 'Comment'], rows);

    // The point of a block is that the client cannot get on, and every AP carries the same
    // SSID: a MAC blocked on some APs but not the rest can still join those.
    if (devs.length > 1 && ok.length === results.length) {
        const where = {};
        for (const r of ok) for (const e of r.entries) if (e.block && !e.disabled && e.mac && !e.mask) (where[e.mac] = where[e.mac] || new Set()).add(r.label);
        const gaps = Object.entries(where).filter(([, s]) => s.size < ok.length);
        if (gaps.length) console.log('');
        for (const [mac, s] of gaps)
            console.log(
                `  note: ${macName(mac, known)} is blocked on ${[...s].join(', ')} but not on ${ok
                    .map((r) => r.label)
                    .filter((l) => !s.has(l))
                    .join(', ')}, so it can still join there`
            );
    }
    return results;
}

async function cmdBlockChange(add, apArg, macArg, commentWords) {
    if (!apArg) throw new Error(`which AP? block-${add ? 'add' : 'del'} <ap|all> <mac>`);
    const devs = pickDevices(apArg, true);
    const mac = normMac(macArg);
    if (!mac) throw new Error(`'${macArg || ''}' is not a MAC address`);
    const known = loadKnownDevices();
    const today = new Date().toISOString().slice(0, 10);
    const comment = `blocked ${today}${commentWords.length ? `: ${commentWords.join(' ')}` : ''}`;
    console.log(`${add ? 'Blocking' : 'Unblocking'} ${macName(mac, known)} on ${devs.map((d) => d.label).join(', ')}${devs.some((d) => d.kind === 'edimax') ? '  (a change on the Edimax takes ~25s, and restarts its radios)' : ''}\n`);
    const settled = await Promise.allSettled(
        devs.map((d) => {
            const api = d.kind === 'edimax' ? edimax : d.kind === 'tplink' ? tplink : mikrotik;
            const p = add ? api.addBlock({ host: d.host }, mac, comment) : api.delBlock({ host: d.host }, mac);
            return withTimeout(p, d.kind === 'edimax' ? 90000 : d.kind === 'tplink' ? 45000 : 30000, d.label);
        })
    );
    const w = Math.max(...devs.map((d) => d.label.length));
    let failed = 0;
    settled.forEach((s, i) => {
        const d = devs[i];
        let msg;
        if (s.status === 'rejected') {
            failed++;
            msg = `FAILED — ${s.reason.message}`;
        } else if (!s.value.changed) msg = add ? 'already blocked' : 'was not blocked';
        else if (add) msg = `blocked${s.value.kicked ? `, and disconnected (${s.value.kicked} session${s.value.kicked === 1 ? '' : 's'})` : ''}${s.value.restarted ? ' (its radios restarted to apply it, so its clients reconnected)' : ''}`;
        else msg = `unblocked${s.value.removed > 1 ? ` (${s.value.removed} entries)` : ''}${s.value.restarted ? ' (its radios restarted to apply it, so its clients reconnected)' : ''}`;
        console.log(`  ${d.label.padEnd(w)}  ${msg}`);
    });
    if (failed) process.exitCode = 1;
}

async function main() {
    const args = process.argv.slice(2);
    if (args.includes('help') || args.includes('-h') || args.includes('--help')) {
        // The leading comment block is the help.
        const lines = require('fs').readFileSync(__filename, 'utf8').split('\n').slice(1);
        console.log(
            lines
                .slice(
                    0,
                    lines.findIndex((l) => !l.startsWith('//'))
                )
                .join('\n')
                .replace(/^\/\/ ?/gm, '')
        );
        return;
    }
    // Flags (the --rssi in the wstat alias) are not positional.
    const pos = args.filter((a) => !a.startsWith('-'));
    const needsRouterOS = (devs) => devs.some((d) => d.kind === 'mikrotik');
    const requireRouterOS = () => {
        if (!process.env.ROUTEROS_PASS) {
            console.error('Error: ROUTEROS_PASS not set (needed for the MikroTik APs).');
            process.exit(1);
        }
    };

    if (pos[0] === 'blocks') {
        const rest = pos.slice(1).filter((a) => a !== 'json');
        if (needsRouterOS(pickDevices(rest[0], true))) requireRouterOS();
        const results = await cmdBlocks(rest[0], pos.includes('json'));
        if (results.some((r) => r.error)) process.exitCode = 1;
        return;
    }
    if (pos[0] === 'block-add' || pos[0] === 'block-del') {
        if (needsRouterOS(pickDevices(pos[1], true))) requireRouterOS();
        await cmdBlockChange(pos[0] === 'block-add', pos[1], pos[2], pos.slice(3));
        return;
    }
    if (pos[0] && pos[0] !== 'json') throw new Error(`unknown command '${pos[0]}' (try help)`);

    if (needsRouterOS(DEVICES)) requireRouterOS();
    loadKnownDevices(); // fail early and once if devices-known.conf is unreadable

    const settled = await Promise.allSettled(DEVICES.map(readAp));
    const results = settled.map((s, i) => (s.status === 'fulfilled' ? s.value : { ...DEVICES[i], error: s.reason.message, radios: [], clients: [] }));

    if (args.includes('json')) console.log(JSON.stringify(results, null, 2));
    else report(results);

    // Exit non-zero if anything was unreachable, so `watch` and scripts can notice.
    if (results.some((r) => r.error)) process.exitCode = 1;
}

if (require.main === module)
    main().catch((err) => {
        console.error('Error:', err.message);
        process.exit(1);
    });

module.exports = { readMikrotik, readEdimax, readTplink, readAp, DEVICES };
