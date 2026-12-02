'use strict';
/**
 * usb.js - USB sticks: which are plugged in, write access, and copying clips to them.
 *
 * The head unit mounts a stick read-only. Writing takes a session from USBRWControl (instance MGU):
 * accquireRWSession { deviceID } (BMW's spelling) remounts it writable, releaseRWSession gives it back. The deviceID
 * is the DeviceManagement uniqueID from its deviceConnected broadcast, whose uriList[0] ends in the mount point.
 * BMW's Drive Recorder registers a file handler first (registerHandler { scheme: file, capability: FILE_PLAYER }),
 * so this does too, and the broadcasts come to it.
 *
 * Export: <stick>/DashCam/<clip>/ with the clip's files, our .csv and .gpx, and the .srt copied beside each .ts
 * under its name (a video player then shows the subtitles by itself).
 */
const fs = require('fs');
const path = require('path');
const util = require('util');
const EventEmitter = require('events');

const DM = 'de.bmw.infotainment.devicemanager.devicemanagement.DeviceManagement';
const RW = 'de.bmw.infotainment.usbrwcontrol.USBRWControl';
const FOLDER = 'DashCam';
const CHUNK = 1024 * 1024;

const open = util.promisify(fs.open), read = util.promisify(fs.read), write = util.promisify(fs.write),
    close = util.promisify(fs.close), stat = util.promisify(fs.stat), mkdir = util.promisify(fs.mkdir), readdir = util.promisify(fs.readdir);

const isOk = (r) => { const v = r && (r.USBRWResults !== undefined ? r.USBRWResults : r); return v === 'OK' || v === 1; };

async function mkdirp(p) {
    try { await mkdir(p); } catch (e) {
        if (e.code === 'EEXIST') return;
        if (e.code !== 'ENOENT') throw e;
        await mkdirp(path.dirname(p));
        await mkdir(p).catch((x) => { if (x.code !== 'EEXIST') throw x; });
    }
}

/** Copy src to dst in 1 MB pieces; onBytes(n) after each; cancelled() true stops it (dst left partial: deleted). */
async function copyFile(src, dst, onBytes, cancelled) {
    const { size } = await stat(src);
    const fi = await open(src, 'r');
    let fo;
    try {
        fo = await open(dst + '.part', 'w');
        const buf = Buffer.allocUnsafe(CHUNK);
        let done = 0;
        while (done < size) {
            if (cancelled && cancelled()) throw new Error('cancelled');
            const n = Math.min(CHUNK, size - done);
            const r = await read(fi, buf, 0, n, done);
            if (!r.bytesRead) throw new Error('short read');
            await write(fo, buf, 0, r.bytesRead, done);
            done += r.bytesRead;
            if (onBytes) onBytes(r.bytesRead);
        }
        await close(fo); fo = null;
        try { fs.unlinkSync(dst); } catch (e) { /* none */ }
        fs.renameSync(dst + '.part', dst);
    } catch (e) {
        if (fo) await close(fo).catch(() => {});
        try { fs.unlinkSync(dst + '.part'); } catch (x) { /* none */ }
        throw e;
    } finally { await close(fi).catch(() => {}); }
}

/**
 * The files to copy for a clip: [{ src, dst }] into destDir. clipDir: the head unit's folder; sidecar(ext): our
 * file beside it (or null).
 */
async function exportPlan(clipDir, destDir, sidecar) {
    const plan = [];
    let names = [];
    try { names = await readdir(clipDir); } catch (e) { /* no folder: just our files */ }
    names.forEach((f) => plan.push({ src: path.join(clipDir, f), dst: path.join(destDir, f) }));
    ['.csv', '.gpx'].forEach((ext) => { const s = sidecar(ext); if (s && fs.existsSync(s)) plan.push({ src: s, dst: path.join(destDir, path.basename(s)) }); });
    const srt = sidecar('.srt');
    if (srt && fs.existsSync(srt)) {
        const ts = names.filter((f) => /\.ts$/i.test(f));
        if (ts.length) ts.forEach((f) => plan.push({ src: srt, dst: path.join(destDir, f.replace(/\.ts$/i, '.srt')) }));
        else plan.push({ src: srt, dst: path.join(destDir, path.basename(srt)) });
    }
    for (const p of plan) { try { p.bytes = (await stat(p.src)).size; } catch (e) { p.bytes = 0; } }
    return plan;
}

class Usb extends EventEmitter {
    constructor(signals, log) {
        super();
        this.signals = signals; this.log = log;
        this.list = [];                 // [{ name, id, mount, free }]
        this.dm = null; this.rw = null; this.error = '';
        this.held = null;               // the device held writable (a stick used as the clips' storage)
        this.busy = false;
    }

