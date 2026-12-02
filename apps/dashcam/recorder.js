'use strict';
/**
 * recorder.js - the recording engine. While it is armed the head unit's video buffer (VideoBuffer, served by
 * icam2proxy) keeps the last few seconds of the surround cameras; a clip is that buffer's past plus some seconds of
 * future, saved by the head unit into a folder we name. Two ways to use it:
 *
 *   event  a trigger (the camera hardkey, the screen, a crash, a g-force) saves `pre` seconds before it and `post`
 *          after. A trigger while a clip is being saved queues the next one, which starts where the last one ended.
 *   loop   back-to-back segments of `segment` seconds, each starting a second before the last one ended, so the
 *          drive is recorded whole. A trigger marks the segments that cover it as protected (never loop-deleted).
 *
 * The camera side is `link` (camlink.js on the car, a fake in tools/dashcam/test_dashcam.js), so every bit of timing
 * and state here runs without a car:
 *   link.available()                         the camera services answer
 *   link.attach() -> cookie                  ICAM2Proxy.clientAttach (CLIENT_INDIRECT)
 *   link.detach(cookie)                      ICAM2Proxy.clientDetach
 *   link.changeState(cookie, application, perspective)   ICAM2Proxy.changeState (mode MODE_MOSAIK)
 *   link.configure(maxDurationMs, maxBitrateKbps)        VideoBuffer.setConfiguration
 *   link.startBuffer()                       VideoBuffer.startRecording
 *   link.store(baseFilename, past, future)   VideoBuffer.storeVideo
 *   link.reset()                             VideoBuffer.reset
 *   link.onStatus(fn) / onConfig(fn) / onIcam(fn)   VideoBuffer.currentStatus (IDLE, ERROR, RECORDING, STORING),
 *                                            VideoBuffer.currentConfiguration, ICAM2Proxy.currentState
 *
 * The sequence is the one BMW's own Drive Recorder uses (attach, configure, DR_STANDBY, startRecording; DR_ACTIVE,
 * storeVideo; a clip is saved when the status goes from STORING back to RECORDING), with longer times allowed.
 *
 * Events: 'change' (anything shown changed), 'clip' (a clip ended: { name, base, kind, ok, why, protect, past,
 * future, wall, ... }), 'protect' (name: a clip already saved covers an event), 'event' (a trigger, as recorded).
 */
const EventEmitter = require('events');

/** Camera views: the perspective numbers the camera unit takes. BMW's recorder offers the first four. */
const VIEWS = [[7, 'All four'], [5, 'Front + rear'], [1, 'Front'], [2, 'Rear'], [3, 'Left'], [4, 'Right'],
    [6, 'Left + right'], [8, '3D view']];
const BMW_VIEWS = [7, 5, 1, 2];
const viewName = (v) => { const x = VIEWS.find((e) => e[0] === Number(v)); return x ? x[1] : 'View ' + v; };

const OVERLAP_S = 1;            // a loop segment starts this much before the last one ended
const STORE_START_MS = 8000;    // storeVideo taken, but the status never went to STORING: the save failed
const STORE_SLACK_S = 120;      // a clip still saving this long after its end: stuck
const BUFFER_START_MS = 10000;  // startRecording, then RECORDING within this
const CONFIG_ECHO_MS = 3000;    // after setConfiguration, the head unit reports what it took within this
const RETRY_MIN = 5000, RETRY_MAX = 60000;
const EVENT_KEEP_MS = 3600 * 1000;

const realClock = {
    now: () => Date.now(),
    mono: () => { const h = process.hrtime(); return h[0] * 1000 + h[1] / 1e6; },
    setTimeout: (f, ms) => setTimeout(f, ms),
    clearTimeout: (t) => clearTimeout(t),
};

const overlaps = (a, b) => a.from < b.to && b.from < a.to;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

