'use strict';
/*
 * The sequencer (apps/exterior_lights/sequencer.js) against a simulated body controller, through the kit's REAL Diag class
 * (kit/runtime/diag.js) on a fake TASU transport, in virtual time.
 *
 * The question it answers: do the selected lamps light together and go dark together? The fake car records
 * every lamp's on / off interval as the body controller would run it: lit from when it carries out the request,
 * for <ticks> x 10 ms, a lamp asked for again while lit takes the new time. That is checked against three ways
 * the head unit's transport might behave, because which one this car is has not been measured yet:
 *
 *   parallel  takes every request at once and passes them on together
 *   busy      refuses a request while one is in flight (APP_REQUEST_TEMPORARILY_NOT_ACCEPTED), ~200 ms each
 *   queue     takes every request at once but hands them to the body controller one by one, 200 ms apart
 *
 *   node tools/exterior_lights/test_sequencer.js
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const EventEmitter = require('events');

const ROOT = path.join(__dirname, '..', '..');
const { Diag } = require(path.join(ROOT, 'kit', 'runtime', 'diag.js'));
const { Sequencer, F, ORDER, MAX_ON_TICKS, MAX_MS, IND_PULSE_MS } = require(path.join(ROOT, 'apps', 'exterior_lights', 'sequencer.js'));
const Gate = require(path.join(ROOT, 'apps', 'exterior_lights', 'gate.js'));
const { LeverControl } = require(path.join(ROOT, 'apps', 'exterior_lights', 'levercontrol.js'));
const Presets = require(path.join(ROOT, 'apps', 'exterior_lights', 'presets.js'));

let fails = 0, checks = 0;
const ok = (c, msg) => { checks++; if (!c) { fails++; console.log('FAIL ' + msg); } else if (process.env.VERBOSE) console.log('ok   ' + msg); };
const info = (msg) => console.log('     ' + msg);
const log = { info() {}, warn() {}, error() {} };
const NAME_OF = {}; Object.keys(F).forEach((k) => { NAME_OF[F[k]] = k; });

/* ---------------- virtual time ---------------- */

function vclock() {
    let t = 0, n = 0;
    const q = [];
    const sleep = (ms) => new Promise((r) => q.push({ at: t + Math.max(0, ms || 0), r, n: n++ }));
    const turn = () => new Promise((r) => setImmediate(r));
    async function run(p, limitMs) {
        let done = false, val, err;
        p.then((v) => { done = true; val = v; }, (e) => { done = true; err = e; });
        while (!done) {
            await turn(); await turn();
            if (done) break;
            if (!q.length) throw new Error('stalled at ' + t + ' ms');
            q.sort((a, b) => a.at - b.at || a.n - b.n);
            const e = q.shift();
            t = Math.max(t, e.at);
            e.r();
            if (t > (limitMs || 1e7)) throw new Error('ran past ' + limitMs + ' ms');
        }
        if (err) throw err;
        return val;
    }
    return { now: () => t, sleep, run };
}

/* ---------------- the fake car ---------------- */

function fakeCar(clock, mode, o) {
    const opt = o || {};
    const lamps = {};                  // function name -> [{ on, off }]
    const sent = [];                   // { t, sid, data, verdict }
    let handler = null, busyUntil = 0, queueFree = 0;

    const reply = (atMs, uds) => clock.sleep(Math.max(0, atMs - clock.now())).then(() => {
        handler({ udsResponse: Buffer.from([0, 0, 0, 0, 0, 0, 0x40, 0, 0].concat(uds)), errorCode: 'NO_ERROR' });
    });

    /** The body controller carrying a request out, now. */
    function execute(sid, data) {
        const now = clock.now();
        if (sid === 0x10) return [0x50, data[0], 0, 0x32, 0x01, 0xF4];
        if (sid === 0x22) return data[0] === 0xD5 && data[1] === 0x42 ? [0x62, 0xD5, 0x42].concat(new Array(20).fill(0)) : [0x7F, 0x22, 0x31];
        if (sid === 0x2E && data[0] === 0xD5 && data[1] === 0x42) {
            if (data.length !== 6) return [0x7F, 0x2E, 0x13];
            if ((opt.refuse || []).indexOf(data[3]) >= 0) return [0x7F, 0x2E, 0x31];
            const name = NAME_OF[data[3]], ticks = data[4] * 256 + data[5];
            if (opt.bdcBusy && ticks > 0 && opt.bdcBusy(name, now)) return [0x7F, 0x2E, 0x21];   // busy: carried nothing out
            const l = lamps[name] || (lamps[name] = []);
            const cur = l.length && l[l.length - 1].off > now ? l[l.length - 1] : null;
            if (ticks === 0) { if (cur) cur.off = now; } else if (cur) cur.off = now + ticks * 10; else l.push({ on: now, off: now + ticks * 10 });
            return [0x6E, 0xD5, 0x42];
        }
        return [0x7F, sid, 0x11];
    }

    async function transport(target, sid, data) {
        await clock.sleep(2);                                   // the SOME/IP call itself
        const now = clock.now();
        const rec = { t: now, sid, data };
        sent.push(rec);
        if (target !== 0x40) { rec.verdict = 'NO_ERROR'; return 'NO_ERROR'; }
        if (mode === 'busy') {
            if (now < busyUntil) { rec.verdict = 'APP_REQUEST_TEMPORARILY_NOT_ACCEPTED'; return rec.verdict; }
            busyUntil = now + 200;
            clock.sleep(100).then(() => reply(now + 200, execute(sid, data)));
        } else if (mode === 'queue') {
            const at = Math.max(now + 100, queueFree);
            queueFree = at + 200;
            clock.sleep(at - now).then(() => reply(clock.now() + 100, execute(sid, data)));
        } else {
            // o.mute(t): the body controller gone quiet (the request lost, no reply); o.replyMs(t): how long after
            // carrying a request out its reply comes (25 ms); o.drop(): a positive reply lost on the way
            if (sid === 0x2E && opt.mute && opt.mute(now)) { rec.verdict = 'NO_ERROR'; return 'NO_ERROR'; }
            const lag = opt.replyMs ? opt.replyMs(now) : 25;
            clock.sleep(15).then(() => {
                const uds = execute(sid, data);
                if (sid === 0x2E && uds[0] === 0x6E && opt.drop && opt.drop()) return null;
                return reply(clock.now() + lag, uds);
            });
        }
        rec.verdict = 'NO_ERROR';
        return 'NO_ERROR';
    }

    const signals = {
        proxy: async () => ({}),
        on: async (p, ev, fn) => { handler = fn; },
        onAvailable: async (p, cb) => cb(true),
        call: async (p, method, args) => ({ TasuErrorEnum: await transport(args.targetAddress, args.serviceID, Array.prototype.slice.call(args.udsData)) }),
    };
    return { signals, lamps, sent };
}

