'use strict';
const fs = require('fs');
const net = require('net');
const path = require('path');

function request(dataDir, action, options) {
    return new Promise((resolve, reject) => {
        let secret;
        try { secret = fs.readFileSync(path.join(dataDir, 'maintenance-secret'), 'utf8').trim(); }
        catch (e) {
            reject(new Error(e.code === 'ENOENT' ? 'Maintenance setup required' : 'Cannot read maintenance access'));
            return;
        }
        if (!/^[a-f0-9]{64}$/.test(secret)) { reject(new Error('Maintenance access unavailable')); return; }
        const socket = net.connect('/dev/shm/mgu-updater/updater.sock');
        let buffer = '', done = false;
        const end = (error, value) => {
            if (done) return;
            done = true; socket.destroy();
            if (error) reject(error); else resolve(value);
        };
        socket.setEncoding('utf8');
        socket.setTimeout(125000);
        socket.on('connect', () => socket.write(JSON.stringify(Object.assign({}, options, { op: 'maintenance', action, secret })) + '\n'));
        socket.on('data', data => {
            buffer += data;
            if (buffer.length > 1048576) return end(new Error('Maintenance response too large'));
            let at;
            while ((at = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, at);
                buffer = buffer.slice(at + 1);
                try {
                    const result = JSON.parse(line);
                    if (result.type === 'maintenance' && result.action === action) return end(null, result.report);
                    if (result.type === 'error' && result.op === 'maintenance') {
                        const message = result.error === 'forbidden' ? 'Updater rejected maintenance access' :
                            result.error === 'unknown op' ? 'Updater lacks maintenance support' : result.error;
                        return end(new Error(message || 'Maintenance request failed'));
                    }
                } catch (e) { return end(new Error('Invalid maintenance response')); }
            }
        });
        socket.on('error', error => end(new Error(error.code === 'EACCES' || error.code === 'EPERM' ?
            'Updater access denied' : 'Maintenance updater unreachable')));
        socket.on('timeout', () => end(new Error('Maintenance request timed out')));
        socket.on('close', () => end(new Error('Maintenance connection closed')));
    });
}

function canOfferStop(row, sample) {
    const p = row && row.count === 1 && row.procs[0];
    return !!(!sample && p && p.store && p.kind === 'app' && !p.self && p.pid > 1 && Number.isInteger(p.start));
}