class Recorder extends EventEmitter {
    /**
     * o.link, o.log, o.clock (optional), o.opts() -> { mode: 'event'|'loop', pre, post, segment (s), view,
     * bufferMs, kbps }, o.newClip(kind, wallMs) -> { name, base } or null (nowhere to save).
     */
    constructor(o) {
        super();
        this.link = o.link; this.log = o.log; this.clock = o.clock || realClock;
        this.opts = o.opts; this.newClip = o.newClip;
        this.wanted = false;
        this.state = 'off';             // off, arming, armed, storing, disarming, waiting (a retry is due)
        this.status = null;             // VideoBuffer.currentStatus
        this.config = null;             // VideoBuffer.currentConfiguration, as last reported
        this.effective = null;          // what the head unit took from our setConfiguration
        this.icam = null;               // ICAM2Proxy.currentState
        this.icamApp = null; this.viewSet = null;   // what we last asked of the camera unit
        this.cookie = -1;
        this.clip = null;               // the clip being saved
        this.recent = [];               // the last clips saved: { name, from, to } (mono ms)
        this.events = [];               // triggers: { kind, at, wall, from, to } (mono ms)
        this.pending = null;            // event mode: a trigger to save as soon as the buffer is free
        this.coverEnd = null;           // mono ms up to which the drive is saved (where the next segment continues)
        this.armedAt = 0;
        this.rearm = false;             // arm again before the next clip (new buffer settings, the buffer stopped)
        this.retryMs = 0; this.retryAt = 0;
        this.stats = { clips: 0, failed: 0, gaps: 0, lostS: 0, errors: 0, foreign: 0 };
        this.note = ''; this.lastError = '';
        this._waiters = []; this._cfgWaiters = [];
        this._busy = false; this._again = false; this._timer = null;
        this.link.onStatus((s) => this._onStatus(s));
        this.link.onConfig((c) => this._onConfig(c));
        this.link.onIcam((s) => { this.icam = s; this.emit('change'); });
    }

    /* ---------------- what the app asks ---------------- */

    /** Record (true) or not. The app wants it while recording is on and the car is in its drive state. */
    want(on) {
        on = !!on;
        if (on === this.wanted) return;
        this.wanted = on;
        this.log.info('recorder: ' + (on ? 'wanted' : 'not wanted'));
        if (on) { this.retryMs = 0; this.retryAt = 0; }
        this._kick();
        this.emit('change');
    }

    /** The buffer length or bitrate changed: arm again (between clips). */
    reconfigure() { this.rearm = true; this._kick(); }

    /** The camera view or mode changed: taken at the next clip. */
    poke() { this._kick(); }

    /**
     * A trigger (Hardkey, Screen, Crash, G-force...). Returns what happens: 'off', 'marked' (loop: the segments that
     * cover it are kept), 'queued' (saved right after the clip being saved), 'saving'.
     */
    trigger(kind) {
        const o = this.opts(), now = this.clock.mono();
        const ev = { kind, at: now, wall: this.clock.now(), from: now - o.pre * 1000, to: now + Math.max(1, o.post) * 1000 };
        this.events = this.events.filter((e) => now - e.at < EVENT_KEEP_MS).concat([ev]);
        this.emit('event', ev);
        if (!this.wanted) { this.log.info('recorder: trigger ' + kind + ' while off'); return 'off'; }
        this.recent.forEach((r) => { if (overlaps(r, ev)) this.emit('protect', r.name); });
        if (this.clip) {
            if (overlaps(this.clip, ev)) this.clip.protect = true;
            this.clip.events.push({ kind, wall: ev.wall });
        }
        if (o.mode === 'loop') { this.log.info('recorder: ' + kind + ' marks the segments around it'); this.emit('change'); return 'marked'; }
        const queued = this.state !== 'armed';
        // during a clip: the next one continues where it ends (its own `pre` is inside the clip being saved)
        if (!this.pending) this.pending = { kind, chain: this.state === 'storing' };
        this.log.info('recorder: ' + kind + (queued ? ' queued' : ' saving'));
        this._kick();
        this.emit('change');
        return queued ? 'queued' : 'saving';
    }

    /** The app is shutting down: let the camera unit go (best effort, nothing awaited). */
    shutdown() {
        if (this.cookie >= 0) Promise.resolve().then(() => this.link.detach(this.cookie)).catch(() => {});
        this.cookie = -1;
    }

    armed() { return this.state === 'armed' || this.state === 'storing'; }
    bufferMs() { return (this.effective && this.effective.maxDuration) || this.opts().bufferMs; }

