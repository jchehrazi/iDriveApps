'use strict';
/**
 * storage.js - where clips go, and the library of them.
 *
 * The head unit writes a clip itself (icam2proxy, its own user): storeVideo makes a folder at the path we give and
 * puts the video (.ts, its length "(<n>s)" added to the name when done), thumbnails (.jpg) and BMW's metadata
 * (.json) in it. So the folder above our clips must be one that icam2proxy can write in and this app can read and
 * delete in. The app makes it (mode 0777) at the first of `candidates` where it can; a root where the head unit then
 * saves nothing is marked bad (markBad) and the next one is used.
 *
 * NEVER BMW's Drive Recorder folders (/mnt/share/ent/driverecorder, /var/opt/public/ent/driverecorder): every time
 * BMW's app starts it deletes any folder there it doesn't know and all but its newest 10 recordings. allowed()
 * refuses them.
 *
 * Clip names: YYYYMMDD_HHMMSS_<Kind>[_n] (local time of its first second); beside each folder, our own files:
 * <name>.csv / .gpx / .srt (telemetry.js). Protection, exports and events are kept in the app's data folder
 * (storage.json), so they survive a rescan.
 */
const fs = require('fs');
const path = require('path');

const NAME_RE = /^(\d{8})_(\d{6})_([A-Za-z]+)(?:_(\d+))?$/;
const SIDECARS = ['.csv', '.gpx', '.srt', '.json'];
const FORBIDDEN = /\/(ent\/)?driverecorder(\/|$)/i;

const pad = (n, w) => String(n).padStart(w || 2, '0');

/** YYYYMMDD_HHMMSS of a time (local). */
function stamp(ms) {
    const d = new Date(ms);
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}
/** Parse a clip name: { wall (ms, local), kind, n } or null. */
function parseName(name) {
    const m = NAME_RE.exec(name);
    if (!m) return null;
    const d = m[1], t = m[2];
    const wall = new Date(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6)).getTime();
    return { wall, kind: m[3], n: m[4] ? +m[4] : 1 };
}
/** Seconds in a finished .ts name ("...(37s).ts"), or null while it is still being written. */
function tsSeconds(file) {
    const m = /\((\d+)s\)[^/]*\.ts$/i.exec(file);
    return m ? +m[1] : null;
}
/** May clips go here? Not one of BMW's recorder folders, and an absolute path. */
function allowed(p) {
    return typeof p === 'string' && path.isAbsolute(p) && !FORBIDDEN.test(p.replace(/\\/g, '/'));
}

/** rm -r for node 8 (no recursive rmdir). Throws the first error. */
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (st.isDirectory()) {
        fs.readdirSync(p).forEach((f) => rmrf(path.join(p, f)));
        fs.rmdirSync(p);
    } else fs.unlinkSync(p);
}

class Storage {
    /** o.log, o.dataDir (storage.json goes there; null: kept in memory only) */
    constructor(o) {
        this.log = o.log;
        this.file = o.dataDir ? path.join(o.dataDir, 'storage.json') : null;
        this.root = null; this.rootKind = null;
        this.probes = [];              // the last probe: [{ path, kind, ok, why }]
        this.cannotDelete = '';        // deleting failed (permissions): loop deletion can't work here
        this._cache = null;
        this.db = { bad: {}, protect: {}, exported: {}, events: {} };
        try { Object.assign(this.db, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch (e) { /* none yet */ }
    }

    _save() {
        if (!this.file) return;
        try {
            const tmp = this.file + '.' + process.pid + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this.db));
            fs.renameSync(tmp, this.file);
        } catch (e) { this.log.warn('storage: not saved: ' + e.message); }
    }

