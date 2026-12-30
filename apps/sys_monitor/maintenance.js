'use strict';
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const SERVICE_SOCKET = '/run/system-monitor-maintenance/control.sock';
const LEGACY_SOCKET = '/dev/shm/mgu-updater/updater.sock';

function request(dataDir, action, options) {
    return connect(SERVICE_SOCKET, action, options).catch(error => {
        if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
            return legacyRequest(dataDir, action, options);
        throw error;
    });
}

function legacyRequest(dataDir, action, options) {
    let secret;
    try { secret = fs.readFileSync(path.join(dataDir, 'maintenance-secret'), 'utf8').trim(); }
    catch (error) { return Promise.reject(new Error('Install the System Monitor Maintenance Tool')); }
    if (!/^[a-f0-9]{64}$/.test(secret)) return Promise.reject(new Error('Maintenance access unavailable'));
    return connect(LEGACY_SOCKET, action, Object.assign({}, options, {secret}));
}

function connect(socketPath, action, options) {
    if (socketPath !== SERVICE_SOCKET && socketPath !== LEGACY_SOCKET)
        return Promise.reject(new Error('Invalid Maintenance socket'));
    return new Promise((resolve, reject) => {
        const socket = net.connect(socketPath);
        let buffer = '', done = false;
        const end = (error, value) => {
            if (done) return;
            done = true; socket.destroy();
            if (error) reject(error); else resolve(value);
        };
        socket.setEncoding('utf8');
        socket.setTimeout(125000);
        socket.on('connect', () => socket.write(JSON.stringify(Object.assign({}, options, { op: 'maintenance', action })) + '\n'));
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
        socket.on('error', error => end(error));
        socket.on('timeout', () => end(new Error('Maintenance request timed out')));
        socket.on('close', () => end(new Error('Maintenance connection closed')));
    });
}

function canOfferStop(row, sample) {
    const p = row && row.count === 1 && row.procs[0];
    return !!(!sample && p && p.store && p.kind === 'app' && !p.self && p.pid > 1 && Number.isInteger(p.start));
}

const rowHeight = 38;

function sampleNetwork() {
    const ipv4 = (address, netmask) => [{family: 'IPv4', address, netmask}];
    return {
        socnet0: ipv4('192.168.16.101', '255.255.255.0'),
        vethhost0: ipv4('169.254.90.58', '255.255.0.0'),
        vlan144: ipv4('192.0.2.144', '255.255.255.0'),
        eth0: ipv4('169.254.177.199', '255.255.0.0')
    };
}

function networkRows(interfaces) {
    const first = [], aliases = [];
    const rank = name => name === 'socnet0' ? 0 : name === 'vethhost0' ? 1 : name === 'vlan144' ? 2 : 3;
    Object.keys(interfaces).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).forEach(name => {
        const rows = (interfaces[name] || []).filter(info => !info.internal &&
            (info.family === 'IPv4' || info.family === 4));
        rows.forEach((info, i) => (i ? aliases : first).push([name, info.address, info.netmask || 'Unavailable']));
    });
    return first.concat(aliases);
}

function formatTimestamp(value) {
    const date = new Date(value);
    const day = String(date.getDate()).padStart(2,'0');
    const month = String(date.getMonth()+1).padStart(2,'0');
    return day + '/' + month + '/' + date.getFullYear() + ' ' + date.toLocaleTimeString();
}