    async init() {
        const S = this.signals;
        if (!S || !S.hasNative || !S.hasNative()) { this.error = 'no SOME/IP here'; return this; }
        try {
            this.rw = await S.proxy(RW, 'MGU');
            this.dm = await S.proxy(DM, '1');
            await S.on(this.dm, 'deviceConnected', (e) => this._connected(e), this.log);
            await S.on(this.dm, 'deviceDisconnected', (e) => this._gone(e), this.log);
            await S.on(this.dm, 'metadataEvent', (e) => this._meta(e), this.log);
            this._register();
        } catch (e) { this.error = e.message || String(e); this.log.warn('usb: ' + this.error); }
        return this;
    }

    _register() {
        this.signals.call(this.dm, 'registerHandler', { scheme: 'file', capability: 'FILE_PLAYER' }, 10000)
            .then((r) => this.log.info('usb: device handler ' + JSON.stringify(r)))
            .catch((e) => { this.log.warn('usb: registerHandler: ' + (e.message || e) + ' (again in 60 s)'); setTimeout(() => this._register(), 60000); });
    }

    _connected(e) {
        try {
            const uri = (e.uriList && e.uriList[0]) || '';
            const mount = uri.split(':').pop();
            if (!mount || mount.charAt(0) !== '/') return;              // a phone, not a file system
            this.list = this.list.filter((d) => d.id !== e.uniqueID && d.mount !== mount);
            this.list.push({ name: e.friendlyName || mount, id: e.uniqueID, mount, free: null });
            this.log.info('usb: ' + JSON.stringify(this.list[this.list.length - 1]));
            this.emit('change');
        } catch (x) { this.log.warn('usb: deviceConnected: ' + x.message); }
    }
    _gone(e) {
        const d = this.list.find((x) => x.id === e.uniqueID);
        if (!d) return;
        this.list = this.list.filter((x) => x !== d);
        if (this.held === d) this.held = null;
        this.log.info('usb: gone ' + d.name);
        this.emit('change');
    }
    _meta(e) {
        const d = this.list.find((x) => x.id === e.uniqueID);
        if (!d || !e.deviceMetadata) return;
        let free = null;
        const m = e.deviceMetadata;
        const v = typeof m.get === 'function' ? m.get('PARTITION_SIZES_FREE') : m.PARTITION_SIZES_FREE;
        if (Array.isArray(v) && v.length) free = parseInt(v[0], 10);
        if (free !== null && isFinite(free)) { d.free = free; this.emit('change'); }
    }

    /** A stick that can be written (known to the device manager), or null. */
    first() { return this.list.find((d) => typeof d.id === 'number' && fs.existsSync(d.mount)) || null; }

    async acquire(d) {
        if (!this.rw) throw new Error('no USB write control');
        const r = await this.signals.call(this.rw, 'accquireRWSession', { deviceID: d.id }, 120000);
        if (!isOk(r)) throw new Error('write access refused: ' + JSON.stringify(r));
        this.log.info('usb: writable ' + d.name);
    }
    async release(d) {
        if (!this.rw || !d) return;
        try { await this.signals.call(this.rw, 'releaseRWSession', { deviceID: d.id }, 300000); this.log.info('usb: released ' + d.name); }
        catch (e) { this.log.warn('usb: release: ' + (e.message || e)); }
    }
    /** Keep d writable (a stick as the clips' storage) until unhold(). */
    async hold(d) {
        if (this.held === d) return;
        await this.acquire(d);
        this.held = d;
    }
    async unhold() { const d = this.held; this.held = null; if (d) await this.release(d); }

    /**
     * Copy clips to the stick: items = [{ name, dir, sidecar(ext) }]. onProgress(fraction, name). Returns
     * { done: [names], failed: [{ name, why }] }.
     */
    async exportClips(d, items, onProgress, cancelled) {
        if (this.busy) throw new Error('an export is already running');
        this.busy = true;
        const out = { done: [], failed: [] };
        const mine = this.held !== d;
        try {
            if (mine) await this.acquire(d);
            const plans = [];
            for (const it of items) plans.push({ it, plan: await exportPlan(it.dir, path.join(d.mount, FOLDER, it.name), it.sidecar) });
            const total = plans.reduce((s, p) => s + p.plan.reduce((a, x) => a + x.bytes, 0), 0) || 1;
            let copied = 0;
            for (const p of plans) {
                if (cancelled && cancelled()) break;
                try {
                    await mkdirp(path.join(d.mount, FOLDER, p.it.name));
                    for (const f of p.plan) {
                        await copyFile(f.src, f.dst, (n) => { copied += n; if (onProgress) onProgress(Math.min(0.99, copied / total), p.it.name); }, cancelled);
                    }
                    out.done.push(p.it.name);
                } catch (e) {
                    out.failed.push({ name: p.it.name, why: e.code === 'EROFS' ? 'the stick is read-only' : e.code === 'ENOSPC' ? 'the stick is full' : (e.message || String(e)) });
                    if (e.code === 'ENOSPC' || e.code === 'EROFS') break;
                }
            }
        } finally {
            if (mine) await this.release(d);
            this.busy = false;
        }
        if (onProgress) onProgress(1, '');
        return out;
    }
}

module.exports = { Usb, copyFile, exportPlan, mkdirp, FOLDER, isOk };
