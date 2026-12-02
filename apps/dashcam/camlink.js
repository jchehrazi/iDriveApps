'use strict';
/**
 * camlink.js - the camera side of recorder.js on the car: the head unit's camera proxy and video buffer over
 * SOME/IP, through the kit's signals.js. The same services, instances and calls as BMW's own Drive Recorder:
 *
 *   de.bmw.infotainment.video.cameraproxy.ICAM2Proxy, instance 1 (app.json: "*", for its inherited CameraProxy
 *     methods): clientAttach / clientDetach / changeState; fields currentState, streamInfo, targetBitrate
 *   de.bmw.infotainment.video.videobuffer.VideoBuffer, instance VideoBuffer: setConfiguration / startRecording /
 *     storeVideo / reset; fields currentStatus, currentConfiguration
 *
 * The binding may hand enums over as names or as wire numbers: both are taken.
 */
const ICAM = 'de.bmw.infotainment.video.cameraproxy.ICAM2Proxy';
const VB = 'de.bmw.infotainment.video.videobuffer.VideoBuffer';
const STATUS = ['IDLE', 'ERROR', 'RECORDING', 'STORING'];
const APPLICATIONS = { OFF: 0, TOPREARVIEW: 1, SIDEVIEW: 2, RFK: 3, OFFROAD: 20, DR_STANDBY: 50, DR_ACTIVE: 51, DR_CRASH: 52, REMOTE360: 60, SIGNAL_UNFILLED: 255 };
const MODES = { AUTOMATIC_CAMERA: 0, FIXED_CAMERA: 1, FREE_CAMERA: 2, BIRDSEYE_VIEW: 3, TRAILER_ZOOM: 4, MODE_MOSAIK: 50, SIGNAL_UNFILLED: 255 };
const PROXY_STATES = ['CAMERA_INACTIVE', 'CAMERA_INITIALIZING', 'CAMERA_READY', 'CAMERA_INHIBITED'];
const CALL_MS = 10000;

const nameOf = (table, v) => {
    if (typeof v !== 'number') return v === undefined || v === null ? null : String(v);
    const k = Object.keys(table).find((n) => table[n] === v);
    return k || String(v);
};
const statusOf = (v) => (typeof v === 'number' ? STATUS[v] || String(v) : v === undefined || v === null ? null : String(v));

class CamLink {
    constructor(signals, log) {
        this.signals = signals; this.log = log;
        this.icam = null; this.vb = null;
        this.icamOk = false; this.vbOk = false;
        this.error = '';
        this.streamInfo = null; this.proxyState = null; this.targetBitrate = null;
        this.fns = { s: [], c: [], i: [] };
    }

    async init() {
        const S = this.signals;
        if (!S || !S.hasNative || !S.hasNative()) { this.error = 'no SOME/IP here (not on the car)'; return this; }
        try {
            this.vb = await S.proxy(VB, 'VideoBuffer');
            await S.on(this.vb, 'currentStatus', (v) => this._status(v), this.log);
            await S.on(this.vb, 'currentConfiguration', (v) => this._config(v), this.log);
            await S.onAvailable(this.vb, (a) => { this.vbOk = a; if (a) this._read(this.vb, ['currentStatus', 'currentConfiguration']); });
        } catch (e) { this.error = 'video buffer: ' + (e.message || e); this.log.warn('camlink: ' + this.error); }
        try {
            this.icam = await S.proxy(ICAM, '1');
            await S.on(this.icam, 'currentState', (v) => this._icam(v), this.log);
            await S.on(this.icam, 'streamInfo', (v) => { this.streamInfo = v; }, this.log);
            await S.on(this.icam, 'cameraProxyState', (v) => { this.proxyState = nameOf({ CAMERA_INACTIVE: 0, CAMERA_INITIALIZING: 1, CAMERA_READY: 2, CAMERA_INHIBITED: 3 }, v); }, this.log);
            await S.onAvailable(this.icam, (a) => { this.icamOk = a; if (a) this._read(this.icam, ['currentState', 'streamInfo', 'cameraProxyState', 'targetBitrate']); });
        } catch (e) { this.error = (this.error ? this.error + '; ' : '') + 'camera proxy: ' + (e.message || e); this.log.warn('camlink: ' + this.error); }
        return this;
    }

    _read(p, fields) {
        fields.forEach((f) => {
            Promise.resolve().then(() => p.getValue(f, 3000)).then((v) => {
                if (f === 'currentStatus') this._status(v);
                else if (f === 'currentConfiguration') this._config(v);
                else if (f === 'currentState') this._icam(v);
                else if (f === 'streamInfo') this.streamInfo = v;
                else if (f === 'cameraProxyState') this.proxyState = nameOf({ CAMERA_INACTIVE: 0, CAMERA_INITIALIZING: 1, CAMERA_READY: 2, CAMERA_INHIBITED: 3 }, v);
                else if (f === 'targetBitrate') this.targetBitrate = typeof v === 'object' && v ? v.targetBitrate : v;
            }).catch(() => { /* no getter answer: the notification will come */ });
        });
    }
    _status(v) { const s = statusOf(v && typeof v === 'object' ? v.currentStatus : v); if (s) this.fns.s.forEach((f) => f(s)); }
    _config(v) {
        const c = v && (v.currentConfiguration || v);
        if (c && c.maxDuration !== undefined) this.fns.c.forEach((f) => f({ maxDuration: Number(c.maxDuration), maxBitrate: Number(c.maxBitrate) }));
    }
    _icam(v) {
        const s = v && (v.currentState || v);
        if (!s || s.application === undefined) return;
        const st = { application: nameOf(APPLICATIONS, s.application), mode: nameOf(MODES, s.mode), perspective: s.perspective };
        this.fns.i.forEach((f) => f(st));
    }

    available() { return !!(this.icam && this.vb && this.icamOk && this.vbOk); }
    onStatus(f) { this.fns.s.push(f); }
    onConfig(f) { this.fns.c.push(f); }
    onIcam(f) { this.fns.i.push(f); }

    _call(p, method, params) {
        if (!p) return Promise.reject(new Error('no ' + method + ': the service isn\'t there'));
        return this.signals.call(p, method, params || {}, CALL_MS);
    }
    async attach() {
        const r = await this._call(this.icam, 'clientAttach', { type: 'CLIENT_INDIRECT' });
        const cookie = typeof r === 'number' ? r : r && r.cookie;
        if (typeof cookie !== 'number') throw new Error('clientAttach gave no cookie: ' + JSON.stringify(r));
        return cookie;
    }
    detach(cookie) { return this._call(this.icam, 'clientDetach', { cookie }); }
    changeState(cookie, application, perspective) {
        return this._call(this.icam, 'changeState', { cookie, desiredState: { application, mode: 'MODE_MOSAIK', perspective: Number(perspective) } });
    }
    configure(maxDuration, maxBitrate) { return this._call(this.vb, 'setConfiguration', { newConfig: { maxDuration, maxBitrate } }); }
    startBuffer() { return this._call(this.vb, 'startRecording', {}); }
    store(baseFilename, secondsIntoPast, secondsIntoFuture) { return this._call(this.vb, 'storeVideo', { baseFilename, secondsIntoPast, secondsIntoFuture }); }
    reset() { return this._call(this.vb, 'reset', {}); }
}

module.exports = { CamLink, ICAM, VB, STATUS, APPLICATIONS, MODES, PROXY_STATES, nameOf, statusOf };