    /**
     * Find a root: the first candidate ({ path, kind: 'hdd' | 'usb', label }) this app can make (or has) and write
     * in, not marked bad. Returns the root or null; this.probes says why each one was or wasn't taken.
     */
    probe(candidates, append) {
        if (!append) this.probes = [];
        this.root = null; this.rootKind = null; this._cache = null;
        for (const c of candidates) {
            const r = { path: c.path, kind: c.kind, label: c.label || c.path, ok: false, why: '' };
            this.probes.push(r);
            if (!allowed(c.path)) { r.why = 'not allowed (BMW\'s recorder folder)'; continue; }
            if (this.db.bad[c.path]) { r.why = 'the head unit saved nothing here: ' + this.db.bad[c.path]; continue; }
            try {
                if (!fs.existsSync(c.path)) {
                    fs.mkdirSync(c.path, 0o777);
                    this.log.info('storage: made ' + c.path);
                }
                // the head unit's recorder runs as another user: it has to be able to make folders in here
                try { fs.chmodSync(c.path, 0o777); } catch (e) { /* not ours: may still be open to all */ }
                const st = fs.statSync(c.path);
                if (!st.isDirectory()) throw new Error('not a folder');
                if ((st.mode & 0o777) !== 0o777) r.note = 'mode ' + (st.mode & 0o777).toString(8) + ' (the head unit may not be able to write here)';
                const t = path.join(c.path, '.dashcam-probe-' + process.pid);
                fs.writeFileSync(t, 'probe');
                fs.unlinkSync(t);
                r.ok = true;
                this.root = c.path; this.rootKind = c.kind;
                this.log.info('storage: clips go to ' + c.path + (r.note ? ' (' + r.note + ')' : ''));
                break;
            } catch (e) {
                r.why = e.code || e.message;
            }
        }
        if (!this.root) this.log.warn('storage: nowhere to save: ' + JSON.stringify(this.probes));
        return this.root;
    }

    /** The head unit saved nothing in root p: don't use it again (until forget()). */
    markBad(p, why) {
        this.db.bad[p] = why || 'no clip appeared';
        this._save();
        this.log.warn('storage: ' + p + ' marked bad: ' + this.db.bad[p]);
        if (this.root === p) { this.root = null; this.rootKind = null; }
    }
    /** Try every root again. */
    forget() { this.db.bad = {}; this._save(); }
    /** The head unit saved a clip in root p: it works (a later failure there is not the root's fault). */
    verify(p) { if (!this.db.verified) this.db.verified = {}; if (!this.db.verified[p]) { this.db.verified[p] = Date.now(); this._save(); } }
    verified(p) { return !!(this.db.verified && this.db.verified[p]); }

    /** A new clip's name and folder (not made: the head unit makes it), or null with no root. */
    newClip(kind, wallMs) {
        if (!this.root) return null;
        const base = stamp(wallMs) + '_' + String(kind).replace(/[^A-Za-z]/g, '');
        let name = base, n = 1;
        while (fs.existsSync(path.join(this.root, name)) || (this._cache && this._cache.some((c) => c.name === name))) name = base + '_' + (++n);
        this._cache = null;
        return { name, base: path.join(this.root, name), root: this.root };
    }

    /** What is in a clip's folder: { exists, ready (every .ts finished), files, ts, bytes, seconds }. */
    inspect(name, root) {
        const dir = path.join(root || this.root || '', name);
        const out = { exists: false, ready: false, files: [], ts: [], bytes: 0, seconds: 0, dir };
        let list;
        try { list = fs.readdirSync(dir); } catch (e) { return out; }
        out.exists = true;
        list.forEach((f) => {
            let size = 0;
            try { size = fs.statSync(path.join(dir, f)).size; } catch (e) { /* gone */ }
            out.files.push(f); out.bytes += size;
            if (/\.ts$/i.test(f)) {
                const s = tsSeconds(f);
                out.ts.push({ file: f, seconds: s, bytes: size });
                if (s) out.seconds += s;
            }
        });
        out.ready = out.ts.length > 0 && out.ts.every((x) => x.seconds !== null);
        return out;
    }

    /** Our files beside a clip folder. */
    sidecar(name, ext, root) { return path.join(root || this.root, name + ext); }