    /** For the screens. */
    snapshot() {
        const now = this.clock.mono(), c = this.clip;
        return {
            wanted: this.wanted, state: this.state, status: this.status, config: this.config, effective: this.effective,
            icam: this.icam, cookie: this.cookie, pending: this.pending, note: this.note, lastError: this.lastError,
            stats: Object.assign({}, this.stats), bufferS: Math.round(this.bufferMs() / 1000),
            retryS: this.state === 'waiting' ? Math.max(0, Math.ceil((this.retryAt - now) / 1000)) : 0,
            clip: c ? {
                name: c.name, kind: c.kind, protect: c.protect, past: c.past, future: c.future,
                done: clamp(c.past + (now - c.calledAt) / 1000, 0, c.past + c.future), total: c.past + c.future,
            } : null,
            lastClip: this.lastClip || null,
        };
    }

    /* ---------------- the head unit's reports ---------------- */

    _onStatus(raw) {
        const s = String(raw);
        if (s === this.status) return;
        this.status = s;
        this.log.info('recorder: buffer ' + s);
        const c = this.clip;
        if (c && s === 'STORING') c.storing = true;
        if (c && c.storing && s !== 'STORING') {
            // saved (RECORDING), saved and the buffer stopped (IDLE), or failed (ERROR)
            this._finishClip(s !== 'ERROR', s === 'ERROR' ? 'the buffer reported ERROR' : '');
            if (s === 'IDLE') this.rearm = true;
            if (s === 'ERROR') this._fail(new Error('the video buffer reported ERROR'));
        } else if (s === 'ERROR' && (this.armed() || this.state === 'arming')) {
            this._fail(new Error('the video buffer reported ERROR'));
        } else if (s === 'IDLE' && this.state === 'armed') {
            // someone stopped the buffer (BMW's recorder going off?): start it again before the next clip
            this.log.warn('recorder: the buffer stopped while armed');
            this.rearm = true;
            this._kick();
        }
        this._waiters = this._waiters.filter((w) => !w.check());
        this.emit('change');
    }

    _onConfig(c) {
        if (!c) return;
        const cfg = { maxDuration: Number(c.maxDuration), maxBitrate: Number(c.maxBitrate) };
        this.config = cfg;
        if (this._cfgWaiters.length) {
            this.effective = cfg;
            this._cfgWaiters.splice(0).forEach((w) => w(cfg));
        } else if (this.armed() && this.effective && (cfg.maxDuration !== this.effective.maxDuration || cfg.maxBitrate !== this.effective.maxBitrate)) {
            this.stats.foreign++;
            this.note = 'Another app changed the video buffer (BMW\'s Drive Recorder?)';
            this.log.warn('recorder: buffer changed by someone else: ' + JSON.stringify(cfg));
            this.effective = cfg;
        }
        this.emit('change');
    }

    /* ---------------- the steps ---------------- */

    _kick(ms) {
        if (this._timer !== null) {
            if (ms) return;
            this.clock.clearTimeout(this._timer);
        }
        this._timer = this.clock.setTimeout(() => { this._timer = null; this._step(); }, ms || 0);
    }

    async _step() {
        if (this._busy) { this._again = true; return; }
        this._busy = true;
        try { await this._decide(); } catch (e) { this._fail(e); }
        this._busy = false;
        if (this._again) { this._again = false; this._kick(); }
    }

    async _decide() {
        if (this.state === 'storing') return;              // the status change that ends the clip kicks again
        if (!this.wanted) {
            if (this.state !== 'off') await this._disarm();
            return;
        }
        const now = this.clock.mono();
        if (this.retryAt > now) { this._set('waiting'); this._kick(this.retryAt - now); return; }
        if (!this.armed() || this.rearm) {
            await this._arm();
            if (!this.armed()) return;
        }
        const o = this.opts();
        if (o.mode === 'loop') return this._startClip('Loop', true);
        if (this.pending) { const p = this.pending; this.pending = null; return this._startClip(p.kind, p.chain); }
        // event mode, nothing to save: keep the camera unit on the chosen view
        if (this.viewSet !== o.view) await this._camera(this.icamApp || 'DR_STANDBY', o.view);
    }