async function make(mode, o) {
    const clock = vclock();
    const car = fakeCar(clock, mode, o);
    const diag = await new Diag(car.signals, log).init();
    diag.quiet = true; diag.busyLog = false;
    const allowed = (o && o.allowed) || (() => (clock.now() > ((o && o.untilMs) || 6000) ? 'test over' : null));
    const s = new Sequencer({ diag, log, allowed, now: clock.now, sleep: clock.sleep });
    return { s, car, clock, diag };
}

const spreadOf = (xs) => Math.max.apply(null, xs) - Math.min.apply(null, xs);
const IND_NAMES = ['indL', 'indR'];
/**
 * The beats of a run, grouped by time: each flash of an anchor lamp (one that is in every beat: not a turn signal)
 * with, for each other lamp, its flash overlapping it, if any. The turn signals keep their own pace, so they are in
 * some beats only. [{ anchor, members: { name: interval } }]
 */
function beatsOf(car, names) {
    const anchor = names.find((n) => IND_NAMES.indexOf(n) < 0);
    return (car.lamps[anchor] || []).map((A) => {
        const members = {};
        // of a lamp's flashes overlapping the anchor's, the one ending nearest it (a beat's lamps are meant to end
        // together; a long first, learning beat can still overlap the next one)
        names.forEach((n) => {
            const over = (car.lamps[n] || []).filter((x) => x.on < A.off && x.off > A.on);
            if (over.length) members[n] = over.sort((a, b) => Math.abs(a.off - A.off) - Math.abs(b.off - A.off))[0];
        });
        return { anchor: A, members };
    });
}