function tab(dataDir, sample, redraw) {
    const preview = {
        uids: { free: 12, orphaned: 2 }, snapshots: [{ name: 'Maintenance backup', files: 24 }],
        orphans: { rows: [{ uid: 12240, id: 'example_app', version: '1.0.0', reason: 'Sample Store-managed home' },
            { uid: 12241, id: 'example_native', version: '2.0.0', installedVersion: '2.0.0',
                reason: 'Sample native app with a matching registered version' }] }
    };
    let report = sample ? preview : {}, pending = false, error = '', page = 'backups', chosen = null, prompt = null, scroll = 0;
    function send(action, fields) {
        if (sample) { redraw(); return Promise.resolve(); }
        if (pending) return Promise.resolve();
        pending = true; error = ''; redraw();
        return request(dataDir, action, fields).then(result => { report = Object.assign({}, report, result); })
            .catch(err => { error = err.message; }).then(() => { pending = false; redraw(); });
    }
    function open(next, item) {
        page = next; chosen = item || null; scroll = 0; prompt = null;
        if (next === 'orphans') return send('orphan-scan');
        if (next === 'orphan') return send('orphan-review', { uid: item.uid });
        if (next === 'backup') return send('preview', { name: item.name });
        return send('status');
    }
    function confirm(title, action, fields) {
        prompt = { title, action, fields };
        redraw();
    }
    function draw(cv, t, G, fit, withAlpha) {
        const title = page === 'orphans' ? 'Orphaned UIDs' : page === 'orphan' ? 'UID ' + chosen.uid :
            page === 'backup' ? 'Backup contents' : 'Backups';
        G.panel(cv, t, 24, 44, 408, 454, 'MAINTENANCE');
        G.panel(cv, t, 450, 44, 1126, 454, title);
        const u = report.uids;
        cv.text(u ? String(u.free) : '--', 48, 146, 53, t.cold, { font: 'bold' });
        cv.text('FREE APP UIDS', 50, 180, 20, t.dim, { font: 'bold' });
        cv.text(u ? u.orphaned + ' held without an app' : 'UID inventory unavailable', 48, 218, 23, t.text);
        const button = (x, y, w, label, run, key) => G.button(cv, t, x, y, w, 45, label, run,
            { key: 'maintenance-' + key, busy: pending });
        button(48, 251, 360, 'Scan orphaned UIDs', () => open('orphans'), 'scan');
        button(48, 306, 360, 'Backups', () => open('backups'), 'backups');
        button(48, 361, 360, 'Create backup', sample || !u || error ? null :
            () => confirm('Back up app inventory and staged packages?', 'snapshot', { confirm: true }), 'create');
        const queued = report.orphans && report.orphans.queue;
        const message = error || (sample ? 'Sample data only' : pending ? 'Working…' :
            queued ? 'UID ' + queued.uid + ' queued for startup' :
                report.restore ? 'Package staged for startup' : report.created ? 'Backup created' : '');
        cv.text(fit(cv, message, 354, 20, { literal: true }), 49, 454, 20, error ? t.warn : t.dim, { literal: true });
        if (prompt) {
            cv.text(fit(cv, prompt.title, 1044, 29), 483, 166, 29, t.text, { font: 'bold' });
            button(484, 200, 220, 'Cancel', () => { prompt = null; redraw(); }, 'cancel');
            button(730, 200, 250, 'Confirm', () => {
                const selected = prompt; prompt = null;
                return send(selected.action, selected.fields);
            }, 'confirm');
            return;
        }
        let entries = [];
        const scans = report.orphans || {};
        if (page === 'orphans') {
            if (!error && scans.queue) entries.push(['Cancel queued UID ' + scans.queue.uid, 'Waiting for startup', () =>
                send('orphan-cancel', { uid: scans.queue.uid, token: scans.queue.token })]);
            if (scans.result) entries.push(['Last action · UID ' + scans.result.uid + ' · ' + scans.result.state,
                scans.result.error || scans.result.archive || '', null]);
            const groups = new Map();
            (error ? [] : scans.rows || []).forEach(row => {
                const name = row.id || 'Unknown app';
                if (!groups.has(name)) groups.set(name, []);
                groups.get(name).push(row);
            });
            Array.from(groups).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
                .forEach(([name, rows]) => {
                    const registered = Array.from(new Set(rows.map(row => row.reason)
                        .filter(reason => /^Registered copy uses UID \d+$/.test(reason || ''))));
                    entries.push([name + ' (' + rows.length + ')', registered.join(' · '), null, true]);
                    rows.sort((a, b) => a.uid - b.uid).forEach(row => {
                        entries.push(['UID ' + row.uid, '', () => open('orphan', row)]);
                    });
                });
        } else if (page === 'orphan') {
            const row = (scans.rows || []).find(item => item.uid === chosen.uid);
            if (row) {
                entries.push([row.id || 'Unknown app', [row.version, row.installedVersion && 'Registered ' + row.installedVersion, row.reason].filter(Boolean).join(' · '), null]);
                const queue = mode => confirm((mode === 'reclaim' ? 'Archive and reclaim' : 'Archive only') + ' UID ' + row.uid + ' at startup?',
                    'orphan-queue', { uid: row.uid, token: row.token, mode, confirm: true });
                if (!error && row.canArchive) entries.push(['Archive only', 'Keep the original home', !scans.queue ? () => queue('archive') : null]);
                if (!error && row.canReclaim) entries.push(['Archive and reclaim', 'Verify ownership and archive before removing the home', !scans.queue ? () => queue('reclaim') : null]);
            }
            entries.push(['Leave unchanged', '', () => open('orphans')]);
        } else if (page === 'backup') {
            const verified = report.verification && chosen.name === report.verification.name ? report.verification : null;
            entries.push(['Verify backup', verified ? (verified.ok ? 'Checksum verification passed' : 'Checksum verification failed') : '',
                () => send('verify', { name: chosen.name })]);
            const preview = report.preview && report.preview.name === chosen.name ? report.preview.packages : [];
            preview.forEach(pkg => entries.push([pkg.id + '  ' + pkg.version, pkg.blocked || 'Stage for the next start',
                pkg.blocked || error ? null : () => confirm('Restore ' + pkg.id + ' ' + pkg.version + '?', 'restore',
                    { name: chosen.name, file: pkg.file, confirm: true })]));
            entries.push(['Back to backups', '', () => open('backups')]);
        } else entries = (report.snapshots || []).map(row => [row.name, row.files + ' backup entries', () => open('backup', row)]);
        if (!entries.length) {
            const empty = error === 'Maintenance setup required' ? 'Install a compatible maintenance updater and open this tab again.' :
                error ? 'Unable to load maintenance results' : pending ? 'Loading maintenance results…' :
                    sample ? 'Maintenance uses the updater on the head unit.' :
                        page === 'orphans' && report.orphans ? 'No orphan homes reported' :
                            page === 'backups' && report.snapshots ? 'No backups listed' : 'Maintenance results unavailable';
            cv.text(fit(cv, empty, 1044, 25), 483, 144, 25, t.dim);
        }
        const visible = 6;
        scroll = Math.min(scroll, Math.max(0, entries.length - visible));
        cv.scroll = entries.length > visible;
        entries.slice(scroll, scroll + visible).forEach((entry, index) => {
            const y = 100 + index * 61;
            cv.roundRect(480, y, 1060, 53, 10, index % 2 ? t.panelBottom : t.panelTop);
            cv.text(fit(cv, entry[0], 980, 24, { literal: true, font: 'bold' }), 497, y + (entry[3] && !entry[1] ? 35 : 23), 24, entry[3] ? t.cold : t.text, { font: 'bold', literal: true });
            if (entry[1]) cv.text(fit(cv, entry[1], 1000, 18, { literal: true }), 497, y + 44, 18, t.dim, { literal: true });
            if (entry[2] && !pending) cv.target(480, y, 1060, 53, entry[2], 'maintenance-row-' + (scroll + index));
        });
        if (entries.length > visible) {
            const height = (visible - 1) * 61 + 53;
            const thumb = Math.max(40, height * visible / entries.length);
            cv.roundRect(1559, 100 + (height - thumb) * scroll / (entries.length - visible),
                6, thumb, 3, withAlpha(t.text, 0.3));
        }
    }
    return { draw, open, scroll: amount => { scroll = Math.max(0, scroll + amount); redraw(); } };
}

module.exports = { tab, request, canOfferStop };
