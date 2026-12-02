'use strict';
/*
 * The dashcam's engine and helpers, without a car, in virtual time.
 *
 *   recorder.js  against a fake camera link that behaves as BMW's icam2proxy does (as far as BMW's own Drive
 *                Recorder shows): setConfiguration echoed (clamped to what it accepts), startRecording -> RECORDING,
 *                storeVideo -> STORING, then back to RECORDING once the future seconds are written.
 *   storage.js   roots, clip naming, the library, quota and loop deletion, protection (in a temp folder).
 *   telemetry.js the sample ring and the CSV / GPX / SRT writers.
 *
 *   node tools/dashcam/test_dashcam.js
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..', '..');
const APP = path.join(ROOT, 'apps', 'dashcam');
const { Recorder, VIEWS, overlaps } = require(path.join(APP, 'recorder.js'));

let fails = 0, checks = 0;
const ok = (c, msg) => { checks++; if (!c) { fails++; console.log('FAIL ' + msg); } else if (process.env.VERBOSE) console.log('ok   ' + msg); };
const quiet = { info() {}, warn() {}, error() {} };
const log = process.env.VERBOSE ? { info: (m) => console.log('     ' + m), warn: (m) => console.log('  !  ' + m), error: (m) => console.log('  !! ' + m) } : quiet;

/* ---------------- virtual time ---------------- */

function vclock() {
    let t = 1000000, n = 0;
    let timers = [];
    const c = {
        now: () => 1764600000000 + t,           // 2025-12-01 14:40 UTC + t
        mono: () => t,
        setTimeout: (fn, ms) => { const e = { at: t + Math.max(0, ms || 0), fn, n: n++ }; timers.push(e); return e; },
        clearTimeout: (e) => { timers = timers.filter((x) => x !== e); },
    };
    const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
    c.advance = async (ms) => {
        const end = t + ms;
        for (;;) {
            await flush();
            timers.sort((a, b) => a.at - b.at || a.n - b.n);
            const e = timers[0];
            if (!e || e.at > end) break;
            timers.shift();
            t = e.at;
            e.fn();
        }
        t = end;
        await flush();
    };
    return c;
}

/* ---------------- a fake icam2proxy + camera unit ---------------- */

function fakeLink(clock, o) {
    o = o || {};
    const L = {
        calls: [], avail: o.avail !== false, status: 'IDLE', cfg: null, maxAccept: o.maxAccept || 1e9,
        writeMs: o.writeMs === undefined ? 1500 : o.writeMs, refuse: false, folders: [], fns: { s: [], c: [], i: [] },
    };
    const setStatus = (s) => { L.status = s; L.fns.s.forEach((f) => f(s)); };
    L.setStatus = setStatus;
    L.available = () => L.avail;
    L.attach = async () => { L.calls.push(['attach']); return 7; };
    L.detach = async (c) => { L.calls.push(['detach', c]); };
    L.changeState = async (c, app, view) => { L.calls.push(['state', app, view]); L.fns.i.forEach((f) => f({ application: app, mode: 'MODE_MOSAIK', perspective: view })); };
    L.configure = async (ms, kbps) => {
        L.calls.push(['configure', ms, kbps]);
        clock.setTimeout(() => { L.cfg = { maxDuration: Math.min(ms, L.maxAccept), maxBitrate: kbps }; L.fns.c.forEach((f) => f(L.cfg)); }, 50);
    };
    L.startBuffer = async () => { L.calls.push(['start']); clock.setTimeout(() => setStatus('RECORDING'), 200); };
    L.store = async (base, past, future) => {
        L.calls.push(['store', base, past, future, clock.mono()]);
        if (L.refuse) return;
        clock.setTimeout(() => setStatus('STORING'), 100);
        clock.setTimeout(() => { if (L.status !== 'STORING') return; L.folders.push(base); setStatus('RECORDING'); }, future * 1000 + L.writeMs);
    };
    L.reset = async () => { L.calls.push(['reset']); clock.setTimeout(() => setStatus('IDLE'), 100); };
    L.onStatus = (f) => L.fns.s.push(f);
    L.onConfig = (f) => L.fns.c.push(f);
    L.onIcam = (f) => L.fns.i.push(f);
    L.stores = () => L.calls.filter((x) => x[0] === 'store');
    return L;
}

