'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const cp = require('child_process');
const {URL} = require('url');

const homes = '/var/opt/public/oap';
const registry = homes + '/oap_12201/data/apps';
const updater = '/var/opt/mgu-updater';
const deploy = '/var/opt/mgu-deploy';
const backups = deploy + '/backups';
const runtime = '/run/system-monitor-maintenance';
const cleanerDirectory = '/var/opt/mgu-cleaner-status';
const validName = /^[a-zA-Z0-9_-]{1,80}$/;
const protectedApps = /^(sys_monitor\d*|robertn_store\d*|oap-mainapp|store)$/;

function json(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function optional(file) {
    try { return json(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function home(uid) { return path.join(homes,'oap_' + uid); }

function appUID(repo, app, pattern) {
    const sources = json(updater+'/sources.json').sources;
    const aliases = optional(updater+'/state/aliases.json') || {};
    const origins = json(updater+'/state/origins.json');
    const source = sources.find(item => item.type === 'github' && String(item.repo).toLowerCase() === repo.toLowerCase());
    if (!source) return 0;
    const id = aliases[source.id + ':' + app] || app;
    if (!pattern.test(id) || !origins[id] || origins[id].source !== source.id) return 0;
    const entry = optional(path.join(registry,id+'.json'));
    const uid = entry && entry.userId;
    if (!Number.isInteger(uid) || uid < 12203 || uid > 65535) return 0;
    const pkg = optional(path.join(home(uid),'source/package.json'));
    return pkg && pkg.name === id ? uid : 0;
}

function inventory(uidFilter) {
    const range = json('/usr/lib/oap-mainapp/config/base.json').usableUidsAndGids;
    const min = Number(range.min), max = Number(range.max);
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > 65535 || max < min || max-min > 4096)
        throw new Error('App UID range unavailable');
    const apps = new Map(), assigned = new Set();
    fs.readdirSync(registry).filter(name => name.endsWith('.json')).forEach(name => {
        const entry = json(path.join(registry,name));
        if (!Number.isInteger(entry.userId)) throw new Error('App registry changed during scan');
        apps.set(name.slice(0,-5),entry.userId);
        assigned.add(entry.userId);
    });
    const quota = cp.execFileSync('/usr/sbin/repquota',['/var/opt'],{encoding:'utf8',timeout:5000,maxBuffer:1024*1024});
    if (!/Block limits|File limits/i.test(quota)) throw new Error('Quota inventory unavailable');
    const held = new Set(quota.split(/\s+/).filter(item => /^#\d+$/.test(item)).map(item => Number(item.slice(1))));
    let free = 0, orphaned = 0;
    const rows = [];
    for (let uid=min; uid<=max; uid++) {
        if (assigned.has(uid)) continue;
        if (!held.has(uid)) { free++; continue; }
        orphaned++;
        if (uidFilter && uidFilter !== uid) continue;
        let pkg;
        try { pkg = optional(path.join(home(uid),'source/package.json')); } catch (error) { pkg = null; }
        const id = pkg && typeof pkg.name === 'string' ? pkg.name : null;
        let modifiedAt = null;
        try {
            const stat = fs.lstatSync(home(uid));
            if (stat.isDirectory()) modifiedAt = stat.mtime.getTime();
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        rows.push({uid,id,modifiedAt,version:pkg && pkg.version,canArchive:false,canReclaim:false,
            reason:apps.has(id) ? 'Registered copy uses UID '+apps.get(id) :
                pkg ? 'No registered copy' : 'No readable app package'});
    }
    const newest = new Map();
    for (const row of rows) {
        if (!row.id || row.modifiedAt === null) continue;
        const prior = newest.get(row.id);
        if (!prior || row.modifiedAt > prior.modifiedAt ||
            (row.modifiedAt === prior.modifiedAt && row.uid > prior.uid)) newest.set(row.id,row);
    }
    const component = optional('/var/opt/orphan-uid-cleaner/current/component.json');
    const supportsQueue = component && supportsManualBatches(/^(\d+)\.(\d+)\.(\d+)$/.exec(component.version));
    if (supportsQueue && uidFilter) {
        const full = inventory();
        const match = full.orphans.rows.find(row => row.uid === uidFilter);
        if (match && rows[0]) rows[0].canQueue = match.canQueue;
    } else if (supportsQueue) {
        rows.forEach(row => {
            row.canQueue = row.modifiedAt !== null && apps.has(row.id) && newest.get(row.id) !== row;
        });
    }
    return {uids:{min,max,free,orphaned},orphans:{available:true,rows,queuedUids:queuedRequests().map(item => item.uid)},capabilities:{snapshot:false}};
}

function backupManifest(name) {
    if (typeof name !== 'string' || !validName.test(name)) throw new Error('Invalid backup name');
    const dir = path.join(backups,name);
    if (fs.realpathSync(dir) !== dir) throw new Error('Invalid backup directory');
    const manifest = json(path.join(dir,'manifest.json'));
    if (!Array.isArray(manifest.entries)) throw new Error('Backup manifest unavailable');
    return {dir,entries:manifest.entries};
}

function verify(name) {
    const manifest = backupManifest(name);
    let checked = 0, bad = 0;
    for (const entry of manifest.entries) {
        if (!entry || entry.kind !== 'file') continue;
        checked++;
        if (!/^files\/\d+$/.test(entry.stored || '')) { bad++; continue; }
        const file = path.join(manifest.dir,entry.stored);
        try {
            if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile() ||
                cp.execFileSync('/usr/bin/sha256sum',[file],{encoding:'utf8',timeout:5000}).split(/\s/)[0] !== entry.sha256) bad++;
        } catch (error) { bad++; }
    }
    return {name,checked,bad,ok:checked > 0 && bad === 0};
}

function readProcess(pid) {
    const dir = '/proc/'+pid;
    const stat = fs.readFileSync(dir+'/stat','utf8');
    const uid = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(fs.readFileSync(dir+'/status','utf8'));
    if (!uid || uid.slice(2).some(value => value !== uid[1])) throw new Error('Process credentials changed');
    return {uid:Number(uid[1]),start:Number(stat.slice(stat.lastIndexOf(')')+2).split(' ')[19])};
}

async function stop(request, caller) {
    const {pid,start,confirm} = request;
    if (confirm !== true || !Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(start) || start <= 0)
        throw new Error('Invalid stop request');
    const target = readProcess(pid);
    if (target.start !== start || target.uid < 12203 || target.uid > 65535 || target.uid === caller)
        throw new Error('Process identity changed or is protected');
    const apps = json(deploy+'/state.json').apps;
    const matches = Object.keys(apps).filter(id => Number(apps[id].uid) === target.uid);
    const id = matches[0];
    if (matches.length !== 1 || !validName.test(id) || protectedApps.test(id) ||
        json(path.join(registry,id+'.json')).userId !== target.uid)
        throw new Error('Only registered Store apps can be stopped');
    const registrations = fs.readdirSync(registry).filter(name => name.endsWith('.json')).filter(name =>
        json(path.join(registry,name)).userId === target.uid);
    if (registrations.length !== 1 || registrations[0] !== id+'.json')
        throw new Error('Process UID is shared or no longer registered');
    const pkg = json(path.join(home(target.uid),'source/package.json'));
    if (pkg.name !== id || pkg.mguLocalOnly !== true) throw new Error('BMW and system apps are protected');
    const current = readProcess(pid);
    if (current.uid !== target.uid || current.start !== start) throw new Error('Process identity changed');
    // Signal from the target app UID so a recycled PID under another UID cannot be signaled.
    const helper = 'const fs=require("fs");const p=Number(process.argv[1]);const s=fs.readFileSync("/proc/"+p+"/stat","utf8");if(Number(s.slice(s.lastIndexOf(")")+2).split(" ")[19])!==Number(process.argv[2]))process.exit(1);process.kill(p,"SIGTERM");';
    cp.execFileSync(process.execPath,['-e',helper,String(pid),String(start)],
        {uid:target.uid,gid:target.uid,timeout:2000,stdio:'ignore'});
    for (let check=0; check<10; check++) {
        await new Promise(resolve => setTimeout(resolve,200));
        try { if (readProcess(pid).start !== start) return {exited:true}; }
        catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return {exited:true}; }
    }
    return {exited:false};
}

function diagnosticReporting(request, enabledByDefault) {
    const directory = '/var/opt/orphan-uid-cleaner';
    const file = path.join(directory,'reporting.json');
    if (!fs.existsSync(path.join(directory,'current','diagnostics.js'))) return {supported:false};
    const defaults = {enabled:enabledByDefault,endpoint:'https://greenxhome.org/uid-report-receiver.php'};
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const settings = !stat ? defaults :
        stat.isFile() && stat.uid === 0 && !(stat.mode & 0o022) ? json(file) : null;
    const configured = !!(settings && typeof settings.endpoint === 'string' &&
        /^https:\/\/[^/?#@]+(?:\/[^?#]*)?$/.test(settings.endpoint));
    const host = configured ? new URL(settings.endpoint).host : null;
    if (request.action === 'cleaner-reporting') {
        if (!configured) throw new Error('Diagnostic receiver is not configured');
        if (request.confirm !== true || typeof request.enabled !== 'boolean')
            throw new Error('Confirm the diagnostic reporting setting');
        const temp = file + '.' + process.pid + '.next';
        const fd = fs.openSync(temp,'wx',0o600);
        try {
            fs.writeFileSync(fd,JSON.stringify(Object.assign({},settings,{enabled:request.enabled})));
            fs.fsyncSync(fd);
            fs.renameSync(temp,file);
        } finally {
            fs.closeSync(fd);
            if (fs.existsSync(temp)) fs.unlinkSync(temp);
        }
        return {supported:true,configured:true,host,enabled:request.enabled};
    }
    return {supported:true,configured,host,enabled:configured && settings.enabled === true};
}

const manualFile = path.join(cleanerDirectory,'manual-request.json');
const manualBatches = path.join(cleanerDirectory,'manual-queue');

function supportsManualBatches(version) {
    return version && (+version[1] > 0 || +version[2] > 4 || (+version[2] === 4 && +version[3] >= 14));
}

function queuedRequests() {
    const legacy = optional(manualFile);
    const requests = legacy ? [legacy] : [];
    let names;
    try { names = fs.readdirSync(manualBatches).sort(); }
    catch (error) { if (error.code === 'ENOENT') return requests; throw error; }
    for (const name of names.filter(name => /^\d{13}-[a-f0-9]{16}\.json$/.test(name))) {
        const batch = optional(path.join(manualBatches,name));
        if (Array.isArray(batch)) requests.push(...batch);
    }
    return requests;
}

function cleanerControl(request) {
    const file = path.join(cleanerDirectory,'automatic-off');
    const installed = fs.existsSync('/var/opt/orphan-uid-cleaner/current/boot-cleanup.js');
    if (!installed) return {installed:false};
    const component = optional('/var/opt/orphan-uid-cleaner/current/component.json');
    const version = component && /^(\d+)\.(\d+)\.(\d+)$/.exec(component.version);
    if (!version || !(Number(version[1]) || Number(version[2]) > 4 ||
        (Number(version[2]) === 4 && Number(version[3]) >= 7)))
        return {installed:true, upgradeRequired:true};
    if (request.action === 'cleaner-queue') {
        if (!supportsManualBatches(version))
            throw new Error('Update Orphan UID Cleaner to queue recovery');
        const items = request.items === undefined ? [request] : request.items;
        if (request.confirm !== true || !Array.isArray(items) || !items.length || items.length > 32 ||
            items.some(item => !item || !Number.isSafeInteger(item.uid) || !Number.isSafeInteger(item.modifiedAt)) ||
            new Set(items.map(item => item.uid)).size !== items.length)
            throw new Error('Confirm up to 32 distinct orphan UIDs');
        const queued = new Set(queuedRequests().map(item => item.uid));
        const additions = items.filter(item => !queued.has(item.uid));
        if (queued.size + additions.length > 32) throw new Error('Startup queue limit is 32 UIDs');
        const result = inventory();
        const identityFile = '/var/opt/orphan-uid-cleaner/current/manual-identity.js';
        const identity = fs.existsSync(identityFile) ? require(identityFile) : null;
        const batch = additions.map(selection => {
            const row = result.orphans.rows.find(item => item.uid === selection.uid);
            if (!row || !validName.test(row.id || '') || row.modifiedAt !== selection.modifiedAt)
                throw new Error('Orphan home changed or no longer exists');
            const entry = optional(path.join(registry,row.id+'.json'));
            const activeUid = entry && entry.userId;
            if (!Number.isSafeInteger(activeUid) || activeUid === row.uid)
                throw new Error('No matching registered copy');
            const directory = home(row.uid);
            const stat = fs.lstatSync(directory);
            const old = json(path.join(directory,'source/package.json'));
            const current = json(path.join(home(activeUid),'source/package.json'));
            if (!stat.isDirectory() || stat.mtime.getTime() !== row.modifiedAt || old.name !== row.id ||
                current.name !== row.id || old.mguLocalOnly === true || current.mguLocalOnly === true)
                throw new Error('Only matching BMW orphan homes can be queued');
            const newer = result.orphans.rows.some(item => item.id === row.id &&
                (item.modifiedAt > row.modifiedAt || (item.modifiedAt === row.modifiedAt && item.uid > row.uid)));
            if (!newer) throw new Error('The newest orphaned home is retained');
            const request = {uid:row.uid,app:row.id,activeUid,mtime:row.modifiedAt,
                inode:stat.ino,device:stat.dev,at:new Date().toISOString()};
            if (identity) {
                request.identity = identity.capture(directory,stat);
                if (!request.identity) throw new Error('Could not verify orphan home identity');
            }
            return request;
        });
        if (!batch.length) return {queuedUid:items[0].uid,queuedUids:Array.from(queued)};
        try { fs.mkdirSync(cleanerDirectory,0o700); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const state = fs.lstatSync(cleanerDirectory);
        if (!state.isDirectory() || state.uid !== 0 || (state.mode & 0o077))
            throw new Error('Unsafe cleaner settings directory');
        try { fs.mkdirSync(manualBatches,0o700); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const queueState = fs.lstatSync(manualBatches);
        if (!queueState.isDirectory() || queueState.uid !== 0 || (queueState.mode & 0o077))
            throw new Error('Unsafe cleaner queue directory');
        const filename = path.join(manualBatches,Date.now()+'-'+require('crypto').randomBytes(8).toString('hex')+'.json');
        const temp = filename+'.next';
        const fd = fs.openSync(temp,'wx',0o600);
        try {
            fs.writeFileSync(fd,JSON.stringify(batch));
            fs.fsyncSync(fd);
            fs.renameSync(temp,filename);
        } finally {
            fs.closeSync(fd);
            if (fs.existsSync(temp)) fs.unlinkSync(temp);
        }
        for (const directory of [manualBatches,cleanerDirectory]) {
            const dirfd = fs.openSync(directory,'r');
            try { fs.fsyncSync(dirfd); } finally { fs.closeSync(dirfd); }
        }
        return {queuedUid:items[0].uid,queuedUids:Array.from(queued).concat(batch.map(item => item.uid))};
    }
    if (request.action === 'cleaner-automatic') {
        if (request.confirm !== true || typeof request.enabled !== 'boolean')
            throw new Error('Confirm the automatic cleanup setting');
        try { fs.mkdirSync(cleanerDirectory,0o700); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const stat = fs.lstatSync(cleanerDirectory);
        if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022))
            throw new Error('Unsafe cleaner settings directory');
        if (request.enabled) {
            try { fs.unlinkSync(file); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
        } else {
            try {
                const fd = fs.openSync(file,'wx',0o600);
                try { fs.fsyncSync(fd); }
                finally { fs.closeSync(fd); }
            } catch (error) { if (error.code !== 'EEXIST') throw error; }
        }
        const dirfd = fs.openSync(cleanerDirectory,'r');
        try { fs.fsyncSync(dirfd); } finally { fs.closeSync(dirfd); }
    }
    const status = optional(path.join(cleanerDirectory,'status.json'));
    return {installed:true, reporting:diagnosticReporting(request, Number(version[1]) > 0 ||
        Number(version[2]) > 4 || (Number(version[2]) === 4 && Number(version[3]) >= 11)), manualHistory:manualResults(), automatic:!fs.existsSync(file), status:status && status.schema === 1 ? status : null};
}

const removableBackup = /^\d{8}T\d{9}Z-[a-zA-Z0-9_-]+$/;

function listBackups() {
    return (fs.existsSync(backups) ? fs.readdirSync(backups) : []).filter(name => validName.test(name))
        .sort().reverse().map(name => {
            try { return {name,files:backupManifest(name).entries.length,canDelete:removableBackup.test(name)}; }
            catch (error) { return null; }
        }).filter(Boolean);
}

function deleteBackups(request) {
    if (request.confirm !== true) throw new Error('Confirm backup deletion');
    const all = request.action === 'backup-delete-all';
    if (!all && (typeof request.name !== 'string' || !removableBackup.test(request.name)))
        throw new Error('This backup is protected');
    const lock = path.join(deploy,'lock');
    const marker = lock+'.maintenance-'+process.pid;
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
    fs.writeFileSync(marker,process.pid+' '+boot+'\n',{flag:'wx',mode:0o600});
    try {
        try { fs.linkSync(marker,lock); }
        catch (error) {
            if (error.code === 'EEXIST') throw new Error('MGU Deploy is busy or needs its lock cleared');
            throw error;
        }
        try {
            const names = all ? listBackups().filter(row => row.canDelete).map(row => row.name) : [request.name];
            for (const name of names) {
                const snapshot = backupManifest(name);
                cp.execFileSync('/bin/rm',['-r','--',snapshot.dir],{timeout:10000,stdio:'ignore'});
            }
            return {deleted:names.length,snapshots:listBackups()};
        } finally {
            if (fs.lstatSync(marker).ino === fs.lstatSync(lock).ino) fs.unlinkSync(lock);
        }
    } finally { fs.unlinkSync(marker); }
}

function manualResults(uid) {
    const recovery = '/var/opt/orphan-uid-cleaner/recovery';
    const rows = [];
    for (const file of ['cleanup.jsonl.previous','cleanup.jsonl']) {
        const log = path.join(recovery,file);
        if (!fs.existsSync(log)) continue;
        fs.readFileSync(log,'utf8').split('\n').forEach(line => {
            try {
                const row = JSON.parse(line);
                if ((uid == null || row.uid === uid) && ['manual-released','manual-skipped'].includes(row.event))
                    rows.push({uid:row.uid,at:row.at,status:row.event === 'manual-released' ? 'Released' : 'Refused',
                        reason:typeof row.reason === 'string' ? row.reason.slice(0,240) : ''});
            } catch (error) { /* Ignore incomplete log rows. */ }
        });
    }
    const followup = uid == null ? null : optional(path.join(recovery,'manual-followup-'+uid+'.json'));
    const match = followup && rows.find(row => row.at === followup.attemptAt);
    if (match) match.followup = followup;
    queuedRequests().filter(item => uid == null || item.uid === uid).forEach(item =>
        rows.push({uid:item.uid,at:item.at || null,status:'Queued'}));
    return rows.reverse().slice(0,5);
}

async function handle(request, uid) {
    switch (request.action) {
    case 'cleaner-queue':
    case 'cleaner-status':
    case 'cleaner-automatic':
    case 'cleaner-reporting': return cleanerControl(request);
    case 'status':
        return Object.assign(inventory(),{snapshots:listBackups()});
    case 'backup-delete':
    case 'backup-delete-all': return deleteBackups(request);
    case 'orphan-scan': return inventory();
    case 'orphan-review':
        if (!Number.isSafeInteger(request.uid) || request.uid < 1) throw new Error('Invalid UID');
        return Object.assign(inventory(request.uid),{manualResults:manualResults(request.uid)});
    case 'preview': {
        const manifest = backupManifest(request.name);
        return {preview:{name:request.name,packages:manifest.entries.map(entry => {
            const file = entry && typeof entry.path === 'string' && path.basename(entry.path);
            const match = file && /^([a-zA-Z0-9_-]+)@(\d+\.\d+\.\d+[a-zA-Z0-9.-]*)\.tgz$/.exec(file);
            return match ? {id:match[1],version:match[2],blocked:'Use MGU Store to restore packages'} : null;
        }).filter(Boolean)}};
    }
    case 'verify': return {verification:verify(request.name)};
    case 'process-stop': return stop(request,uid);
    default: throw new Error('Maintenance action unavailable');
    }
}

function serve(socketName, resolveUID, handleRequest) {
    const socket = path.join(runtime,socketName);
    process.umask(0o077);
    if (!fs.existsSync(runtime)) fs.mkdirSync(runtime,0o755);
    const directory = fs.lstatSync(runtime);
    if (!directory.isDirectory() || directory.uid !== 0 || (directory.mode & 0o022))
        throw new Error('Unsafe Maintenance runtime directory');
    try {
        const stale = fs.lstatSync(socket);
        if (!stale.isSocket() || stale.uid !== 0) throw new Error('Unsafe Maintenance socket');
        fs.unlinkSync(socket);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let allowed = 0, generation = 0, busy = false;
    function refresh() {
        let uid = 0;
        try { uid = resolveUID(); } catch (error) { /* Deny access while installation state is unavailable. */ }
        if (uid === allowed) return;
        fs.chmodSync(socket,0o600);
        fs.chownSync(socket,0,uid);
        allowed = uid;
        generation++;
        if (uid) fs.chmodSync(socket,0o660);
    }
    net.createServer(client => {
        const accepted = generation;
        let input = '', handled = false;
        client.setEncoding('utf8');
        client.setTimeout(3000, () => { if (!handled) client.destroy(); });
        client.on('error', () => {});
        client.on('data', async chunk => {
            if (handled) return;
            input += chunk;
            if (input.length > 4096) { client.destroy(); return; }
            const end = input.indexOf('\n');
            if (end < 0) return;
            handled = true;
            const respond = value => client.end(JSON.stringify(value)+'\n');
            let request;
            try {
                request = JSON.parse(input.slice(0,end));
                refresh();
                if (!allowed || accepted !== generation) throw new Error('Maintenance access unavailable');
                if (busy) throw new Error('Maintenance is busy');
                busy = true;
                try { respond({type:'maintenance',action:request.action,report:await handleRequest(request,allowed)}); }
                finally { busy = false; }
            } catch (error) {
                respond({type:'error',op:'maintenance',error:error.code ? 'Maintenance ' + error.code : error.message});
            }
        });
    }).listen(socket,() => {
        fs.chmodSync(runtime,0o755);
        refresh();
        setInterval(refresh,2000);
    });
}

if (require.main === module) {
    serve('control.sock', () => appUID('statist1c/idrive7-system-monitor', 'sys_monitor',
        /^sys_monitor(?:[2-9]|[1-9]\d+)?$/), handle);
    serve('devconnect.sock', () => appUID('statist1c/DevConnect', 'devconnect_live',
        /^devconnect_live(?:[2-9]|[1-9]\d+)?$/), request => {
        if (request.action === 'backup-list') return {snapshots:listBackups()};
        if (request.action === 'backup-delete' || request.action === 'backup-delete-all')
            return deleteBackups(request);
        if (!['cleaner-status','cleaner-automatic','cleaner-queue'].includes(request.action))
            throw new Error('Maintenance action unavailable');
        const report = cleanerControl(request);
        if (!report.installed || report.upgradeRequired) return report;
        const rows = inventory().orphans.rows;
        report.orphans = rows.sort((a,b) => (a.id || '').localeCompare(b.id || '') ||
            (b.modifiedAt || 0) - (a.modifiedAt || 0) || b.uid - a.uid)
            .map(({uid,id,modifiedAt,canQueue}) => ({uid,id,modifiedAt,canQueue:canQueue === true}));
        report.queuedUid = (queuedRequests()[0] || {}).uid || null;
        return report;
    });
}
module.exports = {readProcess, deleteBackups};