    async _arm() {
        this._set('arming');
        const o = this.opts();
        if (!this.link.available()) { this.note = 'Waiting for the camera service'; this._retry(RETRY_MIN, true); return; }
        if (this.cookie < 0) {
            this.cookie = await this.link.attach();
            this.log.info('recorder: camera client ' + this.cookie);
        }
        if (this.status === 'ERROR' || (this.rearm && this.status === 'RECORDING')) {
            await this.link.reset();
            await this._waitStatus((s) => s === 'IDLE', 5000);
        }
        const want = { maxDuration: o.bufferMs, maxBitrate: o.kbps };
        if (this.rearm || !this.config || this.config.maxDuration !== want.maxDuration || this.config.maxBitrate !== want.maxBitrate) {
            const echo = new Promise((res) => {
                this._cfgWaiters.push(res);
                this.clock.setTimeout(() => { const i = this._cfgWaiters.indexOf(res); if (i >= 0) { this._cfgWaiters.splice(i, 1); res(null); } }, CONFIG_ECHO_MS);
            });
            await this.link.configure(want.maxDuration, want.maxBitrate);
            const took = await echo;
            this.effective = took || Object.assign({ assumed: true }, want);
            if (took && (took.maxDuration !== want.maxDuration || took.maxBitrate !== want.maxBitrate)) {
                this.log.warn('recorder: asked for ' + JSON.stringify(want) + ', the head unit took ' + JSON.stringify(took));
            } else this.log.info('recorder: buffer ' + want.maxDuration + ' ms at ' + want.maxBitrate + ' kbit/s');
        } else if (!this.effective) this.effective = this.config;
        await this._camera('DR_STANDBY', o.view);
        if (this.status !== 'RECORDING') {
            await this.link.startBuffer();
            if (!(await this._waitStatus((s) => s === 'RECORDING', BUFFER_START_MS))) {
                throw new Error('the video buffer did not start (status ' + this.status + ')');
            }
        }
        this.rearm = false;
        this.armedAt = this.clock.mono();
        this.retryMs = 0; this.retryAt = 0;
        this.note = '';
        this._set('armed');
    }

    async _camera(application, view) {
        if (this.icamApp === application && this.viewSet === view) return;
        await this.link.changeState(this.cookie, application, view);
        this.icamApp = application; this.viewSet = view;
    }

    /**
     * Past and future seconds for the next clip. A continuing clip (every loop segment, an event queued during a
     * clip) starts OVERLAP_S before the last one ended; what the buffer can't reach back to is a gap (lost).
     * Never more past than the buffer holds, or than it has held since it started.
     */
    _times(kind, cont) {
        const o = this.opts(), now = this.clock.mono();
        const bufS = Math.max(1, Math.floor(this.bufferMs() / 1000));
        const reach = Math.min(bufS, Math.max(1, Math.floor((now - this.armedAt) / 1000)));
        let past, gapS = 0;
        if (cont && this.coverEnd !== null) {
            const want = Math.ceil((now - this.coverEnd) / 1000) + OVERLAP_S;
            past = Math.min(want, reach);
            gapS = want - past;
        } else past = Math.min(kind === 'Loop' ? bufS : o.pre, reach);
        let future = kind === 'Loop' ? o.segment : o.post;
        if (past + future < 1) future = 1;
        return { past: Math.max(0, past), future, gapS };
    }