function setup(over, linkOpts) {
    const clock = vclock();
    const link = fakeLink(clock, linkOpts);
    const o = Object.assign({ mode: 'event', pre: 20, post: 30, segment: 120, view: 7, bufferMs: 30000, kbps: 17500 }, over || {});
    let n = 0;
    const rec = new Recorder({
        link, log, clock, opts: () => o,
        newClip: (kind) => (o.noStorage ? null : { name: 'c' + (++n) + '_' + kind, base: '/x/c' + n + '_' + kind }),
    });
    const clips = [], protects = [];
    rec.on('clip', (c) => clips.push(c));
    rec.on('protect', (name) => protects.push(name));
    return { clock, link, o, rec, clips, protects };
}

(async () => {
    // ---- arming ----
    {
        const { clock, link, rec } = setup();
        rec.want(true);
        await clock.advance(2000);
        const names = link.calls.map((c) => c[0]);
        ok(rec.state === 'armed', 'arm: armed after want(true) (' + rec.state + ')');
        ok(JSON.stringify(names) === JSON.stringify(['attach', 'configure', 'state', 'start']), 'arm: attach, configure, DR_STANDBY, startRecording, in BMW\'s order: ' + names.join(','));
        ok(link.calls[1][1] === 30000 && link.calls[1][2] === 17500, 'arm: the buffer asked for: 30 s at 17500 kbit/s');
        ok(link.calls[2][1] === 'DR_STANDBY' && link.calls[2][2] === 7, 'arm: camera unit in DR_STANDBY, view 7 (all four)');
        ok(rec.effective && rec.effective.maxDuration === 30000, 'arm: the head unit\'s echo is the buffer in use');
        ok(rec.snapshot().bufferS === 30, 'arm: snapshot shows a 30 s buffer');
    }
    {
        const { clock, rec } = setup({ bufferMs: 120000 }, { maxAccept: 20000 });
        rec.want(true);
        await clock.advance(2000);
        ok(rec.bufferMs() === 20000, 'clamped: asked for 120 s, the head unit took 20 s: 20 s is used (' + rec.bufferMs() + ')');
    }
    {
        const { clock, link, rec } = setup({}, { avail: false });
        rec.want(true);
        await clock.advance(3000);
        ok(rec.state === 'waiting' && !link.calls.length, 'unavailable: waits, calls nothing');
        link.avail = true;
        await clock.advance(70000);
        ok(rec.state === 'armed', 'unavailable: arms once the camera service answers');
    }

    // ---- event mode ----
    {
        const { clock, link, rec, clips } = setup();
        rec.want(true);
        await clock.advance(40000);
        const r = rec.trigger('Screen');
        ok(r === 'saving', 'event: a trigger while armed saves (' + r + ')');
        await clock.advance(1000);
        const st = link.calls.filter((c) => c[0] === 'state');
        ok(st.length === 2 && st[1][1] === 'DR_ACTIVE', 'event: DR_ACTIVE before storeVideo, as BMW does');
        const s = link.stores();
        ok(s.length === 1 && s[0][2] === 20 && s[0][3] === 30, 'event: 20 s before, 30 s after (' + (s[0] || []).slice(2, 4) + ')');
        ok(rec.state === 'storing', 'event: storing while the head unit saves');
        await clock.advance(15000);
        const r2 = rec.trigger('Hardkey');
        ok(r2 === 'queued', 'event: a trigger during a clip is queued');
        await clock.advance(20000);
        ok(clips.length === 1 && clips[0].ok && clips[0].protect, 'event: the clip is saved, and covers its trigger');
        const s2 = link.stores();
        ok(s2.length === 2, 'event: the queued trigger saved right after (' + s2.length + ' stores)');
        if (s2.length === 2) {
            const a = s2[0], b = s2[1];
            const aEnd = a[4] + a[3] * 1000, bStart = b[4] - b[2] * 1000;
            ok(bStart <= aEnd && b[2] <= 5, 'event: the queued clip continues where the first ended (' + b[2] + ' s before, overlap ' + (aEnd - bStart) + ' ms)');
        }
        await clock.advance(40000);
        ok(clips.length === 2 && clips.every((c) => c.ok) && rec.state === 'armed', 'event: both saved, armed again');
        ok(rec.stats.gaps === 0, 'event: no gap');
    }
    {
        const { clock, link, rec } = setup({ pre: 60 });
        rec.want(true);
        await clock.advance(5000);
        rec.trigger('Screen');
        await clock.advance(1000);
        const s = link.stores()[0];
        ok(s && s[2] <= 5, 'event: 5 s after arming, at most what the buffer has held is asked for (' + (s && s[2]) + ' s)');
    }
    {
        const { clock, link, rec } = setup({ pre: 60 });
        rec.want(true);
        await clock.advance(90000);
        rec.trigger('Screen');
        await clock.advance(1000);
        ok(link.stores()[0][2] === 30, 'event: "before" longer than the buffer: the buffer\'s 30 s');
    }
    {
        const { clock, rec } = setup();
        ok(rec.trigger('Screen') === 'off', 'event: a trigger while off does nothing');
        await clock.advance(1000);
    }

    // ---- loop mode ----
    {
        const { clock, link, rec, clips, protects } = setup({ mode: 'loop', segment: 60 });
        rec.want(true);
        await clock.advance(20 * 60 * 1000);
        const s = link.stores();
        ok(s.length >= 18, 'loop: segments back to back (' + s.length + ' in 20 min of 60 s segments)');
        let cont = true;
        for (let i = 1; i < s.length; i++) {
            const prevEnd = s[i - 1][4] + s[i - 1][3] * 1000, start = s[i][4] - s[i][2] * 1000;
            if (start > prevEnd) cont = false;
        }
        ok(cont, 'loop: every segment starts before the last one ended (no gap)');
        ok(s.slice(1).every((x) => x[2] === 3), 'loop: each later segment reaches back 3 s (1.5 s writing + 1 s overlap)');
        ok(rec.stats.gaps === 0 && clips.every((c) => c.ok), 'loop: no gaps, every segment saved');
        ok(!clips.some((c) => c.protect), 'loop: nothing protected without a trigger');
        // a trigger 2 s into a segment: the one before covers its 20 s `pre` too
        const was = rec.clip;
        for (let i = 0; i < 700 && rec.clip === was; i++) await clock.advance(100);
        const cur = rec.clip;
        await clock.advance(2000);
        const r = rec.trigger('Crash');
        ok(r === 'marked', 'loop: a trigger marks (' + r + ')');
        ok(cur && cur.protect, 'loop: the segment being saved is protected');
        ok(protects.length === 1 && protects[0] === clips[clips.length - 1].name, 'loop: the segment before it is protected too (its 20 s "before" reach into it)');
        await clock.advance(70000);
        const after = clips.filter((c) => c.protect).map((c) => c.name);
        ok(after.indexOf(cur.name) >= 0, 'loop: the protected segment ends protected');
        await clock.advance(120000);
        ok(clips.filter((c) => c.protect).length === 1, 'loop: the segments after its 30 s "after" are not protected');
    }
    {
        // the head unit takes 40 s to write a segment, the buffer holds 30 s: what's lost is counted
        const { clock, rec, link } = setup({ mode: 'loop', segment: 60 }, { writeMs: 40000 });
        rec.want(true);
        await clock.advance(10 * 60 * 1000);
        ok(rec.stats.gaps > 0 && rec.stats.lostS > 0, 'loop: a gap the buffer can\'t reach back over is counted (' + rec.stats.gaps + ' gaps, ' + rec.stats.lostS + ' s)');
        ok(link.stores().slice(1).every((x) => x[2] === 30), 'loop: then each segment reaches back the whole buffer');
    }

    // ---- failures ----
    {
        const { clock, link, rec, clips } = setup();
        rec.want(true);
        await clock.advance(40000);
        link.refuse = true;
        rec.trigger('Screen');
        await clock.advance(10000);
        ok(clips.length === 1 && !clips[0].ok && /did not start/.test(clips[0].why), 'refused: no STORING: the clip failed (' + (clips[0] && clips[0].why) + ')');
        ok(rec.state === 'waiting', 'refused: waits before trying again');
    }
    {
        const { clock, link, rec } = setup({ mode: 'loop' });
        rec.want(true);
        await clock.advance(5000);
        link.setStatus('ERROR');
        await clock.advance(500);
        ok(rec.stats.errors === 1, 'error: counted');
        await clock.advance(10000);
        ok(link.calls.some((c) => c[0] === 'reset') && rec.armed(), 'error: reset, armed again');
    }
    {
        const { clock, link, rec } = setup({ mode: 'event' });
        rec.want(true);
        await clock.advance(5000);
        link.setStatus('IDLE');       // someone stopped the buffer
        await clock.advance(3000);
        ok(link.calls.filter((c) => c[0] === 'start').length === 2 && rec.state === 'armed', 'buffer stopped: started again');
    }
    {
        const { clock, link, rec, clips } = setup({ mode: 'loop', segment: 60 });
        rec.want(true);
        await clock.advance(30000);
        rec.want(false);
        await clock.advance(5000);
        ok(rec.state === 'storing' && !link.calls.some((c) => c[0] === 'detach'), 'off: a segment being saved is finished first');
        await clock.advance(60000);
        const tail = link.calls.slice(-2).map((c) => c[0]);
        ok(clips.length === 1 && clips[0].ok, 'off: the last segment is saved');
        ok(JSON.stringify(tail) === JSON.stringify(['reset', 'detach']) && rec.state === 'off', 'off: then the buffer is stopped and the camera unit let go (' + tail + ')');
    }
    {
        const { clock, link, rec } = setup();
        rec.want(true);
        await clock.advance(5000);
        link.cfg = { maxDuration: 20000, maxBitrate: 17500 };
        link.fns.c.forEach((f) => f(link.cfg));
        ok(rec.stats.foreign === 1 && /Another app/.test(rec.note), 'foreign: another app changing the buffer is noticed');
        ok(rec.bufferMs() === 20000, 'foreign: the buffer as it now is gets used');
    }
    {
        const { clock, link, o, rec } = setup({ mode: 'loop', segment: 60 });
        rec.want(true);
        await clock.advance(10000);
        o.bufferMs = 45000; o.kbps = 25000;
        rec.reconfigure();
        await clock.advance(70000);
        const cfg = link.calls.filter((c) => c[0] === 'configure');
        ok(cfg.length === 2 && cfg[1][1] === 45000 && cfg[1][2] === 25000, 'reconfigure: new buffer settings, between segments');
        ok(rec.armed(), 'reconfigure: recording again');
        o.view = 2;
        await clock.advance(70000);
        const st = link.calls.filter((c) => c[0] === 'state').pop();
        ok(st && st[2] === 2, 'view: taken at the next segment');
    }
    {
        const { clock, rec } = setup({ mode: 'loop', noStorage: true });
        rec.want(true);
        await clock.advance(5000);
        ok(/Nowhere to save/.test(rec.note) && rec.state === 'waiting', 'no storage: says so, keeps trying');
    }
    ok(VIEWS.length === 8 && overlaps({ from: 0, to: 10 }, { from: 9, to: 20 }) && !overlaps({ from: 0, to: 10 }, { from: 10, to: 20 }), 'views and overlaps');

    // ---- storage, telemetry ----
    if (fs.existsSync(path.join(__dirname, 'test_storage.js'))) await require('./test_storage.js')(ok, log);

    console.log((fails ? 'FAILED ' + fails + ' of ' : 'all ') + checks + ' checks' + (fails ? '' : ' passed'));
    process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('ERROR ' + (e && e.stack || e)); process.exit(2); });
