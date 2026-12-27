#!/usr/bin/env node
//
// wifi-tplink.js — show the WiFi clients, radios and client block list of a TP-Link EAP (an Omada access point
// in standalone mode; written for the EAP653), over its web UI's JSON interface.
//
// Counterpart to wifi-mikrotik.js and wifi-edimax.js. Neither of the routes those use works here:
//
//   * SNMP has MIB-II only (system, interfaces, IP): no stations, no radio settings, and TP-Link's private
//     subtree (1.3.6.1.4.1.11863) holds two zeros. Good for nettmon's device.<label> (uptime, ports), no more.
//   * The SSH CLI is a fixed menu ("show ..."): no station table, and it refuses a command given on the ssh line.
//
// So everything comes from the JSON the EAP's own web pages read: log in once (the password as an uppercase MD5,
// posted to /; the session is a cookie), read, log out (/logout.html). Paths, as the pages use them:
//
//   /data/status.device.json            model, firmware, uptime, CPU, memory, its port's link
//   /data/status.wireless.radio.json    per radio (radioID 0 = 2.4GHz, 1 = 5GHz): channel, width, power, mode
//   /data/status.traffic.radio.json     per radio: byte and packet counters, over the air
//   /data/status.client.user.json       the clients: MAC, IP, hostname, radio, SSID, RSSI (dBm), rate, bytes, time
//   /data/status.client.blocklist.json  the blocked clients
//
// A client's signal is real dBm (unlike the Edimax's SNMP %), but there is one rate, not a TX and an RX: it is
// shown as the TX rate. The radios' BSSIDs are not in any of these (the CLI's "show wifi interfaces" has them).
//
// BLOCKING uses the EAP's own blocked-client list (the web UI's Status > Client > Block), not its MAC filtering:
// a block takes any MAC, connected or not, applies at once, disconnects the client if it is connected, and does
// not restart the radios. The entry's 'hostname' holds the comment, cut to 32 characters (it drops the request if longer).
//
//   Usage:
//     ./wifi-tplink.js [host]            summary table of associated clients
//     ./wifi-tplink.js [host] json       radios and clients as JSON (for piping)
//     ./wifi-tplink.js [host] blocks     the block list
//     ./wifi-tplink.js help
//
//   Environment:
//     TPLINK_HOST     AP address          (default 192.168.0.16)
//     TPLINK_USER     web login           (default admin)
//     TPLINK_PASS     web password        (required)
//     DEVICES_KNOWN   devices-known.conf
//
// The web login locks after repeated failures (it counts down from 30 chances, then waits), so a wrong
// TPLINK_PASS fails at once, with the chances left, rather than being retried. The certificate is self-signed.
// A login here may end a session open in a browser: the reads are short, and each logs out.

const https = require('https');
const crypto = require('crypto');
const { loadKnownDevices, nameFor } = require('./devices-known.js');

const RADIOS = [
    // the interfaces the EAP's CLI shows for radioID 0 and 1
    { id: 0, name: 'ath0', band_ghz: 2.4 },
    { id: 1, name: 'ath10', band_ghz: 5 },
];

// ---------------------------------------------------------------- the web session

function credentials(opts) {
    const user = opts.user || process.env.TPLINK_USER || 'admin';
    const pass = opts.pass || process.env.TPLINK_PASS || '';
    if (!pass) throw new Error('TPLINK_PASS not set (the EAP has no other route to its clients)');
    return { user, pass };
}