    async _startClip(kind, cont) {
        const o = this.opts();
        const t = this._times(kind, cont);
        if (t.gapS > 0) {
            this.stats.gaps++; this.stats.lostS += t.gapS;
            this.log.warn('recorder: ' + t.gapS + ' s between clips not saved (the buffer holds ' + Math.round(this.bufferMs() / 1000) + ' s)');
        }
        const now = this.clock.mono(), wall = this.clock.now();
        const clip = this.newClip(kind, wall - t.past * 1000, t.past, t.future);
        if (!clip) {
            this.note = 'Nowhere to save clips (see Diagnostics)';
            this.stats.failed++;
            this._retry(30000, true);
            return;
        }
        await this._camera('DR_ACTIVE', o.view);
        this.clip = Object.assign(clip, {
            kind, past: t.past, future: t.future, wall, calledAt: now, from: now - t.past * 1000, to: now + t.future * 1000,
            protect: false, events: [], storing: false,
        });
        // a trigger still to come in this clip's window (loop) protects it when it ends
        this.clip.protect = this.events.some((e) => overlaps(e, this.clip));
        this._set('storing');
        this.log.info('recorder: saving ' + clip.name + ' (' + t.past + ' s before, ' + t.future + ' s after)');
        await this.link.store(clip.base, t.past, t.future);
        if (this.clip !== clip) return;                     // already ended (a very short clip)
        const started = clip.storing || await this._waitStatus((s) => s === 'STORING' || clip.storing || this.clip !== clip, STORE_START_MS);
        if (this.clip !== clip) return;
        if (!started || !clip.storing) {
            this._finishClip(false, 'the head unit did not start saving (status ' + this.status + ')');
            this._retry(RETRY_MIN, false);
            return;
        }
        // stuck: still saving long after it should have ended
        const deadline = (t.future + STORE_SLACK_S) * 1000;
        this.clock.setTimeout(() => {
            if (this.clip !== clip) return;
            this._finishClip(false, 'still saving ' + STORE_SLACK_S + ' s after its end');
            this.rearm = true;
            this._fail(new Error('a clip did not finish saving'));
        }, deadline);
    }

    _finishClip(ok, why) {
        const c = this.clip;
        if (!c) return;
        this.clip = null;
        c.ok = ok; c.why = why || '';
        c.endedAt = this.clock.mono();
        this.lastEnded = c.endedAt;
        if (ok) {
            this.coverEnd = c.to;
            this.recent = this.recent.concat([{ name: c.name, from: c.from, to: c.to }]).slice(-6);
            this.stats.clips++;
            if (this.events.some((e) => overlaps(e, c))) c.protect = true;
        } else {
            this.stats.failed++;
            this.lastError = c.name + ': ' + c.why;
            this.log.warn('recorder: ' + c.name + ' failed: ' + c.why);
        }
        this.lastClip = { name: c.name, kind: c.kind, ok, why: c.why, seconds: c.past + c.future, protect: !!c.protect };
        if (this.state === 'storing') this._set(this.status === 'RECORDING' ? 'armed' : 'arming');
        if (this.status !== 'RECORDING') this.rearm = true;
        this.emit('clip', c);
        this._kick();
    }

    async _disarm() {
        this._set('disarming');
        try {
            if (this.status === 'RECORDING') await this.link.reset();
        } catch (e) { this.log.warn('recorder: reset: ' + e.message); }
        try {
            if (this.cookie >= 0) await this.link.detach(this.cookie);
        } catch (e) { this.log.warn('recorder: detach: ' + e.message); }
        this.cookie = -1; this.icamApp = null; this.viewSet = null;
        this.coverEnd = null; this.pending = null; this.rearm = false;
        this._set('off');
    }

    _retry(ms, quiet) {
        this.retryMs = Math.min(RETRY_MAX, Math.max(ms, this.retryMs * 2));
        this.retryAt = this.clock.mono() + this.retryMs;
        if (!quiet) this.log.info('recorder: trying again in ' + Math.round(this.retryMs / 1000) + ' s');
        if (this.state !== 'storing') this._set('waiting');
        this._kick(this.retryMs);
    }

    _fail(e) {
        const msg = (e && e.message) || String(e);
        this.stats.errors++;
        this.lastError = msg;
        this.log.warn('recorder: ' + msg);
        this.rearm = true;
        if (this.state === 'storing' && this.clip) return;   // the clip's end decides
        this._retry(RETRY_MIN, false);
    }

    _set(s) {
        if (this.state === s) return;
        this.state = s;
        this.emit('change');
    }

    /** Resolves true once check(status) holds, false after ms. */
    _waitStatus(check, ms) {
        if (check(this.status)) return Promise.resolve(true);
        return new Promise((res) => {
            const w = { check: () => { if (!check(this.status)) return false; this.clock.clearTimeout(w.timer); res(true); return true; } };
            w.timer = this.clock.setTimeout(() => { this._waiters = this._waiters.filter((x) => x !== w); res(false); }, ms);
            this._waiters.push(w);
        });
    }
}

module.exports = { Recorder, VIEWS, BMW_VIEWS, viewName, OVERLAP_S, realClock, overlaps };