    /** Every clip in the root, newest first: { name, wall, kind, bytes, seconds, ready, protect, exported, events }. */
    list() {
        if (this._cache) return this._cache;
        if (!this.root) return [];
        let names = [];
        try { names = fs.readdirSync(this.root).filter((n) => NAME_RE.test(n)); } catch (e) { return []; }
        const clips = names.map((name) => {
            const p = parseName(name), i = this.inspect(name);
            let side = 0;
            SIDECARS.forEach((ext) => { try { side += fs.statSync(this.sidecar(name, ext)).size; } catch (e) { /* none */ } });
            return {
                name, wall: p.wall, kind: p.kind, bytes: i.bytes + side, seconds: i.seconds, ready: i.ready, parts: i.ts.length,
                protect: !!this.db.protect[name], exported: !!this.db.exported[name], events: this.db.events[name] || [],
            };
        }).sort((a, b) => (b.wall - a.wall) || (a.name < b.name ? 1 : -1));
        this._cache = clips;
        return clips;
    }
    changed() { this._cache = null; }

    totals() {
        const l = this.list();
        const sum = (a) => a.reduce((s, c) => s + c.bytes, 0);
        const prot = l.filter((c) => c.protect);
        return { count: l.length, bytes: sum(l), seconds: l.reduce((s, c) => s + c.seconds, 0), protected: prot.length, protectedBytes: sum(prot) };
    }

    protect(name, on) {
        if (on) this.db.protect[name] = true; else delete this.db.protect[name];
        this._save(); this._cache = null;
    }
    isProtected(name) { return !!this.db.protect[name]; }
    noteEvent(name, ev) {
        (this.db.events[name] = this.db.events[name] || []).push(ev);
        this._save(); this._cache = null;
    }
    markExported(name) { this.db.exported[name] = Date.now(); this._save(); this._cache = null; }

    /** Delete a clip (its folder and our files beside it). Returns '' or why not. */
    remove(name) {
        if (!this.root || !NAME_RE.test(name)) return 'not a clip';
        try {
            rmrf(path.join(this.root, name));
            SIDECARS.forEach((ext) => rmrf(this.sidecar(name, ext)));
        } catch (e) {
            const why = e.code === 'EACCES' || e.code === 'EPERM' ? 'no permission to delete the head unit\'s files (' + e.code + ')' : e.message;
            this.cannotDelete = why;
            this.log.warn('storage: ' + name + ' not deleted: ' + why);
            this._cache = null;
            return why;
        }
        delete this.db.protect[name]; delete this.db.exported[name]; delete this.db.events[name];
        this._save(); this._cache = null;
        return '';
    }

    /**
     * Loop deletion: the oldest unprotected clips go until the clips take at most quotaBytes, and (freeBytes known)
     * at least keepFree is left on the disk. `busy` (a name) is never deleted. Returns { deleted: [names], short }:
     * short = bytes still over (everything left is protected, or deleting failed).
     */
    enforce(quotaBytes, opts) {
        const o = opts || {};
        const l = this.list().slice().reverse();          // oldest first
        let total = l.reduce((s, c) => s + c.bytes, 0);
        let free = typeof o.freeBytes === 'number' ? o.freeBytes : null;
        const over = () => Math.max(total - quotaBytes, free !== null && o.keepFree ? o.keepFree - free : 0);
        const deleted = [], now = o.now || Date.now();
        for (const c of l) {
            if (over() <= 0) break;
            // (a clip the head unit never finished goes too, once it is an hour old)
            if (c.protect || c.name === o.busy || (!c.ready && now - c.wall < 3600 * 1000)) continue;
            if (this.remove(c.name)) break;                // no permission: stop trying
            deleted.push(c.name);
            total -= c.bytes;
            if (free !== null) free += c.bytes;
        }
        if (deleted.length) this.log.info('storage: loop deleted ' + deleted.join(', '));
        return { deleted, short: Math.max(0, over()) };
    }
}

module.exports = { Storage, stamp, parseName, tsSeconds, allowed, rmrf, NAME_RE };