function tab(dataDir, sample, redraw) {
    const preview = {
        uids: { free: 12, orphaned: 12 }, snapshots: [{ name: 'Maintenance backup', files: 24 }],
        orphans: { rows: [
            ...[12270,12271,12272,12273,12274].map(uid => ({
                uid, id: 'trigger_service', reason: 'Registered copy uses UID 12244'
            })),
            ...[12280,12281,12282,12283].map(uid => ({
                uid, id: 'ts_battery_guard', reason: 'Registered copy uses UID 12218'
            })),
            ...[12290,12291,12292].map(uid => ({
                uid, id: 'x_call', reason: 'Registered copy uses UID 12228'
            }))
        ] }
    };
    let report = sample ? preview : {}, pending = false, error = '', page = 'orphans', chosen = null, prompt = null, scroll = 0;
    let parent = null, scannedAt = null, reviewed = null, selecting = false;
    const selection = new Map();
    const queuedUids = () => (report.orphans && report.orphans.queuedUids) || [];
    function resetSelection() {
        selecting = false;
        selection.clear();
    }
    function send(action, fields) {
        if (sample) { redraw(); return Promise.resolve(); }
        if (pending) return Promise.resolve();
        pending = true; error = ''; redraw();
        return request(dataDir, action, fields).then(result => {
            if (action === 'orphan-scan' && (!result.orphans || result.orphans.available !== true))
                throw new Error('Orphan scan unavailable');
            if (action === 'orphan-scan') scannedAt = new Date();
            if (action === 'backup-delete' || action === 'backup-delete-all') {
                result.backupDeleted = result.deleted;
                page = 'backups'; chosen = null; parent = null; scroll = 0;
            } else delete report.backupDeleted;
            if (action === 'cleaner-queue') {
                const uids = result.queuedUids || queuedUids().concat(result.queuedUid);
                if (report.orphans) report.orphans.queuedUids = uids;
                result = {};
                resetSelection();
            }
            if (action === 'cleaner-status' || action === 'cleaner-automatic' || action === 'cleaner-reporting') result = {cleaner:result};
            if (action === 'orphan-review') {
                reviewed = result.orphans && result.orphans.rows[0];
                delete result.orphans;
            }
            report = Object.assign({}, report, result);
        })
            .catch(err => { error = err.message; }).then(() => { pending = false; redraw(); });
    }
    function open(next, item) {
        if (pending) return Promise.resolve();
        resetSelection();
        parent = next === 'orphan' || next === 'backup' ? {page, scroll} : null;
        reviewed = null;
        delete report.manualResults;
        page = next; chosen = item || null; scroll = 0; prompt = null;
        if (next === 'network') {
            error = '';
            redraw();
            return Promise.resolve();
        }
        if (next === 'cleaner') {
            delete report.cleaner;
            return send('cleaner-status');
        }
        if (next === 'orphans') {
            if (!report.orphans) return scan();
            error = '';
            redraw();
            return Promise.resolve();
        }
        if (next === 'orphan') return send('orphan-review', { uid: item.uid });
        if (next === 'backup') return send('preview', { name: item.name });
        return send('status');
    }
    function scan() {
        if (pending) return Promise.resolve();
        resetSelection();
        page = 'orphans'; chosen = null; parent = null; prompt = null; scroll = 0;
        return send('orphan-scan');
    }
    function back() {
        if (!parent || pending) return;
        page = parent.page;
        scroll = parent.scroll;
        parent = null;
        chosen = null;
        prompt = null;
        error = '';
        redraw();
    }
    function confirm(title, action, fields) {
        prompt = { title, action, fields };
        redraw();
    }
    function freeSelected() {
        const queued = new Set(queuedUids());
        const eligible = Array.from(selection.values()).filter(row => row.canQueue && !queued.has(row.uid));
        if (!eligible.length || eligible.length + queued.size > 32) {
            error = eligible.length ? 'Startup queue limit is 32 UIDs' : 'No new eligible UIDs selected';
            redraw();
            return;
        }
        const skipped = selection.size - eligible.length;
        const note = skipped ? ' · ' + skipped + ' already queued or ineligible.' : '';
        confirm('Queue ' + eligible.length + ' UIDs? Restart required.' + note,
            'cleaner-queue', {items:eligible.map(row => ({uid:row.uid,modifiedAt:row.modifiedAt})),confirm:true});
    }
    function draw(cv, t, G, fit, withAlpha) {
        const title = page === 'network' ? 'MGU network' : page === 'orphans' ? 'Orphaned UIDs' : page === 'orphan' ? 'UID ' + chosen.uid :
            page === 'backup' ? 'Backup contents' : page === 'cleaner' ? 'Orphan UID Cleaner' : 'Backups';
        G.panel(cv, t, 24, 44, 408, 454, 'MAINTENANCE');
        G.panel(cv, t, 450, 44, 1126, 454, title);
        if (parent && page === 'orphan') {
            const style = {font:'bold'};
            const backX = 480 + cv.textWidth(title, 26, style) + 28;
            G.button(cv, t, backX, 57, 120, 40,
                'Back', back, {key:'maintenance-back', busy:pending});
            const free = reviewed && reviewed.uid === chosen.uid && reviewed.canQueue &&
                !pending && !error && !prompt && !queuedUids().includes(reviewed.uid);
            G.button(cv, t, backX + 136, 57, 208, 40, 'Free (Remove)', free ? () =>
                confirm('Queue recovery for UID ' + reviewed.uid + '? Restart required.',
                    'cleaner-queue', {uid:reviewed.uid,modifiedAt:reviewed.modifiedAt,confirm:true}) : null,
                {key:'maintenance-free', busy:pending});
        }
        const u = report.uids;
        let addresses = [], unavailable = false;
        if (page === 'network') {
            try { addresses = networkRows(sample ? sampleNetwork() : os.networkInterfaces()); }
            catch (e) { unavailable = true; }
            cv.text(unavailable ? '--' : String(addresses.length), 48, 146, 53, t.cold, {font:'bold'});
            cv.text(addresses.length === 1 ? 'IPv4 ADDRESS' : 'IPv4 ADDRESSES', 50, 180, 20, t.dim, {font:'bold'});
        } else {
            cv.text(u ? String(u.free) : '--', 48, 146, 53, t.cold, { font: 'bold' });
            cv.text('FREE APP UIDS', 50, 180, 20, t.dim, { font: 'bold' });
            cv.text(u ? u.orphaned + ' held without an app' : 'UID inventory unavailable', 48, 218, 23, t.text);
        }
        const button = (x, y, w, label, run, key, height = 45) => G.button(cv, t, x, y, w, height, label, run,
            { key: 'maintenance-' + key, busy: pending });
        const menu = (y, label, run, key, submenu) => {
            button(48, y, 360, label, run, key, 40);
            if (submenu) {
                cv.line(379, y + 13, 386, y + 20, 3, t.text);
                cv.line(386, y + 20, 379, y + 27, 3, t.text);
            }
        };
        if (page === 'orphans') {
            if (selecting) button(278, 99, 130, 'Back', () => { resetSelection(); redraw(); }, 'back');
            else button(278, 99, 130, 'Scan', scan, 'scan');
        }
        if (page === 'backups' || page === 'backup' || page === 'cleaner' || page === 'network')
            button(278, 99, 130, 'Back', page === 'backup' ? back : () => open('orphans'), 'back');
        if (page === 'orphans' || page === 'orphan' || page === 'network') {
            menu(235, 'Orphaned UIDs', () => open('orphans'), 'orphans', page === 'network');
            menu(278, 'Backups', () => open('backups'), 'backups', true);
            menu(321, 'Orphan UID Cleaner', () => open('cleaner'), 'cleaner', true);
            menu(364, 'Network', () => open('network'), 'network', page !== 'network');
            if (page === 'orphans') {
                const candidates = report.orphans && report.orphans.rows.length > 0;
                button(48,414,174,selecting ? 'Cancel selection' : 'Select', candidates && !prompt ? () => {
                    if (selecting) resetSelection();
                    else selecting = true;
                    redraw();
                } : null,'select',40);
                button(234,414,174,selection.size ? 'Free (' + selection.size + ')' : 'Free',
                    selection.size && !prompt ? freeSelected : null,'free-selected',40);
            }
        } else if (page === 'backups') {
            const canCreate = !sample && u && !error && !prompt &&
                (!report.capabilities || report.capabilities.snapshot);
            menu(246, 'Create backup', canCreate ?
                () => confirm('Back up app inventory and staged packages?', 'snapshot', { confirm: true }) : null,
                'create');
        } else if (page === 'cleaner') {
            const cleaner = report.cleaner;
            const automaticKnown = !error && cleaner && typeof cleaner.automatic === 'boolean';
            const reporting = !error && cleaner && cleaner.reporting;
            const reportingKnown = reporting && reporting.supported && reporting.configured;
            const state = (known, enabled) => known ? enabled ? 'On' : 'Off' : pending ? 'Loading…' : 'Unavailable';
            menu(246, 'Automatic cleanup: ' + state(automaticKnown, cleaner && cleaner.automatic),
                automaticKnown && !prompt ? () => confirm((cleaner.automatic ? 'Turn off' : 'Turn on') + ' automatic cleanup?',
                    'cleaner-automatic', {enabled:!cleaner.automatic,confirm:true}) : null, 'cleaner-automatic');
            cv.text('New cleanup starts at next boot', 56, 306, 17, t.dim);
            menu(320, 'Reporting: ' + state(reportingKnown, reporting && reporting.enabled),
                reportingKnown && !prompt ? () => confirm(reporting.enabled ?
                    'Stop sending diagnostic reports?' : 'Send UID changes and cleanup refusals to ' + reporting.host + '?',
                    'cleaner-reporting', {enabled:!reporting.enabled,confirm:true}) : null, 'cleaner-reporting');
            cv.text('Uploads redacted UID diagnostics', 56, 380, 17, t.dim);
        }
        if (page === 'network') {
            if (sample) cv.text('Sample data only', 49, 480, 20, t.dim);
            const xs = [498, 838, 1200];
            ['INTERFACE', 'IPv4 ADDRESS', 'SUBNET MASK'].forEach((label, i) =>
                cv.text(label, xs[i], 125, 20, t.dim, {font:'bold'}));
            const count = 6, step = 58;
            scroll = Math.min(scroll, Math.max(0, addresses.length - count));
            cv.scroll = addresses.length > count;
            if (!addresses.length) cv.text(unavailable ? 'Network information unavailable' : 'No IPv4 address available', 498, 176, 24, t.dim);
            addresses.slice(scroll, scroll + count).forEach((row, i) => {
                const y = 138 + step * i;
                cv.roundRect(480, y, 1060, step - 5, 10, i % 2 ? t.panelBottom : t.panelTop);
                row.forEach((value, col) => {
                    const opt = {font: col === 0 ? 'bold' : 'num', literal:true};
                    cv.text(fit(cv, value, 320, 27, opt), xs[col], y + 36, 27, col === 1 ? t.cold : t.text, opt);
                });
            });
            if (cv.scroll) {
                const height = count * step - 5, thumb = height * count / addresses.length;
                cv.roundRect(1559, 138 + (height - thumb) * scroll / (addresses.length - count), 6, thumb, 3, withAlpha(t.text, 0.3));
            }
            return;
        }
        const queued = report.orphans && report.orphans.queue;
        const message = error || (sample ? 'Sample data only' : pending ? 'Working…' :
            Number.isInteger(report.backupDeleted) ? report.backupDeleted + ' backups removed' :
                queuedUids().length ? queuedUids().length + ' queued. Restart required.' :
                queued ? 'UID ' + queued.uid + ' queued for startup' :
                report.restore ? 'Package staged for startup' : report.created ? 'Backup created' :
                    page === 'orphans' && scannedAt ? 'Last scan ' + formatTimestamp(scannedAt) : '');
        cv.text(fit(cv, message, 354, 20, { literal: true }), 49, 480, 20, error ? t.warn : t.dim, { literal: true });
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
            (scans.rows || []).forEach(row => {
                const name = row.id || 'Unknown app';
                if (!groups.has(name)) groups.set(name, []);
                groups.get(name).push(row);
            });
            Array.from(groups).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
                .forEach(([name, rows]) => {
                    const registered = Array.from(new Set(rows.map(row => row.reason)
                        .filter(reason => /^Registered copy uses UID \d+$/.test(reason || ''))));
                    entries.push([name + ' (' + rows.length + ')', registered.join(' · '), null, true]);
                    rows.sort((a,b) => (b.modifiedAt || 0) - (a.modifiedAt || 0) || b.uid - a.uid).forEach(row => {
                        const modified = Number.isFinite(row.modifiedAt)
                            ? 'Last modified ' + formatTimestamp(row.modifiedAt) : '';
                        const queued = queuedUids().includes(row.uid);
                        const action = selecting ? () => {
                            if (selection.has(row.uid)) selection.delete(row.uid);
                            else selection.set(row.uid,row);
                            error = '';
                            redraw();
                        } : () => open('orphan',row);
                        entries.push(['UID ' + row.uid + (queued ? ' · Queued' : ''), modified, action,
                            false, selecting ? selection.has(row.uid) : null]);
                    });
                });
        } else if (page === 'orphan') {
            const row = reviewed || chosen;
            if (row) {
                entries.push([row.id || 'Unknown app', [row.version, row.installedVersion && 'Registered ' + row.installedVersion, row.reason].filter(Boolean).join(' · '), null]);
                const queue = mode => confirm((mode === 'reclaim' ? 'Archive and reclaim' : 'Archive only') + ' UID ' + row.uid + ' at startup?',
                    'orphan-queue', { uid: row.uid, token: row.token, mode, confirm: true });
                if (!error && row.canArchive) entries.push(['Archive only', 'Keep the original home', !scans.queue ? () => queue('archive') : null]);
                if (!error && row.canReclaim) entries.push(['Archive and reclaim', 'Verify ownership and archive before removing the home', !scans.queue ? () => queue('reclaim') : null]);
            }
            (report.manualResults || []).forEach(result => {
                const when = result.at ? ' · ' + formatTimestamp(result.at) : '';
                entries.push(['Manual recovery: ' + result.status + when, result.reason || '', null]);
                const followup = result.followup;
                if (followup) {
                    const details = [];
                    if (followup.ownerUid != null) details.push('Owner UID ' + followup.ownerUid);
                    if (followup.quota) details.push('quota: ' + followup.quota);
                    if (followup.references != null) details.push(followup.references + ' references observed');
                    entries.push(['Read-only follow-up · ' + formatTimestamp(followup.at),
                        details.join(' · ') || 'No ownership details recorded', null]);
                    const blockers = (followup.incompleteReasons || []).concat(
                        followup.error || [], followup.truncated ? ['scan incomplete'] : []);
                    if (blockers.length) entries.push(['Checks still incomplete', blockers.join(' · '), null]);
                }
            });
        } else if (page === 'backup') {
            const verified = report.verification && chosen.name === report.verification.name ? report.verification : null;
            entries.push(['Verify backup', verified ? (verified.ok ? 'Checksum verification passed' : 'Checksum verification failed') : '',
                () => send('verify', { name: chosen.name })]);
            const preview = report.preview && report.preview.name === chosen.name ? report.preview.packages : [];
            if (chosen.canDelete) entries.push(['Delete this backup', 'Permanently remove this rollback snapshot',
                () => confirm('Permanently delete this backup?', 'backup-delete', {name:chosen.name,confirm:true})]);
            preview.forEach(pkg => entries.push([pkg.id + '  ' + pkg.version, pkg.blocked || 'Stage for the next start',
                pkg.blocked || error ? null : () => confirm('Restore ' + pkg.id + ' ' + pkg.version + '?', 'restore',
                    { name: chosen.name, file: pkg.file, confirm: true })]));
        } else if (page === 'cleaner') {
            const cleaner = report.cleaner;
            if (cleaner && !cleaner.installed) entries.push(['Orphan UID Cleaner is optional', 'Install it from its MGU Store source for cleanup history.', null]);
            if (cleaner && cleaner.upgradeRequired)
                entries.push(['Update Orphan UID Cleaner', 'Version 0.4.7 or later is required.', null]);
            if (cleaner && cleaner.installed && !cleaner.upgradeRequired) {
                (cleaner.manualHistory || []).forEach(result => {
                    const when = result.at ? ' · ' + formatTimestamp(result.at) : '';
                    entries.push(['UID ' + result.uid + ' · ' + result.status + when, result.reason || '', null]);
                });
                const status = cleaner.status;
                if (!status) entries.push(['No cleanup report yet', 'Reports appear after the cleaner runs at startup.', null]);
                else {
                    entries.push([status.counts.free + ' free · ' + status.counts.held + ' held',
                        formatTimestamp(status.at), null]);
                    (status.history || []).forEach(run => {
                        entries.push([formatTimestamp(run.at) + ' · ' + run.released + ' released',
                            run.stopReason, null]);
                        (run.apps || []).forEach(app => entries.push([app.app || 'Unknown app',
                            app.uids.join(', ') + ' · Backups verified before release', null]));
                    });
                    (status.apps || []).forEach(app => {
                        if (app.ready || app.deferred) entries.push([app.app || 'Unknown app',
                            app.ready + ' queued · ' + app.deferred + ' deferred', null]);
                        (app.skipped || []).forEach(row =>
                            entries.push([(app.app || 'Unknown app') + ' · UID ' + row.uid,row.reason,null]));
                    });
                }
            }
        } else {
            const snapshots = report.snapshots || [];
            if (snapshots.some(row => row.canDelete)) entries.push(['Delete all install backups',
                'Keep the factory rollback set',
                () => confirm('Permanently delete all install backups?', 'backup-delete-all', {confirm:true})]);
            entries = entries.concat(snapshots.map(row => [row.name, row.files + ' backup entries', () => open('backup', row)]));
        }
        if (!entries.length) {
            const empty = error === 'Maintenance setup required' ? 'Install a compatible maintenance updater and open this tab again.' :
                error ? 'Unable to load maintenance results' : pending ? 'Loading maintenance results…' :
                    sample ? 'Maintenance uses the updater on the head unit.' :
                        page === 'orphans' && report.orphans ? 'No orphan homes reported' :
                            page === 'backups' && report.snapshots ? 'No backups listed' : 'Maintenance results unavailable';
            cv.text(fit(cv, empty, 1044, 25), 483, 144, 25, t.dim);
        }
        const step = page === 'orphans' ? rowHeight : 61;
        const visible = Math.floor(390 / step);
        scroll = Math.min(scroll, Math.max(0, entries.length - visible));
        cv.scroll = entries.length > visible;
        entries.slice(scroll, scroll + visible).forEach((entry, index) => {
            const y = 100 + index * step;
            const compact = page === 'orphans';
            const height = step - (compact ? 3 : 8);
            cv.roundRect(480, y, 1060, height, 10, index % 2 ? t.panelBottom : t.panelTop);
            const titleSize = compact && entry[1] ? 16 : 24;
            const subtitleSize = compact ? 13 : 18;
            const left = typeof entry[4] === 'boolean' ? 527 : 497;
            if (left === 527) {
                cv.roundRect(497,y+8,17,17,3,entry[4] ? t.cold : t.dim);
                if (entry[4]) {
                    cv.line(500,y+16,504,y+20,2,t.panelBottom);
                    cv.line(504,y+20,511,y+12,2,t.panelBottom);
                }
            }
            cv.text(fit(cv, entry[0], 980-(left-497), titleSize, { literal: true, font: 'bold' }), left,
                y + (compact ? entry[1] ? 16 : 24 : 23), titleSize, entry[3] ? t.cold : t.text,
                { font: 'bold', literal: true });
            if (entry[1]) cv.text(fit(cv, entry[1], 1000-(left-497), subtitleSize, { literal: true }), left,
                y + (compact ? 34 : 44), subtitleSize, t.dim, { literal: true });
            if (entry[2] && !pending) cv.target(480, y, 1060, height, entry[2], 'maintenance-row-' + (scroll + index));
        });
        if (entries.length > visible) {
            const height = visible * step - 3;
            const thumb = Math.max(40, height * visible / entries.length);
            cv.roundRect(1559, 100 + (height - thumb) * scroll / (entries.length - visible),
                6, thumb, 3, withAlpha(t.text, 0.3));
        }
    }
    return { draw, open, scrollStep: () => page === 'orphans' ? rowHeight : page === 'network' ? 58 : 61, scroll: amount => { scroll = Math.max(0, scroll + amount); redraw(); } };
}

module.exports = { tab, request, canOfferStop };