function request(host, cookies, method, path, form, timeoutMs) {
    return new Promise((resolve, reject) => {
        const body = form ? new URLSearchParams(form).toString() : null;
        const headers = { 'Referer': `https://${host}/`, 'Origin': `https://${host}`, 'X-Requested-With': 'XMLHttpRequest' };
        if (body) Object.assign(headers, { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Content-Length': Buffer.byteLength(body) });
        if (cookies.size) headers.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
        const req = https.request({ host, path, method, headers, rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
            for (const c of res.headers['set-cookie'] || []) {
                const [kv] = c.split(';');
                const i = kv.indexOf('=');
                if (i > 0) cookies.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
            }
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (d) => (data += d));
            res.on('end', () => resolve({ status: res.statusCode, data }));
        });
        req.on('timeout', () => req.destroy(new Error(`${host}: no answer in ${timeoutMs / 1000}s`)));
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

// One login, the callback's reads, one logout — whatever the callback does.
async function session(opts, fn) {
    const host = opts.host || process.env.TPLINK_HOST || '192.168.0.16';
    const { user, pass } = credentials(opts);
    const timeoutMs = opts.timeoutMs || 15000;
    const cookies = new Map();
    const call = async (path, params = {}) => {
        // The pages read with GET and a query; the same paths answer a POST with a 404, or drop the connection.
        const r = await request(host, cookies, 'GET', `${path}?${new URLSearchParams({ operation: 'read', ...params })}`, null, timeoutMs);
        let j;
        try {
            j = JSON.parse(r.data);
        } catch {
            throw new Error(`${path}: HTTP ${r.status}, not JSON${/<title>Login<\/title>/.test(r.data) ? ' (the login page: not logged in)' : ''}`);
        }
        if (j.timeout === true || j.timeout === 'true') throw new Error(`${path}: the session is not logged in`);
        if (j.success === false) throw new Error(`${path}: the AP said no (error ${j.error ?? j.errCode ?? '?'})`);
        return j.data;
    };

    await request(host, cookies, 'POST', '/', { username: user, password: crypto.createHash('md5').update(pass).digest('hex').toUpperCase() }, timeoutMs);
    try {
        await call('/data/status.device.json');
    } catch (e) {
        // Say how many tries the lockout has left, rather than just that it failed.
        const r = await request(host, new Map(), 'POST', '/data/login.json', { operation: 'read' }, timeoutMs).catch(() => null);
        let left = '';
        try {
            const j = JSON.parse(r.data);
            left = j.retryChances != null ? `; ${j.retryChances} login attempts left before it locks` : '';
        } catch {}
        throw new Error(`login to ${host} failed (${e.message})${left}`);
    }
    try {
        return await fn(call, host);
    } finally {
        await request(host, cookies, 'GET', '/logout.html', null, timeoutMs).catch(() => {});
    }
}

// ---------------------------------------------------------------- formats

const macOf = (s) => (s ? String(s).toLowerCase().replace(/-/g, ':') : null);
const macForAp = (mac) => String(mac).toUpperCase().replace(/:/g, '-');

// "0 days 00:03:06" -> "3m6s", the compact form RouterOS and the other readers use
function compactDuration(v) {
    const m = /(?:(\d+)\s*days?\s*)?(\d+):(\d+):(\d+)/.exec(String(v || ''));
    if (!m) return v || null;
    const [d, h, min, s] = m.slice(1).map((x) => Number(x || 0));
    return (d ? `${d}d` : '') + (d || h ? `${h}h` : '') + (d || h || min ? `${min}m` : '') + `${s}s`;
}

const leadingNumber = (v) => {
    const m = /(-?\d+(?:\.\d+)?)/.exec(String(v ?? ''));
    return m ? Number(m[1]) : null;
};

// "a/n/ac/ax mixed" -> "ax": the newest standard the radio offers, as the Proto column shows for the MikroTiks
const protoOf = (mode) => (String(mode || '').match(/\b(be|ax|ac|n|g|b|a)\b/g) || []).sort((x, y) => ['be', 'ax', 'ac', 'n', 'g', 'a', 'b'].indexOf(x) - ['be', 'ax', 'ac', 'n', 'g', 'a', 'b'].indexOf(y))[0] || null;

// ---------------------------------------------------------------- reads

async function readClients(opts = {}) {
    const known = loadKnownDevices();
    return session(opts, async (call, host) => {
        const device = await call('/data/status.device.json');
        const radios = [];
        for (const r of RADIOS) {
            const st = await call('/data/status.wireless.radio.json', { radioID: r.id });
            const tr = await call('/data/status.traffic.radio.json', { radioID: r.id }).catch(() => ({}));
            const ch = /^\s*(\d+)\s*\/\s*(\d+)\s*MHz/i.exec(String(st.channel || ''));
            radios.push({
                name: r.name,
                band_ghz: r.band_ghz,
                mac: null,
                channel: ch ? Number(ch[1]) : null,
                freq: ch ? Number(ch[2]) : null,
                width: leadingNumber(st.chanWidth),
                power: leadingNumber(st.power),
                mode: st.mode || null,
                proto: protoOf(st.mode),
                rate: st.rate || null,
                disabled: !/^enable/i.test(String(st.enable || '')),
                rx_bytes: tr.rx_bytes ?? null, // over the air: from its clients
                tx_bytes: tr.tx_bytes ?? null, // ... to them
            });
        }
        const users = (await call('/data/status.client.user.json', { operation: 'load' })) || [];
        const clients = users.map((u) => {
            const radio = RADIOS.find((r) => r.id === Number(u.Radio));
            const mac = macOf(u.MAC);
            return {
                name: nameFor(mac, known),
                mac,
                ip: u.IP || null,
                hostname: u.hostname || null,
                radio: radio ? radio.name : String(u.Radio),
                band_ghz: radio ? radio.band_ghz : null,
                ssid: u.SSID || null,
                rssi_dbm: u.RSSI != null ? Number(u.RSSI) : null,
                rate_mbps: u.Rate != null ? Number(u.Rate) : null,
                rx_bytes: u.Up ?? null, // from the client
                tx_bytes: u.Down ?? null, // to it
                uptime: compactDuration(u.ActiveTime),
            };
        });
        return {
            host,
            board: `TP-Link ${device.deviceModel || 'EAP'}${device.hardwareVersion ? ` v${device.hardwareVersion}` : ''}`,
            version: String(device.firmwareVersion || '').split(/\s/)[0] || null,
            firmware: device.firmwareVersion || null,
            uptime: compactDuration(device.uptime),
            cpu: device.cpu ?? null,
            memory: device.memory ?? null,
            port: (device.lan_port_list || []).map((p) => `${p.name}: ${p.status}`).join(', ') || null,
            radios,
            clients,
            known,
        };
    });
}

async function readBlocks(opts = {}) {
    return session(opts, async (call) => {
        const list = (await call('/data/status.client.blocklist.json', { operation: 'load' })) || [];
        return { entries: list.map((e) => ({ mac: macOf(e.MAC), comment: e.hostname || null })) };
    });
}

// ---------------------------------------------------------------- blocks

async function changeBlock(opts, mac, wantListed, comment) {
    return session(opts, async (call) => {
        const list = async () => ((await call('/data/status.client.blocklist.json', { operation: 'load' })) || []).map((e) => ({ mac: macOf(e.MAC), hostname: e.hostname || '' }));
        const before = await list();
        const was = before.filter((e) => e.mac === mac);
        if (was.length > 0 === wantListed) return { changed: false };
        // A connected client counts as kicked: the EAP disconnects it as it blocks it.
        const connected = wantListed ? ((await call('/data/status.client.user.json', { operation: 'load' })) || []).filter((u) => macOf(u.MAC) === mac).length : 0;
        if (wantListed) await call('/data/status.client.user.json', { operation: 'block', hostname: (comment || 'blocked').slice(0, 32), MAC: macForAp(mac), up: 0, down: 0 });
        else for (const e of was) await call('/data/status.client.blocklist.json', { operation: 'remove', hostname: e.hostname, MAC: macForAp(mac), up: 0, down: 0 });
        const after = await list();
        if (after.some((e) => e.mac === mac) !== wantListed) throw new Error('the change did not take');
        return wantListed ? { changed: true, kicked: connected } : { changed: true, removed: was.length };
    });
}

const addBlock = (opts, mac, comment) => changeBlock(opts, mac, true, comment);
const delBlock = (opts, mac) => changeBlock(opts, mac, false);

// ---------------------------------------------------------------- output

function table(rows) {
    const all = rows.map((r) => r.map((c) => (c === null || c === undefined || c === '' ? '-' : String(c))));
    const w = all[0].map((_, i) => Math.max(...all.map((r) => r[i].length)));
    for (const r of all)
        console.log(
            r
                .map((c, i) => c.padEnd(w[i]))
                .join('  ')
                .trimEnd()
        );
}

function printSummary(r) {
    console.log(`WiFi clients @ ${r.host}   (${[r.board, r.firmware, r.uptime ? `up ${r.uptime}` : null, r.port].filter(Boolean).join(' · ')})`);
    for (const radio of r.radios) {
        const n = r.clients.filter((c) => c.radio === radio.name).length;
        const what = radio.disabled
            ? 'radio DISABLED'
            : [`ch ${radio.channel} (${radio.freq}MHz)`, radio.width ? `${radio.width}MHz` : null, radio.power != null ? `${radio.power}dBm` : null, radio.mode, `${n} client${n === 1 ? '' : 's'}`].filter(Boolean).join('  ');
        console.log(`  ${`${radio.name} (${radio.band_ghz}GHz)`.padEnd(16)} ${what}`);
    }
    console.log('');
    if (!r.clients.length) return console.log('  (no associated clients)');
    table([
        ['Name', 'MAC', 'Radio', 'SSID', 'Signal', 'Rate', 'IP', 'Hostname', 'Uptime'],
        ...r.clients.map((c) => [c.name, c.mac, `${c.radio} (${c.band_ghz}GHz)`, c.ssid, c.rssi_dbm != null ? `${c.rssi_dbm}dBm` : null, c.rate_mbps != null ? `${c.rate_mbps}Mbps` : null, c.ip, c.hostname, c.uptime]),
    ]);
    console.log(`\n${r.clients.length} client(s).`);
}

async function main() {
    const args = process.argv.slice(2);
    if (args.includes('help') || args.includes('-h') || args.includes('--help')) {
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
    const pos = args.filter((a) => !a.startsWith('-') && !['json', 'blocks'].includes(a));
    const opts = pos[0] ? { host: pos[0] } : {};
    if (args.includes('blocks')) {
        const r = await readBlocks(opts);
        if (args.includes('json')) return console.log(JSON.stringify(r, null, 2));
        const known = loadKnownDevices();
        if (!r.entries.length) return console.log('(no blocked clients)');
        table([['MAC', 'Name', 'Comment'], ...r.entries.map((e) => [e.mac, nameFor(e.mac, known), e.comment])]);
        return;
    }
    const r = await readClients(opts);
    if (args.includes('json')) {
        const { known, ...out } = r;
        console.log(JSON.stringify(out, null, 2));
    } else printSummary(r);
}

if (require.main === module)
    main().catch((err) => {
        console.error('Error:', err.message);
        process.exit(1);
    });

module.exports = { readClients, readBlocks, addBlock, delBlock, compactDuration };