(async () => {
    // ---- found with a read only ----
    {
        const { s, car, clock } = await make('parallel');
        ok(await clock.run(s.find()) === 'fn' && car.sent.every((r) => r.sid === 0x22), 'found the light functions with reads only');
    }

    // ---- all together, under each transport ----
    const SETS = [['indL', 'indR', 'brake', 'reverse'], ORDER.slice()];
    for (const mode of ['parallel', 'busy', 'queue']) {
        for (const names of SETS) {
            const flashMs = 150;
            const { s, car, clock } = await make(mode, { untilMs: 9000 });
            await clock.run(s.find());
            car.sent.length = 0;
            await clock.run(s.start({ lights: names, pattern: 'together', flashMs, rate: 'normal' }), 60000);
            const tag = mode + ', ' + names.length + ' lights';
            const all = beatsOf(car, names), beats = all.length;
            ok(beats >= 3, tag + ': at least 3 beats ran (' + beats + ')');
            const others = names.filter((n) => IND_NAMES.indexOf(n) < 0);
            ok(all.every((b) => others.every((n) => b.members[n])), tag + ': every light but the turn signals in every beat');
            // the first volley: every request sent at the same moment (not one after another's reply)
            const firstTimes = car.sent.filter((r) => r.sid === 0x2E).slice(0, names.length).map((r) => r.t);
            ok(spreadOf(firstTimes) === 0, tag + ': the first volley\'s ' + names.length + ' requests all sent at the same moment');
            // from the second beat (the first one learns the transport): the lamps in a beat dark together, lit
            // together for the flash. The turn signals are only ever a short pulse (checked below), so not these
            let worstEnd = 0, worstOverlap = 1e9, worstOn = 0;
            for (let k = 1; k < beats; k++) {
                const b = Object.keys(all[k].members).filter((n) => IND_NAMES.indexOf(n) < 0).map((n) => all[k].members[n]);
                worstEnd = Math.max(worstEnd, spreadOf(b.map((x) => x.off)));
                worstOn = Math.max(worstOn, spreadOf(b.map((x) => x.on)));
                worstOverlap = Math.min(worstOverlap, Math.min.apply(null, b.map((x) => x.off)) - Math.max.apply(null, b.map((x) => x.on)));
            }
            ok(worstEnd <= 20, tag + ': every lamp goes dark within 20 ms of the others (worst ' + worstEnd + ' ms)');
            ok(worstOverlap >= flashMs - 20, tag + ': all lit together at least the flash length (worst ' + worstOverlap + ' ms)');
            if (mode === 'parallel') ok(worstOn <= 20, tag + ': and they light within 20 ms of each other (' + worstOn + ' ms)');
            info(tag + ': ' + beats + ' beats, lit within ' + worstOn + ' ms, dark within ' + worstEnd + ' ms, all lit together ' + worstOverlap + ' ms'
                + ', lead ' + Math.round(s.lead(names.length)) + ' ms');
            const ticks = car.sent.filter((r) => r.sid === 0x2E).map((r) => r.data[4] * 256 + r.data[5]);
            ok(ticks.every((x) => x <= MAX_ON_TICKS), tag + ': no request lights a lamp longer than ' + MAX_ON_TICKS * 10 + ' ms');
            if (names.indexOf('indL') >= 0) {
                const ind = car.sent.filter((r) => r.sid === 0x2E && (r.data[3] === F.indL || r.data[3] === F.indR)).map((r) => r.data[4] * 256 + r.data[5]);
                const lit = IND_NAMES.reduce((a, n) => a.concat(car.lamps[n].map((iv) => iv.off - iv.on)), []);
                ok(ind.length && ind.every((x) => x <= IND_PULSE_MS / 10) && Math.max.apply(null, lit) <= IND_PULSE_MS,
                    tag + ': every turn-signal command a pulse of at most ' + IND_PULSE_MS + ' ms (longest lit ' + Math.max.apply(null, lit) + ' ms, lead ' + Math.round(s.lead(names.length)) + ' ms)');
            }
            const end = clock.now();
            ok(names.every((n) => car.lamps[n].every((iv) => iv.off <= end)), tag + ': every lamp dark when it has stopped');
            const last = car.sent[car.sent.length - 1];
            ok(last.sid === 0x10 && last.data[0] === 0x01, tag + ': ends in the default session');
            ok(/test over/.test(s.note) && !s.running, tag + ': stopped by the checks, with the reason shown (' + s.note + ')');
        }
    }

    // ---- a volley that changes size (the turn signals sitting a beat out), on a queued transport ----
    {
        const names = ['brake', 'reverse', 'indL', 'indR'];
        const { s, car, clock } = await make('queue', { untilMs: 12000 });
        await clock.run(s.find());
        await clock.run(s.start({ lights: names, pattern: 'together', rate: 'fast', flashMs: 100, indEveryMs: 1000 }), 60000);
        const all = beatsOf(car, names), sizes = all.map((b) => Object.keys(b.members).length);
        let worst = 0;
        for (let k = 1; k < all.length; k++) worst = Math.max(worst, spreadOf(Object.keys(all[k].members).filter((n) => IND_NAMES.indexOf(n) < 0).map((n) => all[k].members[n].off)));
        ok(sizes.indexOf(2) > 0 && sizes.indexOf(4) === 0, 'queued, turn signals at 1 s: volleys of 4 and of 2 lights alternate (' + sizes.join(' ') + ')');
        ok(worst <= 20, 'queued, alternating sizes: every beat after the first dark together (worst ' + worst + ' ms)');
    }
    // ---- a size never seen (another selection): lined up from its very first beat, with what another size taught ----
    {
        const { s, car, clock } = await make('queue', { allowed: () => null });
        let until = 0;
        s.allowed = () => (clock.now() > until ? 'test over' : null);
        await clock.run(s.find());
        until = clock.now() + 8000;
        await clock.run(s.start({ lights: ORDER.slice(), pattern: 'together' }), 120000);     // 12 lights: learns the transport
        const second = ['parkL', 'parkR', 'brake', 'reverse', 'ess', 'rearFog'];
        for (const n of second) car.lamps[n] = [];
        until = clock.now() + 1500;                                                           // one beat of 6 lights
        await clock.run(s.start({ lights: second, pattern: 'together' }), clock.now() + 60000);
        const first = second.map((n) => car.lamps[n][0]).filter(Boolean);
        ok(first.length === 6 && spreadOf(first.map((x) => x.off)) <= 20,
            'queued, a new selection of 6 after 12: its first beat already dark together (' + spreadOf(first.map((x) => x.off)) + ' ms)');
    }

    // ---- both indicators: the user's case ----
    {
        const { s, car, clock } = await make('parallel', { untilMs: 3000 });
        await clock.run(s.find());
        await clock.run(s.start({ lights: ['indL', 'indR'], pattern: 'together', flashMs: 250 }), 60000);
        const L = car.lamps.indL, R = car.lamps.indR;
        ok(L.length === R.length && L.every((iv, k) => Math.abs(iv.on - R[k].on) <= 10 && Math.abs(iv.off - R[k].off) <= 10),
            'both indicators flash together on every beat (' + L.length + ' beats)');
    }

    // ---- the turn signals' own pace: a delay between their commands, theirs only ----
    {
        const cmds = (car, fn) => car.sent.filter((r) => r.sid === 0x2E && r.data[3] === fn && r.data[4] * 256 + r.data[5] > 0).map((r) => r.t);
        const gaps = (ts) => ts.slice(1).map((t, i) => t - ts[i]);
        const least = (xs) => Math.min.apply(null, xs);
        for (const [pattern, rate, flashMs, every] of [['together', 'fast', 100, undefined], ['together', 'fast', 100, 500],
            ['together', 'normal', 150, 1000], ['turn', 'fast', 100, 500], ['turn', 'fast', 100, undefined]]) {
            const want = every || 700;
            const { s, car, clock } = await make('parallel', { untilMs: 15000 });
            await clock.run(s.find());
            await clock.run(s.start({ lights: ['brake', 'reverse', 'indL', 'indR'], pattern, rate, flashMs, indEveryMs: every }), 60000);
            const L = cmds(car, F.indL), R = cmds(car, F.indR), B = cmds(car, F.brake);
            const tag = 'turn signals, ' + pattern + ' ' + rate + ', every ' + want + ' ms' + (every ? '' : ' (default)');
            ok(L.length >= 3 && least(gaps(L)) >= want - 5 && least(gaps(R)) >= want - 5,
                tag + ': never commanded closer together than that (closest ' + least(gaps(L)) + ' ms, ' + L.length + ' flashes)');
            // each side has its own pace: right may follow left at once (the order drawn), each side still paced
            if (pattern === 'turn') ok(least(L.map((t) => R.filter((r) => r > t).concat([Infinity])[0] - t)) < want, tag + ': each side its own pace (right follows left as drawn)');
            if (pattern === 'together') {
                ok(B.length > L.length * 1.5, tag + ': the other lights keep their own faster beat (brake ' + B.length + ', turn signals ' + L.length + ')');
                ok(L.length === R.length && L.every((t, i) => Math.abs(t - R[i]) <= 5), tag + ': left and right always in the same volley');
            }
            info(tag + ': turn signals ' + L.length + ' flashes, brake ' + B.length + ', closest turn-signal gap ' + least(gaps(L)) + ' ms');
        }
        // only the turn signals selected: they blink at their pace and carry on
        {
            const { s, car, clock } = await make('parallel', { untilMs: 10000 });
            await clock.run(s.find());
            await clock.run(s.start({ lights: ['indL', 'indR'], pattern: 'together', rate: 'fast', flashMs: 250 }), 60000);
            const g = gaps(cmds(car, F.indL));
            ok(g.length >= 10 && least(g) >= 695 && Math.max.apply(null, g) <= 800,
                'turn signals alone: a flash every ~700 ms (' + (g.length + 1) + ' flashes, gaps ' + least(g) + '-' + Math.max.apply(null, g) + ' ms)');
            ok(car.lamps.indL.every((iv, i) => Math.abs(iv.on - car.lamps.indR[i].on) <= 10), 'turn signals alone: left and right together');
        }
    }

    // ---- hold on: every lamp but the turn signals lit without a gap until it stops; the turn signals blink ----
    for (const mode of ['parallel', 'busy']) {
        const steady = ['high', 'brake', 'reverse'];
        const { s, car, clock } = await make(mode, { untilMs: 8000 });
        await clock.run(s.find());
        await clock.run(s.start({ lights: steady.concat(IND_NAMES), pattern: 'hold' }), 60000);
        ok(steady.every((n) => car.lamps[n].length === 1), mode + ', hold: every lamp but the turn signals lit once and kept lit (no gap) until stopped');
        const lastOn = Math.max.apply(null, steady.map((n) => car.lamps[n][0].on));
        const firstOff = Math.min.apply(null, steady.map((n) => car.lamps[n][0].off));
        ok(firstOff - lastOn > 5000, mode + ', hold: all lit together for ' + (firstOff - lastOn) + ' ms');
        // the turn signals: never held, a pulse at a time at their pace, left and right together
        const L = car.lamps.indL, R = car.lamps.indR;
        const gapsL = L.slice(1).map((iv, i) => iv.on - L[i].on);
        ok(L.length >= 5 && L.every((iv) => iv.off - iv.on <= IND_PULSE_MS) && Math.min.apply(null, gapsL) >= 690,
            mode + ', hold: the turn signals blink, never held: ' + L.length + ' pulses of at most ' + IND_PULSE_MS + ' ms, at least ' + Math.min.apply(null, gapsL) + ' ms apart');
        ok(L.length === R.length && L.every((iv, i) => Math.abs(iv.on - R[i].on) <= 210), mode + ', hold: left and right pulse together');
    }

    // ---- in turn: the original, one at a time; a light the car does not have is left out ----
    {
        const names = ['high', 'fog', 'indL', 'indR', 'brake'];
        const { s, car, clock } = await make('parallel', { untilMs: 6000, refuse: [F.fog] });
        await clock.run(s.find());
        await clock.run(s.start({ lights: names, pattern: 'turn', flashMs: 150, rate: 'fast' }), 60000);
        const all = [];
        names.forEach((n) => (car.lamps[n] || []).forEach((iv) => all.push(iv)));
        all.sort((a, b) => a.on - b.on);
        ok(all.every((iv, i) => i === 0 || iv.on >= all[i - 1].off), 'in turn: never two lamps lit at once');
        ok(s.unsupported.fog && !(car.lamps.fog || []).length, 'in turn: the front fog refused (NRC 31) is marked not on this car');
        ok(car.lamps.brake && car.lamps.brake.length >= 2, 'in turn: carries on with the others after the refusal');
    }

    // ---- together with a light the car refuses: stops, and says how to find which ----
    {
        const { s, car, clock } = await make('parallel', { refuse: [F.rearFog] });
        await clock.run(s.find());
        await clock.run(s.start({ lights: ['brake', 'rearFog'], pattern: 'together' }), 60000);
        ok(/refused \(NRC 31\).*In turn/.test(s.note) && !s.running, 'together, a refusal: stopped, In turn suggested (' + s.note + ')');
        ok(!(car.lamps.brake || []).some((iv) => iv.off > clock.now()), 'together, a refusal: the brake light handed back');
    }

    // ---- the checks: nothing sent when they say no ----
    {
        const { s, car, clock } = await make('parallel', { allowed: () => 'offroad mode switched on (settings): no' });
        await clock.run(s.find());
        car.sent.length = 0;
        await clock.run(s.start({ lights: ORDER, pattern: 'together' }));
        ok(!car.sent.length && /Not started: offroad/.test(s.note), 'checks saying no: not started, nothing sent');
    }

    // ---- headlight-unit lights: 30 s a press, then a rest (and only they wait for it) ----
    {
        const { s, car, clock } = await make('parallel', { allowed: () => null });
        await clock.run(s.find());
        await clock.run(s.start({ lights: ['high', 'brake', 'reverse'], pattern: 'together' }), 120000);
        ok(/Done \(30 s/.test(s.note) && clock.now() >= MAX_MS && clock.now() < MAX_MS + 3000, 'with the high beam: ends by itself after 30 s (' + s.note + ' at ' + clock.now() + ' ms)');
        car.sent.length = 0;
        await clock.run(s.start({ lights: ['cornL', 'reverse'], pattern: 'together' }));
        ok(/rest/.test(s.note) && !car.sent.length, 'right after, with a cornering light: resting, nothing sent (' + s.note + ')');
        // the rest holds back only selections with headlight lights
        const until = clock.now() + 5000;
        s.allowed = () => (clock.now() > until ? 'test over' : null);
        await clock.run(s.start({ lights: ['reverse', 'brake'], pattern: 'together' }), until + 60000);
        ok(car.sent.some((r) => r.sid === 0x2E) && /test over/.test(s.note), 'during the headlights\' rest, reverse and brake start at once (' + s.note + ')');
    }

    // ---- no headlight-unit lights: no time limit, no rest, no budget ----
    for (const [pattern, mode] of [['together', 'parallel'], ['hold', 'busy']]) {
        const names = ['reverse', 'brake', 'indL', 'indR', 'parkL', 'parkR', 'ess', 'fog', 'rearFog'];
        const h = { until: 0 };
        const { s, car, clock } = await make(mode, { allowed: () => null });
        s.allowed = () => (clock.now() > h.until ? 'test over' : null);
        await clock.run(s.find());
        h.until = clock.now() + 200000;                              // 3 min 20 s, over the headlights' 2 min budget
        await clock.run(s.start({ lights: names, pattern }), 400000);
        ok(/test over/.test(s.note) && clock.now() >= h.until, pattern + ', no headlight lights: ran past 30 s until the checks stopped it ('
            + Math.round(clock.now() / 1000) + ' s, "' + s.note + '")');
        if (pattern === 'hold') {
            ok(names.filter((n) => IND_NAMES.indexOf(n) < 0).every((n) => car.lamps[n].length === 1),
                'hold, no headlight lights: every lamp but the turn signals lit without a gap for 3 min 20 s');
            const P = car.lamps.indL, longest = Math.max.apply(null, P.slice(1).map((iv, i) => iv.on - P[i].on));
            ok(P.length > 50 && P.every((iv) => iv.off - iv.on <= IND_PULSE_MS) && longest <= 3000,
                'hold, no headlight lights: the turn signals blinked in short pulses the whole time (' + P.length + ' pulses, never more than ' + longest + ' ms apart)');
        }
        ok(!s.resting(), pattern + ', no headlight lights: no rest afterwards');
        car.sent.length = 0;
        h.until = clock.now() + 3000;
        await clock.run(s.start({ lights: ['reverse'], pattern }), clock.now() + 60000);
        ok(car.sent.some((r) => r.sid === 0x2E), pattern + ', no headlight lights: starts again at once');
        car.sent.length = 0;
        h.until = clock.now() + 3000;
        await clock.run(s.start({ lights: ['high'], pattern: 'together' }), clock.now() + 60000);
        ok(car.sent.some((r) => r.sid === 0x2E && r.data[3] === F.high), pattern + ': over 3 min of it used none of the headlights\' budget (the high beam still starts)');
    }

    // ---- stop: lamps handed back at once ----
    {
        const { s, car, clock } = await make('busy', { allowed: () => null });
        await clock.run(s.find());
        const run = s.start({ lights: ['high', 'brake', 'reverse'], pattern: 'hold' });
        clock.sleep(3000).then(() => s.stop());
        await clock.run(run, 60000);
        const t = clock.now();
        ok(['high', 'brake', 'reverse'].every((n) => car.lamps[n].every((iv) => iv.off <= t)) && s.note === 'Stopped', 'Stop: every lamp dark, "Stopped"');
        ok(t < 5000, 'Stop: it ends within about a volley of the press (' + (t - 3000) + ' ms)');
    }

    // ---- our own high beam is not a lever pull ----
    {
        const { s, clock } = await make('parallel', { untilMs: 2000 });
        await clock.run(s.find());
        let seen = null;
        clock.sleep(700).then(() => { seen = s.ownHigh(clock.now()); });
        await clock.run(s.start({ lights: ['high', 'brake'], pattern: 'together' }), 60000);
        ok(seen === true && !s.ownHigh(clock.now()), 'ownHigh: true mid-run with the high beam, false once stopped');
    }

    // ---- the flasher lever (levercontrol.js), read every 100 ms as the car's signal is ----
    {
        const ON = { statusMainBeam_headlightFlasher: 'EIN' }, OFF = { statusMainBeam_headlightFlasher: 'AUS' };
        const NON_HEAD = ['reverse', 'brake', 'indL', 'indR'];
        /** A lever scene: the real sequencer and the fake car, the beam polled every 100 ms, scene(api) driving it. */
        async function leverScene(o, scene) {
            const { s, car, clock } = await make('parallel', { allowed: () => null });
            await clock.run(s.find());
            const acts = [], st = { beam: false, done: false };
            const lc = new LeverControl({ seq: s, enabled: () => o.enabled !== false, blocked: () => o.blocked || null,
                options: () => ({ lights: o.lights || NON_HEAD, pattern: o.pattern || 'hold' }), start: o.start ? () => o.start(s) : null });
            const poll = (async () => {
                while (!st.done) { const a = lc.signal(st.beam ? ON : OFF, clock.now()); if (a) acts.push(a); await clock.sleep(100); }
            })();
            // three quick pulls: 300 ms each, 500 ms apart, after the beam has been off a while
            const pulls = async (n, gapMs) => {
                await clock.sleep(1200);
                let released = null;
                for (let i = 0; i < (n || 3); i++) { st.beam = true; await clock.sleep(300); st.beam = false; released = clock.now(); await clock.sleep(gapMs || 500); }
                return released;                                 // when the last pull let go
            };
            const until = async (cond, ms) => { const t = clock.now(); while (!cond() && clock.now() - t < ms) await clock.sleep(50); };
            const out = await clock.run((async () => { const r = await scene({ s, clock, pulls, until }); st.done = true; await poll; return r; })(), 400000);
            return { s, car, clock, acts, out };
        }

        // started with three pulls, a run without headlight lights; past 30 s, three more pulls stop it
        {
            const { s, car, clock, acts, out } = await leverScene({ pattern: 'hold' }, async ({ s, clock, pulls, until }) => {
                await pulls();
                const started = s.running;
                await clock.sleep(45000);
                const later = s.running;
                const released = await pulls();
                await until(() => !s.running, 5000);
                return { started, later, released };
            });
            const darkAt = Math.max.apply(null, NON_HEAD.map((n) => car.lamps[n][car.lamps[n].length - 1].off));
            out.took = darkAt - out.released;
            ok(out.started === 'hold' && acts[0] === 'start', 'lever: three pulls start a run without headlight lights');
            ok(out.later === 'hold', 'lever: still running 45 s later (no time limit)');
            ok(acts[1] === 'stop' && acts.length === 2 && !s.running && s.note === 'Stopped', 'lever: three more pulls stop it (' + acts.join(', ') + ', "' + s.note + '")');
            ok(NON_HEAD.every((n) => car.lamps[n].every((iv) => iv.off <= clock.now())) && out.took < 2000,
                'lever: every light dark ' + out.took + ' ms after the third pull is let go');
        }
        // a run started on the screen: the lever stops it too, in each pattern
        for (const pattern of ['together', 'hold', 'turn']) {
            const { s, acts } = await leverScene({ pattern }, async ({ s, clock, pulls, until }) => {
                s.start({ lights: NON_HEAD, pattern, flashMs: 150 });
                await clock.sleep(40000);
                await pulls();
                await until(() => !s.running, 5000);
            });
            ok(acts.join() === 'stop' && !s.running && s.note === 'Stopped', 'lever: stops a run started on the screen (' + pattern + ', after 40 s)');
        }
        // the Lever setting off: pulls do nothing, the run carries on
        {
            const { s, acts, out } = await leverScene({ enabled: false }, async ({ s, clock, pulls }) => {
                s.start({ lights: NON_HEAD, pattern: 'hold' });
                await clock.sleep(5000);
                await pulls();
                const r = s.running;
                s.stop();
                await clock.sleep(3000);
                return r;
            });
            ok(!acts.length && out === 'hold', 'lever setting off: three pulls neither start nor stop it');
        }
        // not a set of three: one flash, or pulls too far apart, leaves the run alone
        {
            const { s, acts, out } = await leverScene({}, async ({ s, clock, pulls }) => {
                s.start({ lights: NON_HEAD, pattern: 'together' });
                await clock.sleep(5000);
                await pulls(1);
                await pulls(3, 2000);
                const r = s.running;
                s.stop();
                await clock.sleep(3000);
                return r;
            });
            ok(!acts.length && out === 'together', 'lever: a single flash or slow pulls do not stop it');
        }
        // the offroad checks saying no: three pulls do not start it
        {
            const { acts } = await leverScene({ blocked: 'offroad mode switched on (settings): no' }, async ({ pulls }) => { await pulls(); });
            ok(!acts.length, 'lever: no start while the offroad checks say no');
        }
        // the lever set to start the Sequencer: three pulls play the chosen sequence, three more stop it
        {
            const rear = Presets.clean(null, Presets.DEFAULTS[3]);
            const { s, acts, out } = await leverScene({ start: (q) => q.play(rear.beats, { beatMs: rear.beatMs }) }, async ({ s, clock, pulls, until }) => {
                await pulls();
                const first = s.running;
                await clock.sleep(40000);
                const later = s.running;
                await pulls();
                await until(() => !s.running, 5000);
                return { first, later };
            });
            ok(out.first === 'sequence' && out.later === 'sequence' && acts.join() === 'start,stop' && !s.running,
                'lever set to the Sequencer: three pulls play the sequence (still playing 40 s later), three more stop it');
        }
    }

    // ---- the Sequencer: drawn sequences (presets.js), each beat's lights in one volley ----
    {
        const D = Presets.DEFAULTS, KNOWN = Presets.LIGHTS.map((l) => l[0]);
        ok(D.length === 6 && D.every((p) => p.beats.length === 16), 'presets: six sequences of 16 beats');
        ok(Presets.EFFECTS.length === 9 && Presets.EFFECTS.every((e) => {
            const p = Presets.clean(null, D[0]);
            return Presets.fill(p, e[0]) && p.name === e[1] && p.beats.length === 16 && p.beats.every((b) => b.every((f) => KNOWN.indexOf(f) >= 0));
        }), 'presets: all nine effects fill a slot with 16 beats of known lights');
        const tmp = path.join(os.tmpdir(), 'exl-presets-' + process.pid + '.json');
        const list = Presets.load(tmp);
        Presets.toggle(list[2], 1, 'reverse'); Presets.fill(list[3], 'pingpong'); list[4].beatMs = 500;
        Presets.save(tmp, list);
        const back = Presets.load(tmp);
        try { fs.unlinkSync(tmp); } catch (e) { /* gone */ }
        ok(back[2].beats[1].indexOf('reverse') >= 0 && back[3].name === 'Knight Rider' && back[4].beatMs === 500 && back[0].name === D[0].name,
            'presets: a toggled cell, an effect and a beat length kept across a save and a load');

        // sends of 2E D542 grouped by the moment they went out (one volley), lit ones only
        const volleys = (car) => {
            const by = {};
            car.sent.filter((r) => r.sid === 0x2E && r.data[4] * 256 + r.data[5] > 0).forEach((r) => {
                (by[r.t] = by[r.t] || []).push(NAME_OF[r.data[3]]);
            });
            return by;
        };
        // Welcome: 250 ms beats, the high beam in it: every beat's lights in one volley, 30 s a press, then a rest
        {
            const p = Presets.clean(null, D[0]);
            const { s, car, clock } = await make('parallel', { allowed: () => null });
            await clock.run(s.find());
            car.sent.length = 0;
            const seen = [];
            s.on('beat', (b) => { if (b !== null) seen.push([clock.now(), b]); });
            await clock.run(s.play(p.beats, { beatMs: p.beatMs }), 120000);
            const V = volleys(car);
            const later = seen.filter(([t]) => t > 2000);       // after the first round (the transport learned)
            const exact = later.every(([t, b]) => {
                const want = ORDER.filter((k) => p.beats[b].indexOf(k) >= 0);
                const got = (V[t + 2] || []).slice().sort().join();
                return !want.length ? !V[t + 2] : got === want.slice().sort().join();
            });
            ok(later.length > 50 && exact, 'sequence: every beat\'s lights sent together in one volley, exactly the ones drawn (' + later.length + ' beats)');
            const gaps = later.slice(1).map(([t], i) => t - later[i][0]);
            ok(gaps.every((g) => g === p.beatMs), 'sequence: a beat every ' + p.beatMs + ' ms (' + Math.min.apply(null, gaps) + '-' + Math.max.apply(null, gaps) + ')');
            const lit = ORDER.reduce((a, n) => a.concat((car.lamps[n] || []).filter((iv) => iv.on > 2000).map((iv) => iv.off - iv.on)), []);
            ok(lit.length && Math.max.apply(null, lit) <= 150 + 30, 'sequence: each flash at most 150 ms past the lead (longest ' + Math.max.apply(null, lit) + ' ms)');
            ok(/Sequence done \(30 s/.test(s.note) && s.beat === null && !!s.resting(), 'sequence with the high beam: 30 s a press, then a rest (' + s.note + ')');
        }
        // Rear only: no headlight lights, so no time limit and no rest
        {
            const p = Presets.clean(null, D[3]);
            const { s, car, clock } = await make('busy', { allowed: () => null });
            let until = 0;
            s.allowed = () => (clock.now() > until ? 'test over' : null);
            await clock.run(s.find());
            until = clock.now() + 75000;
            await clock.run(s.play(p.beats, { beatMs: p.beatMs }), 300000);
            ok(/test over/.test(s.note) && clock.now() >= until && !s.resting() && car.lamps.reverse.length > 50,
                'sequence without headlight lights: ran 75 s until stopped, no rest (' + car.lamps.reverse.length + ' reverse flashes)');
        }
        // a light the car does not have: found, left out, and the sequence carries on
        {
            const p = Presets.clean(null, D[2]);                       // Pulse: high, fog, brake / parking lights
            const { s, car, clock } = await make('parallel', { untilMs: 8000, refuse: [F.fog] });
            await clock.run(s.find());
            let said = null;
            s.on('change', () => { if (/not on this car/.test(s.note || '')) said = said || s.note; });
            await clock.run(s.play(p.beats, { beatMs: p.beatMs }), 60000);
            ok(s.unsupported.fog && /Front fog not on this car/.test(said || '') && car.lamps.brake.some((iv) => iv.on > 4000) && /test over/.test(s.note),
                'sequence: a refused front fog found and left out, the rest plays on (' + said + ')');
        }
        // the turn signals: each side at its pace; "None" plays them as drawn
        for (const every of [undefined, 0]) {
            const p = Presets.clean(null, D[1]);                       // Left right: 300 ms beats, a side every 600 ms
            const { s, car, clock } = await make('parallel', { untilMs: 10000 });
            await clock.run(s.find());
            await clock.run(s.play(p.beats, { beatMs: p.beatMs, indEveryMs: every }), 60000);
            const L = car.sent.filter((r) => r.sid === 0x2E && r.data[3] === F.indL && r.data[4] * 256 + r.data[5] > 0).map((r) => r.t);
            const gaps = L.slice(1).map((t, i) => t - L[i]);
            const ticks = car.sent.filter((r) => r.sid === 0x2E && (r.data[3] === F.indL || r.data[3] === F.indR)).map((r) => r.data[4] * 256 + r.data[5]);
            if (every === 0) ok(gaps.length > 5 && gaps.every((g) => g === 600), 'sequence, turn signals "None": as drawn, a side every 600 ms (' + Math.min.apply(null, gaps) + '-' + Math.max.apply(null, gaps) + ')');
            else ok(gaps.length > 5 && Math.min.apply(null, gaps) >= 700, 'sequence, turn signals at 0.7 s: a side never closer than that (closest ' + Math.min.apply(null, gaps) + ' ms)');
            ok(ticks.every((x) => x <= 15), 'sequence: every turn-signal command a pulse of at most 150 ms');
        }
        // nothing drawn: not started
        {
            const { s, car, clock } = await make('parallel', { allowed: () => null });
            await clock.run(s.find());
            car.sent.length = 0;
            await clock.run(s.play(Array.from({ length: 16 }, () => []), { beatMs: 250 }));
            ok(!car.sent.length && /no lights in it/.test(s.note), 'sequence with nothing drawn: not started, nothing sent');
        }
    }

    // ---- the beats never wait for the body controller's replies (0.6.0) ----
    {
        // replies 300-550 ms after the lamp is lit, by turns (the body controller or the gateway slow), the same for
        // every request of a moment: longer than a beat. Until 0.5.0 each beat waited for them and stretched to them
        const slow = (t) => 300 + 250 * (Math.floor(t / 1000) % 2);
        const gapsOf = (ts) => ts.slice(1).map((t, i) => t - ts[i]);
        const range = (xs) => Math.min.apply(null, xs) + '-' + Math.max.apply(null, xs);
        // the Sequencer: a beat every beatMs, exactly
        {
            const p = Presets.clean(null, Presets.DEFAULTS[0]);                // Welcome: 250 ms beats
            const { s, car, clock } = await make('parallel', { untilMs: 10000, replyMs: slow });
            await clock.run(s.find());
            const seen = [];
            let behindMost = 0;
            s.on('beat', (b) => { if (b !== null) { seen.push(clock.now()); behindMost = Math.max(behindMost, s._flight.length); } });
            await clock.run(s.play(p.beats, { beatMs: p.beatMs }), 60000);
            const later = seen.filter((t) => t > 1500), gaps = gapsOf(later);   // after the first beat of several, which learns
            ok(gaps.length > 30 && gaps.every((g) => g === p.beatMs), 'replies 300-550 ms late, sequence: a beat every ' + p.beatMs + ' ms all the same (' + range(gaps) + ', ' + later.length + ' beats)');
            ok(behindMost >= 1, 'replies 300-550 ms late, sequence: beats went out with earlier replies still to come (' + behindMost + ' volleys)');
            const lit = ORDER.reduce((a, n) => a.concat((car.lamps[n] || []).filter((iv) => iv.on > 1500).map((iv) => iv.off - iv.on)), []);
            ok(lit.length > 30 && Math.max.apply(null, lit) <= 150 + 30, 'replies 300-550 ms late, sequence: still a flash of at most 150 ms past the lead (longest ' + Math.max.apply(null, lit) + ' ms)');
            ok(/test over/.test(s.note), 'replies 300-550 ms late, sequence: played on until the checks stopped it (' + s.note + ')');
        }
        // All together, with the turn signals at their pace (volleys of 4 and of 2 lights)
        {
            const names = ['brake', 'reverse', 'indL', 'indR'];
            const { s, car, clock } = await make('parallel', { untilMs: 10000, replyMs: slow });
            await clock.run(s.find());
            await clock.run(s.start({ lights: names, pattern: 'together', rate: 'fast', flashMs: 100 }), 60000);
            const gaps = gapsOf(car.lamps.brake.slice(1).map((iv) => iv.on));      // after the first beat, which learns
            ok(gaps.length > 30 && gaps.every((g) => g === gaps[0]), 'replies 300-550 ms late, all together: every beat the same length (' + range(gaps) + ' ms, ' + (gaps.length + 1) + ' beats)');
            ok(car.lamps.brake.slice(1).every((iv) => iv.off - iv.on <= 100 + 30), 'replies 300-550 ms late, all together: each flash its length past the lead');
            const L = car.lamps.indL, R = car.lamps.indR;
            ok(L.length > 5 && L.every((iv, i) => R[i] && iv.on === R[i].on && iv.off - iv.on <= IND_PULSE_MS), 'replies 300-550 ms late, all together: the turn signals pulse together');
        }
        // a reply lost now and then: the beats carry on, as even as before
        {
            let n = 0;
            const names = ['brake', 'reverse', 'parkL', 'parkR'];
            const { s, car, clock } = await make('parallel', { untilMs: 12000, drop: () => ++n % 23 === 0 });
            await clock.run(s.find());
            await clock.run(s.start({ lights: names, pattern: 'together' }), 60000);
            const gaps = gapsOf(car.lamps.brake.slice(1).map((iv) => iv.on));
            ok(n > 60 && /test over/.test(s.note) && gaps.every((g) => g === gaps[0]),
                'a reply in 23 lost: no stop, every beat the same length (' + range(gaps) + ' ms, ' + Math.floor(n / 23) + ' lost, "' + s.note + '")');
            ok(s.lead(names.length) < 60, 'a reply in 23 lost: what was learned stays sane (lead ' + Math.round(s.lead(names.length)) + ' ms)');
        }
        // the body controller gone quiet: stopped, at most REPLY_MS and a few beats later
        {
            const { s, car, clock } = await make('parallel', { allowed: () => null, mute: (t) => t > 3000 });
            await clock.run(s.find());
            await clock.run(s.start({ lights: ['brake', 'reverse'], pattern: 'together' }), 60000);
            const dark = car.lamps.brake[car.lamps.brake.length - 1].off;
            ok(/did not answer/.test(s.note) && !s.running && clock.now() < 3000 + 1500 + 2500 && dark <= 3500,
                'body controller quiet: stopped "' + s.note + '" at ' + clock.now() + ' ms, last lit until ' + dark + ' ms');
        }
        // a light the car does not have, its refusal 400 ms late: still found and left out, the rest plays on
        {
            const p = Presets.clean(null, Presets.DEFAULTS[2]);                // Pulse: high, fog, brake / parking lights
            const { s, car, clock } = await make('parallel', { untilMs: 12000, refuse: [F.fog], replyMs: () => 400 });
            await clock.run(s.find());
            await clock.run(s.play(p.beats, { beatMs: p.beatMs }), 60000);
            ok(s.unsupported.fog && !s.unsupported.high && !s.unsupported.brake && car.lamps.brake.some((iv) => iv.on > 8000) && /test over/.test(s.note),
                'refusal 400 ms late, sequence: only the front fog left out, the rest plays on (' + s.note + ')');
        }
        // the body controller busy (NRC 21) to a hold's refresh, replies 300 ms late: sent again, no gap in the light
        {
            let once = true;
            const bdcBusy = (name, t) => (name === 'reverse' && t > 2000 && once ? !(once = false) : false);
            const { s, car, clock } = await make('parallel', { untilMs: 9000, replyMs: () => 300, bdcBusy });
            await clock.run(s.find());
            await clock.run(s.start({ lights: ['brake', 'reverse'], pattern: 'hold' }), 60000);
            ok(!once && car.lamps.reverse.length === 1 && car.lamps.brake.length === 1 && /test over/.test(s.note),
                'body controller busy to a refresh: sent again with the time left, reverse lit without a gap (' + car.lamps.reverse.length + ' interval)');
        }
        // a transport that cannot keep up (one request at a time, 200 ms each): beats held back, never piling up
        {
            const p = Presets.clean(null, Presets.DEFAULTS[0]);
            const { s, car, clock } = await make('queue', { untilMs: 15000 });
            await clock.run(s.find());
            const seen = [];
            let behindMost = 0;
            s.on('beat', (b) => { if (b !== null) { seen.push(clock.now()); behindMost = Math.max(behindMost, s._flight.length); } });
            await clock.run(s.play(p.beats, { beatMs: p.beatMs }), 60000);
            ok(behindMost <= 2 && seen.length > 10 && Math.min.apply(null, gapsOf(seen)) >= p.beatMs && /test over/.test(s.note),
                'queued transport, sequence: a beat waits while more than 2 volleys are unanswered (at most ' + behindMost + ', ' + seen.length + ' beats)');
        }
    }

    // ---- the gate ----
    {
        const base = { offroad: true, away: false, moving: false, speedKmh: 0, whileDriving: false, maxKmh: 48 };
        const g = (o) => Gate.why(Gate.checks(Object.assign({}, base, o)));
        ok(g({}) === null, 'gate: parked, offroad on: may run');
        ok(/offroad/.test(g({ offroad: false })), 'gate: offroad mode off: no');
        ok(/someone/.test(g({ away: true })), 'gate: nobody in the car: no');
        ok(/standing still/.test(g({ moving: true, speedKmh: 20 })), 'gate: driving without "allow while driving": no');
        ok(g({ moving: true, speedKmh: 40, whileDriving: true }) === null, 'gate: driving 40 km/h, allowed, limit 30 mph: may run');
        ok(/speed limit \(30 mph\)/.test(g({ moving: true, speedKmh: 60, whileDriving: true })), 'gate: 60 km/h over the 30 mph limit: no');
        ok(g({ moving: true, speedKmh: 150, whileDriving: true, maxKmh: 0 }) === null, 'gate: "No limit": may run at any speed');
        ok(/speed limit/.test(g({ moving: true, speedKmh: null, whileDriving: true })), 'gate: moving with no speed read and a limit set: no');
    }

    console.log((fails ? 'FAILED ' + fails + ' of ' : 'all ') + checks + ' checks' + (fails ? '' : ' passed'));
    process.exit(fails ? 1 : 0);
})().catch((e) => { console.log('ERROR ' + (e && e.stack || e)); process.exit(2); });
