'use strict';
/**
 * sequencer.js - the car's outside lights flashed all together, held on together, or in turn.
 * For offroad and private-property use only.
 *
 * Derived from ambient_config's strobe.js (MGU App Kit, MIT, (c) 2026 cauliflowermossgrape). Only the path that
 * reaches every outside light is kept: the body controller's light functions.
 *
 * The lamps
 * ---------
 * LEUCHTEN_FUNKTION on the body controller (BDC, 0x40):
 *     2E D542 00 <function> <time hi> <time lo>
 * switches one of the car's own light functions on for <time> x 10 ms. The body controller then switches it off by
 * itself, so a lamp can never stay on longer than the time it was given, even if this app dies. The car keeps each
 * function's timer on its own, so many functions can be lit at the same time. A function asked for again while it
 * is lit takes the new time. Found with a read, 22 D542 (find() only reads).
 *
 * All together: volleys, not a queue
 * ----------------------------------
 * ambient_config's light show awaited each lamp's reply (and then a gap) before it asked for the next one. So two
 * lamps were never asked for at the same moment, and both indicators flashed one after the other.
 *
 * Here a beat is a *volley*. Every selected function's request is sent at once, without one waiting for another.
 * Each request carries its own on-time, measured to one shared end time:
 *
 *     ticks_k = ceil((endAt - sentAt_k - rel_k) / 10)
 *
 * so every lamp in the volley goes dark on the same tick. How they light depends on the head unit's transport,
 * and the volley handles each case:
 *
 *   parallel   the transport passes them all at once: they light together and go dark together.
 *   busy       the transport turns a request away while an earlier one is in flight
 *              (APP_REQUEST_TEMPORARILY_NOT_ACCEPTED). Those requests go to one retry worker, which sends them as
 *              soon as the transport takes them, each with the on-time left until endAt. They light as fast as the
 *              transport allows and still go dark together.
 *   queued     the transport takes them all at once but hands them to the body controller one by one. rel_k, the
 *              learned lag of the k-th request (replies arrive in order), shortens the later lamps' on-time, so they
 *              still go dark together from the second beat on.
 *
 * endAt is set far enough ahead that the last lamp to light is still lit for the flash length. That lead is the
 * learned spread, from the first send to the last lamp lit.
 *
 * Every volley is measured (sent, answered, spread, transport busy or not), and lastVolley shows it on screen. The
 * first run on the car shows which of the three cases this car is.
 *
 * The beats never wait for the body controller's replies
 * -------------------------------------------------------
 * A volley returns once the head unit's transport has taken its requests. It does not wait for the body controller's
 * replies (6E D5 42, or a refusal). The next beat is timed from this one: its end time plus the dark gap, or the
 * drawn beat length. So it goes out on time however late the replies come, and a slow or uneven reply no longer
 * stretches a beat (until 0.5.0 every beat waited for all of them, so the flashing was only as even as they were).
 *
 * The replies still come in, to one listener for the Sequencer's whole life (_onReply). They come back in the order
 * the requests went out, so each goes to the oldest volley still owed one. A volley is settled once all of its
 * replies are in, or REPLY_MS after anything last came for it. Only then:
 *   - it is measured (lastVolley). It is learned from only if no other volley was in flight from its first request
 *     to its last reply, so the replies it counted can only be its own;
 *   - a refusal, or no answer at all, becomes the run's fault (_fault). The wait between beats ends at once and the
 *     run stops. In turn and the Sequencer instead ask each light it could be alone, and leave out the one the car
 *     does not have (NRC 12 / 31), then carry on (_carryOn);
 *   - a volley the body controller said busy to (NRC 21) is sent again at once, with the time it has left.
 * Two things still wait. While nothing has been learned yet, a volley of several lamps waits for its replies (the
 * first beat after the app starts), so later beats know the transport. And a beat waits while more than BEHIND
 * earlier volleys are still to be answered: the transport isn't keeping up, and more requests would only queue
 * behind the others.
 *
 * Replies cannot be matched to requests: every positive reply is the same 6E D5 42. So a volley counts them. A
 * refusal (7F 2E xx) cannot be pinned on one light either: it is put down to every light still owed a reply when it
 * came. "In turn" sends one light at a time, so a refusal there names the light, and that light is left out from
 * then on (unsupported).
 *
 * Safety (kept from strobe.js, plus the volley's own):
 *   - every lamp's time is at most MAX_ON_TICKS (4 s): the body controller ends it by itself. This is not a time
 *     limit on a run (Hold re-sends it). It is what turns every lamp off if the app dies;
 *   - only for the lights in the headlight units (HEADLIGHT: high beam, cornering L / R; thermal and mechanical
 *     stress, the reason strobe.js has limits at all): at most MAX_MS a press, then a rest at least as long
 *     (REST_MS at the least), and at most BUDGET_MS of such running in any BUDGET_WINDOW_MS. A run without any
 *     of them (reverse, brake, indicators, ...) has no time limit and no rest, and does not count toward either;
 *   - allowed(what) is asked before every beat (offroad setting, someone in the car, parked or "while driving"
 *     allowed, the speed limit). Any "no" stops it;
 *   - however it ends, every function used is switched off (time 0) and the session goes back to default (10 01).
 *
 *   const s = new Sequencer({ diag, log, allowed, now, sleep });   await s.find();   s.kind -> 'fn' | null
 * The turn signals have a pace of their own: they are never commanded more often than once every indEveryMs (500,
 * 700 or 1000 ms), in any pattern, so they blink like turn signals rather than strobe. A beat they are not due for
 * goes without them.
 *
 *   s.start({ lights: ['high', 'brake', ...], pattern: 'together' | 'hold' | 'turn', flashMs, rate, indEveryMs })   s.stop()
 *   s.play(beats, { beatMs, indEveryMs })   a drawn sequence (the Sequencer tab): each beat's lights in one volley
 *   s.running -> 'together' | 'hold' | 'turn' | 'sequence' | null    s.beat    s.note / s.noteType    s.lastVolley
 *   s.on('change', fn)   s.on('beat', fn(i | null))
 */
const EventEmitter = require('events');

const BDC = 0x40;
const FN = [0xD5, 0x42];
// the body controller's light functions (TAB_LAMPEN_FUNKTION, the same numbers in BDC, BDC_G11 and BDC_G05)
const F = { high: 0x05, indL: 0x06, indR: 0x07, fog: 0x08, cornL: 0x09, cornR: 0x0A, brake: 0x0C, ess: 0x0D,
    rearFog: 0x0E, reverse: 0x0F, parkL: 0x10, parkR: 0x11 };
// the original light show's order, used by "In turn" and as the order of the buttons
const ORDER = ['high', 'cornL', 'cornR', 'fog', 'indL', 'indR', 'parkL', 'parkR', 'brake', 'reverse', 'rearFog', 'ess'];
const NAMES = { high: 'High beam', cornL: 'Cornering L', cornR: 'Cornering R', fog: 'Front fog', indL: 'Indicator L',
    indR: 'Indicator R', parkL: 'Parking L', parkR: 'Parking R', brake: 'Brake', reverse: 'Reverse', rearFog: 'Rear fog',
    ess: 'Brake flash' };
// the lights in the headlight units: the only ones held to a time limit, a rest and a budget (their LED modules'
// heat and the assembly's moving parts). Every other light runs for as long as it is asked to
const HEADLIGHT = ['high', 'cornL', 'cornR'];
// the turn signals: each side never commanded more often than once every IND_EVERY_MS (a choice in the settings;
// 0: no minimum, as drawn), whatever the pattern and speed, so they blink at a turn signal's pace instead of
// strobing. The other lights keep theirs. Each side has its own pace, so a drawn left-right sequence keeps its
// shape; in the Lights page's patterns both sides go in the same volley and stay in step.
const IND = ['indL', 'indR'];
const IND_EVERY_MS = [0, 500, 700, 1000];
const IND_EVERY_DEFAULT = 700;   // about the car's own turn-signal pace (~85 a minute)
// ...and each command is one short pulse. Switched on for longer, the body controller blinks the turn signal by
// itself at a fast rate for as long as it is on (seen on the owner's G20 with 0.3.0: a rapid-fire turn signal
// though commands were 0.7 s apart). ambient_config's light show only ever gave them 100-150 ms, which is one
// blink. So a turn signal is never on longer than this per command: never held (Hold pulses them at their pace),
// and sent last in a volley, so on a transport that passes one request at a time its pulse still ends with the beat.
const IND_PULSE_MS = 150;
const IND_PULSE_TICKS = IND_PULSE_MS / 10;
// a drawn sequence's beat: its lights lit together for this long at most (ambient_config's Sequencer: min(150, beat))
const PLAY_FLASH_MS = 150;

const MAX_ON_TICKS = 400;        // 4 s: the most any one request lights a lamp
const MIN_TICKS = 3;             // 30 ms
const FLASH_MS = [100, 150, 250, 400];
// dark between beats (together), or between lamps (in turn), by rate
const DARK_MS = { fast: 80, normal: 250, slow: 600 };
const HOLD_MS = 3000;            // hold: each refresh lights the lamps this long past the spread (fewer refreshes: room
                                 // on the transport for the turn signals' pulses in between; MAX_ON_TICKS still caps it)...
const HOLD_OVERLAP_MS = 700;     // ...and the next refresh lands this long before they would go dark
const REPLY_MS = 1500;           // a volley's replies: given up after this long with nothing new for it
// a beat goes out while at most this many earlier volleys are still to be answered: replies up to two beats late
// cost nothing, a transport that falls further behind holds the beats back instead of piling requests up
const BEHIND = 2;
const LEAVE_OUT = /NRC (12|31)/; // refusals that mean "this car has no such light": In turn and the Sequencer leave it out
const RETRY_MS = 20;             // the retry worker's pause after a busy verdict
const MAX_TRIES = 200;           // per request: 200 x 20 ms = 4 s of the transport refusing, then give up
// with a HEADLIGHT light in the run only:
const MAX_MS = 30000;            // one press: at most this long
const REST_MS = 10000;           // then a rest at least as long as it ran, this long at the least
const BUDGET_MS = 120000;        // at most 2 min of such running...
const BUDGET_WINDOW_MS = 600000; // ...in any 10
const LEARN = 0.5;               // weight of the newest volley when the spread shrinks (it grows at once)
// before anything is learned for a number of lamps: assume one request per ~200 ms (what ambient_config measured on
// cars), so the first beat already goes dark together even on a transport that passes one request at a time
const FIRST_GUESS_MS = 200;
const LEAD_MARGIN_MS = 30;       // on top of the learned spread (and 10 % of it): the transport's jitter

const BUSY = /TEMPORARILY_NOT_ACCEPTED|BUSY/i;
const ACCEPTED = (v) => v === 'NO_ERROR' || v === 'REQUEST_PENDING' || v === '0' || v === '1';
const hex = (b) => (b || []).map((x) => (x < 16 ? '0' : '') + x.toString(16).toUpperCase()).join(' ');
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

class Sequencer extends EventEmitter {
    constructor(o) {
        super();
        this.diag = o.diag; this.log = o.log;
        this.allowed = o.allowed || (() => 'not set up');     // allowed(pattern): null = may run, else why not
        this.now = o.now || Date.now;
        this.sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
        this.kind = null;
        this.running = null; this.note = null; this.noteType = 'dim'; this._stop = false;
        this.beat = null;            // a drawn sequence: the beat playing
        this.unsupported = {};       // function name -> NRC, found by "In turn"
        // learned per number of lamps in a volley: { spread: first send to the last lamp lit (ms), rel: the k-th
        // request's lag behind the quickest (a queued transport) }
        this.learned = {};
        this.busyTransport = null;   // learned: the transport turned parallel requests away (true) or not (false)
        this.lastVolley = null;      // { n, answered, spreadMs, busy, tries, ms }
        this.runs = []; this.restUntil = 0;
        this._indAt = {};            // per side: when that turn signal was last commanded (kept across runs)
        this.onSend = o.onSend || null;   // onSend(name, ticks, at, verdict): every request sent, for a trace
        this._flight = [];           // volleys whose replies are still to come, oldest first
        this._fault = null;          // what the replies said that the run must act on: { why, silent, lamps, stuck }
        this._redo = [];             // volleys the body controller said busy to: sent again with the time they have left
        this._run = 0;               // which run a volley belongs to: a late reply never reaches the next run
        this._carry = false;         // the run carries on past a light the car does not have (In turn, the Sequencer)
        this._woken = new Promise(() => {});
        this._nudge();
        // the body controller's replies, for the Sequencer's whole life: no beat waits for them
        if (this.diag && typeof this.diag.on === 'function') this.diag.on('frame', (f) => this._onReply(f));
    }

    /**
     * A reply of the body controller to a light request. Replies come back in the order the requests went out, so
     * it is the oldest volley's still owed one.
     */
    _onReply(f) {
        if (f.ecu !== BDC) return;
        const u = f.uds || [];
        const ok = u[0] === 0x6E && u[1] === FN[0] && u[2] === FN[1];
        if (!ok && !(u[0] === 0x7F && u[1] === 0x2E)) return;
        const owed = this._flight.filter((x) => x.got < x.expect), v = owed[0];
        if (!v) return;                                  // its volley was given up on
        v.last = this.now();
        if (!ok && u[2] === 0x78) return;                // response pending: the answer is still to come
        v.got++;
        if (ok) v.replies.push(v.last);
        else if (u[2] === 0x21) v.busyNrc++;
        else {
            v.refused = v.refused || 'NRC ' + hex([u[2]]);
            // which light it was cannot be told: any light still owed a reply
            owed.forEach((x) => x.names.forEach((n) => { if (v.suspects.indexOf(n) < 0) v.suspects.push(n); }));
        }
        if (!v.sending && v.got >= v.expect) this._settle(v);
    }

    /** Wakes every wait (_until, _room) to look again: a volley settled. */
    _nudge() { const r = this._nudgeR; this._nudged = new Promise((x) => { this._nudgeR = x; }); if (r) r(); }

    /** How long until the turn signals may be commanded again (0: now). */
    _indWait(every, names) {
        return (names || IND).reduce((w, n) => (this._indAt[n] === undefined ? w : Math.max(w, this._indAt[n] + (every || 0) - this.now())), 0);
    }

    /** The turn signals in names commanded now (their pace counts from here until they are really sent). */
    _indMark(names, t) { (names || IND).forEach((n) => { if (IND.indexOf(n) >= 0) this._indAt[n] = t === undefined ? this.now() : t; }); }

    _say(note, type) { this.note = note; this.noteType = type || 'dim'; this.emit('change'); }

    async _ask(sid, data, timeoutMs) {
        try {
            const did = sid === 0x10 || sid === 0x3E ? null : data.slice(0, 2);
            const ok = (u) => (u[0] === sid + 0x40 && (!did || did.every((b, i) => u[i + 1] === b))) || (u[0] === 0x7F && u[1] === sid);
            return await this.diag.physical(BDC, sid, data, timeoutMs || 1500, ok, { retryBaseMs: 20, maxRetries: 6 });
        } catch (e) { this.failed = String(e && e.message || e); return null; }
    }

    /** Whether the body controller has its light functions (a read only). */
    async find() {
        if (this.diag.available === false && typeof this.diag.on === 'function') {
            await new Promise((resolve) => {
                const done = () => { clearTimeout(tm); this.diag.removeListener('available', onA); resolve(); };
                const onA = (a) => { if (a) done(); };
                const tm = setTimeout(done, 20000);
                this.diag.on('available', onA);
            });
        }
        for (let i = 0; i < 12; i++) {
            this.failed = null;
            const r = await this._ask(0x22, FN, 4000);
            if (r && r[0] === 0x62) {
                this.kind = 'fn';
                this.log.info('sequencer: body controller light functions (22 D542 ' + hex(r.slice(3, 9)) + ')');
                this.emit('change');
                return 'fn';
            }
            if (r || !this.failed) break;           // an answer that is a refusal, or none at all: not this car
            await this.sleep(500);                  // the transport not up yet (busy at the head unit's start)
        }
        this.kind = null;
        this.log.info('sequencer: no light functions on the body controller');
        this.emit('change');
        return null;
    }

    /** A request for one function, sent once: the transport's verdict, and when it was sent. */
    async _send(name, ticks) {
        const at = this.now();
        let verdict;
        try {
            verdict = await this.diag.send(BDC, 0x2E, FN.concat([0x00, F[name], (ticks >> 8) & 0xFF, ticks & 0xFF]), { maxRetries: 0, callTimeoutMs: 3000 });
        } catch (e) { verdict = 'ERROR ' + (e && e.message || e); }
        // the turn signals' pace counts from when they were really sent: on a transport that passes one request at a
        // time they go last in a volley, up to the whole volley after it started
        if (ticks > 0 && IND.indexOf(name) >= 0 && ACCEPTED(String(verdict))) this._indAt[name] = Math.max(this._indAt[name] || 0, at);
        // what was asked of the lamps, for a trace (main.js keeps the turn signals' beside the car's own reports)
        if (this.onSend) { try { this.onSend(name, ticks, at, String(verdict)); } catch (e) { /* a trace never stops a run */ } }
        return { at, verdict: String(verdict) };
    }

    /**
     * One volley: every name's request at once, each lit until endAt (null: off, time 0). Busy verdicts go to one
     * retry worker, which recomputes the on-time left at each try. Resolves with the volley as soon as the transport
     * has taken every request: the body controller's replies are not waited for. v.done resolves once they are all
     * in (or REPLY_MS after anything last came for it) with { ok, refused, answered, busy, busyNrc, endAt }, and
     * _settle() acts on them.
     *   o.probe: one light asked alone, to see whether the car has it (_unsupportedOf): its refusal is no fault
     */
    async _volley(names, endAt, minTicks, o) {
        const t0 = this.now(), n = names.length;
        // our own high beam: the flasher lever's signal may show it, and it must not count as a pull (ownHigh)
        if (endAt !== null && names.indexOf('high') >= 0) this.highWindow = [t0 - 50, endAt + 400];
        // in flight with others, its replies cannot be told from theirs: none of them is learned from
        this._flight.forEach((x) => { x.alone = false; });
        const v = { names: names.slice(), n, t0, endAt, sends: new Array(n), expect: 0, got: 0, replies: [], busyNrc: 0,
            refused: null, suspects: [], last: t0, sending: true, alone: !this._flight.length, probe: !!(o && o.probe),
            run: this._run };
        v.done = new Promise((r) => { v.resolve = r; });
        this._flight.push(v);
        const known = this._known(n), rel = (known && known.rel) || [];
        const ticksFor = (k, at) => {
            if (endAt === null) return 0;
            const lag = this.busyTransport ? 0 : (rel[k] || 0);
            const ticks = clamp(Math.ceil((endAt - at - lag) / 10), minTicks, MAX_ON_TICKS);
            // a turn signal: one short pulse, never longer (IND_PULSE_MS)
            return IND.indexOf(names[k]) >= 0 ? Math.min(ticks, IND_PULSE_TICKS) : ticks;
        };
        // a request is owed a reply from the moment it goes out (the reply may beat the transport's verdict back), and
        // is let off it if the transport did not take it
        const send = async (k) => {
            v.expect++;
            const r = await this._send(names[k], ticksFor(k, this.now()));
            if (!ACCEPTED(r.verdict)) v.expect--;
            return r;
        };
        try {
            // all at once, in the selection's order (queued transports keep it, and rel_k follows it)
            const first = await Promise.all(names.map((name, k) => send(k)));
            const retry = [];
            first.forEach((r, k) => {
                if (ACCEPTED(r.verdict)) v.sends[k] = { at: r.at, tries: 1 };
                else if (BUSY.test(r.verdict)) retry.push(k);
                else v.refused = v.refused || 'transport: ' + r.verdict;
            });
            // the ones the transport turned away: one worker, each as soon as it is taken, with the time left
            for (const k of retry) {
                if (v.refused) break;
                for (let tries = 2; ; tries++) {
                    const r = await send(k);
                    if (ACCEPTED(r.verdict)) { v.sends[k] = { at: r.at, tries }; break; }
                    if (!BUSY.test(r.verdict)) { v.refused = v.refused || 'transport: ' + r.verdict; break; }
                    if (tries >= MAX_TRIES) { v.refused = v.refused || 'transport busy for ' + Math.round(MAX_TRIES * RETRY_MS / 1000) + ' s'; break; }
                    await this.sleep(RETRY_MS);
                }
            }
        } finally {
            v.sending = false;
            if (v.refused && !v.suspects.length) v.suspects = v.names.slice();
            v.last = Math.max(v.last, this.now());
            if (v.got >= v.expect) this._settle(v); else this._expire(v);
        }
        return v;
    }

    /** Gives a volley up REPLY_MS after anything last came for it (a reply that never comes). */
    _expire(v) {
        const check = () => {
            if (v.settled) return;
            const idle = this.now() - v.last;
            if (idle >= REPLY_MS) this._settle(v); else this.sleep(REPLY_MS - idle).then(check);
        };
        this.sleep(REPLY_MS).then(check);
    }

    /** A volley's replies all in, or given up on: measured, learned from, and anything the run must act on. */
    _settle(v) {
        if (v.settled) return;
        v.settled = true;
        this._flight.splice(this._flight.indexOf(v), 1);
        const accepted = v.sends.filter(Boolean), busy = accepted.some((s) => s.tries > 1);
        const r = { ok: !v.refused && v.replies.length === v.n, refused: v.refused, answered: v.replies.length, busy,
            busyNrc: v.busyNrc, endAt: v.endAt };
        // the switch-off volley and a light asked alone are not beats: the last beat's numbers stay on screen
        if (v.endAt !== null && !v.probe) {
            const lastLit = v.replies.length ? Math.max.apply(null, v.replies) - v.t0 : null;
            this.lastVolley = { n: v.n, answered: v.replies.length, busy, tries: accepted.reduce((a, s) => a + s.tries, 0),
                spreadMs: lastLit, ms: v.last - v.t0 };
            // only a clean volley of several lamps, alone in flight, says anything about lighting them together
            if (v.alone && v.n > 1 && !v.refused && v.replies.length === v.n && accepted.length === v.n) this._learn(v.t0, v.sends, v.replies, busy);
            if (this.running && v.run === this._run) {
                if (v.refused || !v.got) {
                    // a refusal or silence: the run's fault. Several are merged; a refusal of another kind than
                    // "no such light" is the one it is told by (it cannot be carried on from)
                    const f = this._fault || (this._fault = { why: null, silent: false, lamps: [] });
                    if (v.refused && (!f.why || !LEAVE_OUT.test(v.refused))) f.why = v.refused;
                    if (!v.got && !v.refused) f.silent = true;
                    v.suspects.forEach((k) => { if (f.lamps.indexOf(k) < 0) f.lamps.push(k); });
                } else if (v.busyNrc) this._redo.push({ names: v.names, endAt: v.endAt });
            }
        }
        v.resolve(r);
        this._nudge();
    }

    /** Every reply still to come: in, or given up on. */
    async _drain() { while (this._flight.length) await Promise.all(this._flight.map((v) => v.done)); }

    /** The volleys the body controller said busy to, sent again at once with the time they have left. */
    async _resend() {
        while (this._redo.length && !this._stop) {
            const r = this._redo.shift();
            if (r.endAt - this.now() > 30) await this._volley(r.names, r.endAt, MIN_TICKS);
        }
    }

    /**
     * A wait until time t (the next beat) that never waits on a reply. Stop ends it at once, and so does a fault the
     * run cannot carry on from. Meanwhile a light the car does not have is left out (_carryOn) and a busy volley is
     * sent again.
     */
    async _until(t) {
        for (;;) {
            await this._carryOn();
            await this._resend();
            const ms = t - this.now();
            if (this._stop || this._fault || ms <= 0) return;
            await Promise.race([this.sleep(ms), this._woken, this._nudged]);
        }
    }

    /** Before a beat: room on the transport (at most BEHIND earlier volleys still to be answered). */
    async _room() {
        for (;;) {
            await this._carryOn();
            await this._resend();
            if (this._stop || this._fault || this._flight.length <= BEHIND) return;
            await Promise.race([this._woken, this._nudged]);
        }
    }

    /**
     * A beat's volley. It waits for its replies only while nothing is learned about the transport yet (the first
     * beat of several lamps after the app starts), so the beats after it know how far ahead to aim.
     */
    async _beat(lamps, endAt, minTicks) {
        const learning = lamps.length > 1 && !this._known(lamps.length);
        const v = await this._volley(lamps, endAt, minTicks);
        if (learning) await Promise.race([v.done, this._woken]);
        return v;
    }

    /**
     * In turn and the Sequencer carry on past a light the car does not have (NRC 12 / 31). Once every other reply
     * is in, each light the refusal could be is asked alone (one light: it is that one), and the ones refused are
     * left out from then on. If none is refused alone, the fault stands and the run stops on it.
     */
    async _carryOn() {
        const f = this._fault;
        if (!this._carry || !f || f.stuck || f.silent || !f.why || !LEAVE_OUT.test(f.why)) return;
        await this._drain();
        if (f !== this._fault || f.silent || !LEAVE_OUT.test(f.why)) return;
        let out;
        if (f.lamps.length === 1) {
            out = f.lamps.slice();
            this.unsupported[out[0]] = f.why;
            this.log.info('sequencer: ' + NAMES[out[0]] + ' refused (' + f.why + '): left out');
        } else out = await this._unsupportedOf(f.lamps);
        if (!out.length) { f.stuck = true; return; }
        this._fault = null;
        this._say(out.map((k) => NAMES[k]).join(', ') + ' not on this car (' + f.why + '): left out', 'warn');
    }

    /** How the run ends on its fault: null if none (or one In turn / the Sequencer carries on from). */
    _faultEnd(prefix, hint) {
        const f = this._fault;
        if (!f) return null;
        const leaveOut = !!f.why && LEAVE_OUT.test(f.why);
        if (this._carry && leaveOut && !f.stuck && !f.silent) return null;
        if (f.silent && (!f.why || leaveOut)) return [prefix + 'the body controller did not answer', 'warn'];
        return [prefix + 'refused (' + f.why + ')' + (hint && f.lamps.length > 1 ? ' - run In turn once to find which light' : ''), 'warn'];
    }

    /** What a clean volley says about the transport: busy or not, the lag per position, the spread. */
    _learn(t0, sends, replies, busy) {
        const mix = (old, v) => (old === undefined || old === null ? v : old * (1 - LEARN) + v * LEARN);
        const n = sends.length, L = this.learned[n] || (this.learned[n] = { spread: null, rel: [] });
        this.busyTransport = busy;
        let spread;
        if (busy) {
            // each lamp lit when the transport took it: the last take is the spread
            spread = Math.max.apply(null, sends.map((s) => s.at)) - t0;
        } else {
            // all taken at once; replies come back in order: the k-th reply's lag behind the quickest is rel_k
            const back = replies.slice().sort((a, b) => a - b);
            const lat = back.map((r, k) => r - sends[k].at), quickest = Math.min.apply(null, lat);
            lat.forEach((l, k) => { L.rel[k] = mix(L.rel[k], l - quickest); });
            spread = Math.max.apply(null, sends.map((s, k) => s.at - t0 + L.rel[k]));
        }
        spread = Math.max(0, spread);
        // a longer spread is taken at once (too short a lead cuts the last lamps' flash and they go dark late); a
        // shorter one is eased into
        L.spread = L.spread === null || spread > L.spread ? spread : mix(L.spread, spread);
    }

    /** How far ahead of a volley its shared end goes: the spread learned for n lamps, or a first guess. */
    lead(n) {
        const L = this._known(n);
        if (!L) return n > 1 ? (n - 1) * FIRST_GUESS_MS + LEAD_MARGIN_MS : 0;
        return L.spread * 1.1 + LEAD_MARGIN_MS;
    }

    /**
     * What is known about a volley of n lamps: learned for n, else scaled from the nearest size learned (the
     * per-request step and the lags by position carry over), else null. The turn signals' pace makes volleys
     * alternate between two sizes, and a size seen for the first time still lines up this way.
     */
    _known(n) {
        const L = this.learned[n];
        if (L && L.spread !== null) return L;
        const m = Object.keys(this.learned).map(Number).filter((k) => k > 1 && this.learned[k].spread !== null)
            .sort((a, b) => Math.abs(a - n) - Math.abs(b - n))[0];
        if (!m) return null;
        const S = this.learned[m], step = S.spread / (m - 1), rel = [];
        for (let k = 0; k < n; k++) rel.push(k < S.rel.length ? S.rel[k] : k * step);
        return { spread: Math.max(0, n - 1) * step, rel };
    }

    _rest(t0) {
        const t1 = this.now();
        this.restUntil = t1 + Math.max(REST_MS, t1 - t0);
        this.runs = this.runs.filter((r) => r[1] > t1 - BUDGET_WINDOW_MS).concat([[t0, t1]]);
    }

    _ranLately() {
        const from = this.now() - BUDGET_WINDOW_MS;
        return this.runs.reduce((n, r) => n + Math.max(0, r[1] - Math.max(r[0], from)), 0);
    }

    /** Why the lamps must rest now, or null. */
    resting() {
        if (this.restUntil && this.now() < this.restUntil) return 'the lights rest ' + Math.ceil((this.restUntil - this.now()) / 1000) + ' s more';
        if (this._ranLately() >= BUDGET_MS) return 'the lights ran ' + BUDGET_MS / 60000 + ' min in the last ' + BUDGET_WINDOW_MS / 60000 + ' min; rest a few minutes';
        return null;
    }

    /** The lights that may be asked for: the selection, in the original order, without any found unsupported. */
    usable(lights) {
        return ORDER.filter((k) => (lights || []).indexOf(k) >= 0 && !this.unsupported[k]);
    }

    /** Whether a run of these lights has the time limit and the rest: only with a headlight-unit light in it. */
    limited(lights) {
        return this.usable(lights).some((k) => HEADLIGHT.indexOf(k) >= 0);
    }

    start(o) { return this._start(o || {}).catch((e) => { this.running = null; this._say('Stopped: ' + (e && e.message || e), 'warn'); }); }

    /** A run's start: a clean slate for its faults, retries and waits. */
    _begin(running, carry) {
        this.running = running; this._stop = false; this._carry = carry;
        this._run++; this._fault = null; this._redo = [];
        this._woken = new Promise((r) => { this._wake = r; });
    }

    /** A run's end: every function used switched off at once (time 0), every reply in, then the default session. */
    async _end(used) {
        this._redo = [];
        const names = Object.keys(used);
        if (names.length) await this._volley(names, null, 0).catch(() => null);
        await this._drain();
        await this._ask(0x10, [0x01]);
        this._fault = null; this._carry = false;
    }

    async _start(o) {
        if (this.running) return;
        const pattern = o.pattern === 'hold' || o.pattern === 'turn' ? o.pattern : 'together';
        const names = this.usable(o.lights);
        // the time limit, the rest and the budget only with a headlight-unit light in the run
        const limited = this.limited(o.lights);
        const why = !this.kind ? 'no light functions found on the body controller'
            : !names.length ? 'no lights selected' : (limited && this.resting()) || this.allowed(pattern);
        if (why) { this._say('Not started: ' + why, 'warn'); return; }
        const flashMs = FLASH_MS.indexOf(+o.flashMs) >= 0 ? +o.flashMs : 150;
        const dark = DARK_MS[o.rate] !== undefined ? DARK_MS[o.rate] : DARK_MS.normal;
        const indEvery = IND_EVERY_MS.indexOf(+o.indEveryMs) >= 0 ? +o.indEveryMs : IND_EVERY_DEFAULT;
        const isInd = (k) => IND.indexOf(k) >= 0;
        // In turn carries on past a light the car does not have; All together and Hold stop and say so
        this._begin(pattern, pattern === 'turn');
        this.runLimited = limited;
        this._say(pattern === 'hold' ? 'Holding on...' : 'Starting...');
        const t0 = this.now(), used = {};
        let beats = 0, end = null;
        try {
            const s = await this._ask(0x10, [0x03]);
            if (!s || s[0] !== 0x50) { end = ['The body controller refused the diagnostic session', 'warn']; return; }
            const stopWhy = () => {
                if (this._stop) return ['Stopped', 'dim'];
                const no = this.allowed(pattern);
                if (no) return ['Stopped: ' + no, 'warn'];
                if (limited && this.now() - t0 > MAX_MS) return ['Done (' + MAX_MS / 1000 + ' s a press with headlight lights)', 'dim'];
                // what the body controller answered to an earlier beat
                return this._faultEnd('Stopped: ', pattern !== 'turn');
            };
            const label = { together: 'All together', hold: 'All on', turn: 'In turn' }[pattern];
            while (!(end = stopWhy())) {
                if (pattern === 'turn') {
                    // the original sequencer: one light at a time (one-light volleys), so a refusal names the light
                    for (const name of names.filter((k) => !this.unsupported[k])) {
                        await this._carryOn();
                        if ((end = stopWhy())) break;
                        // a turn signal waits for its pace (the left and right ones are one after the other here)
                        const w = isInd(name) ? this._indWait(indEvery, [name]) : 0;
                        if (w > 0) { await this._until(this.now() + w); if ((end = stopWhy())) break; }
                        await this._room();
                        if ((end = stopWhy())) break;
                        if (this.unsupported[name]) continue;           // found out while waiting
                        if (isInd(name)) this._indMark([name]);
                        const v = await this._beat([name], this.now() + flashMs, Math.ceil(flashMs / 10));
                        used[name] = true;
                        if (++beats === 1) this._say(label + ' on');
                        // the next light once this one is dark, and the gap after it, whenever its reply comes
                        await this._until(v.endAt + dark);
                    }
                    if (!names.some((k) => !this.unsupported[k])) end = end || ['Stopped: none of the lights selected is on this car', 'warn'];
                    if (end) break;
                    continue;
                }
                const all = names.filter((k) => !this.unsupported[k]);
                if (!all.length) { end = ['Stopped: none of the lights selected is on this car', 'warn']; break; }
                // the turn signals apart from the rest: they are only ever pulsed (IND_PULSE_MS) at their own pace
                const steady = all.filter((k) => !isInd(k)), blink = all.filter(isInd);
                // one volley, lit together until endAt; what the body controller answers comes in during the waits
                const fire = async (lamps, endAt, minTicks) => {
                    await this._beat(lamps, endAt, minTicks);
                    lamps.forEach((k) => { used[k] = true; });
                    if (++beats === 1) this._say(label + ' on · ' + all.length + ' lights' + (limited ? '' : ' · no time limit'));
                };
                // a turn-signal pulse on its own, when its pace allows
                const pulse = async () => {
                    this._indMark(blink);
                    await fire(blink, this.now() + IND_PULSE_MS, IND_PULSE_TICKS);
                };
                if (pattern === 'hold') {
                    // every light but the turn signals held on (refreshed before they go dark); the turn signals
                    // blink in between at their pace, one pulse each time, never held
                    // a turn-signal pulse that is due rides in the refresh itself (last in it, still a pulse): on a
                    // transport that takes a refresh longer than the time to the next one, that is the only room
                    let refreshAt = Infinity;
                    await this._room();
                    if ((end = stopWhy())) break;
                    const due = blink.length > 0 && this._indWait(indEvery) === 0;
                    const lamps = due ? steady.concat(blink) : steady;
                    if (lamps.length) {
                        if (due) this._indMark(blink);
                        const lead = this.lead(lamps.length), endAt = this.now() + lead + HOLD_MS;
                        await fire(lamps, endAt, MIN_TICKS);
                        if (steady.length) refreshAt = endAt - lead - HOLD_OVERLAP_MS;
                    }
                    while (!(end = stopWhy()) && this.now() < refreshAt) {
                        if (blink.length && this._indWait(indEvery) === 0) {
                            await this._room();
                            if ((end = stopWhy())) break;
                            await pulse();
                        }
                        const wake = blink.length ? Math.min(refreshAt, this.now() + this._indWait(indEvery)) : refreshAt;
                        await this._until(wake);
                    }
                    if (end) break;
                    continue;
                }
                // together: the turn signals join a beat only when their pace allows, and go last in it (sent last,
                // so their short pulse needs the least on-time to end with the beat); the rest flash every beat
                await this._room();
                if ((end = stopWhy())) break;
                const live = this._indWait(indEvery) === 0 ? steady.concat(blink) : steady;
                if (!live.length) { await this._until(this.now() + this._indWait(indEvery)); continue; }   // only turn signals selected
                const at = this.now();
                if (live.some(isInd)) this._indMark(blink, at);
                const endAt = at + this.lead(live.length) + flashMs;
                await fire(live, endAt, Math.ceil(flashMs / 10));
                // dark together, then the next beat: timed from this beat, not from the body controller's replies
                await this._until(endAt + dark);
            }
        } finally {
            await this._end(used);
            this.running = null; this.runLimited = false;
            // a rest, and time counted toward the budget, only after a run with headlight-unit lights
            if (beats > 0 && limited) this._rest(t0);
            const msg = end || ['Stopped', 'dim'];
            this.log.info('sequencer: ' + msg[0] + ' after ' + beats + ' beats (' + pattern + ')');
            this._say(msg[0], msg[1]);
        }
    }

    /**
     * Play a drawn sequence (the Sequencer tab, presets.js): a beat every beatMs, each beat's lights in one volley,
     * lit together for a flash of at most PLAY_FLASH_MS (ambient_config's Sequencer: min(150 ms, the beat)) and dark
     * together. The beat after starts beatMs after this one, whenever the body controller answers. The turn signals
     * keep their pace, each side its own: a beat a side is not due for goes without it. Round and round until
     * stopped; with a headlight-unit light anywhere in it, at most MAX_MS a press and a rest, as every run. A light
     * the car refuses (NRC 12 / 31) is found by asking that beat's lights one at a time, then left out, and the
     * sequence carries on.
     *   play(beats, { beatMs, indEveryMs })   beats = [[fn, ...], ...]   s.beat: the beat playing, or null   'beat' event
     */
    play(beats, o) {
        return this._play(beats, o || {}).catch((e) => {
            this.running = null; this.beat = null;
            this._say('Sequence stopped: ' + (e && e.message || e), 'warn');
        });
    }

    async _play(beats, o) {
        if (this.running) return;
        const isInd = (k) => IND.indexOf(k) >= 0;
        const usable = (b) => ORDER.filter((k) => (b || []).indexOf(k) >= 0 && !this.unsupported[k]);
        const drawn = Array.isArray(beats) ? beats.map((b) => (Array.isArray(b) ? b : [])) : [];
        const every = [].concat.apply([], drawn);
        const limited = usable(every).some((k) => HEADLIGHT.indexOf(k) >= 0);
        const why = !this.kind ? 'no light functions found on the body controller'
            : !usable(every).length ? 'the sequence has no lights in it' : (limited && this.resting()) || this.allowed('sequence');
        if (why) { this._say('Sequence not started: ' + why, 'warn'); return; }
        const beatMs = clamp(+o.beatMs || 250, 150, 1000), litMs = Math.min(PLAY_FLASH_MS, beatMs);
        const indEvery = IND_EVERY_MS.indexOf(+o.indEveryMs) >= 0 ? +o.indEveryMs : IND_EVERY_DEFAULT;
        this._begin('sequence', true);
        this.runLimited = limited; this.beat = null;
        this._say('Sequence starting...');
        const t0 = this.now(), used = {};
        let k = 0, beatsLit = 0, end = null;
        try {
            const s = await this._ask(0x10, [0x03]);
            if (!s || s[0] !== 0x50) { end = ['Sequence: the body controller refused the diagnostic session', 'warn']; return; }
            const stopWhy = () => {
                if (this._stop) return ['Sequence stopped', 'dim'];
                const no = this.allowed('sequence');
                if (no) return ['Sequence stopped: ' + no, 'warn'];
                if (limited && this.now() - t0 > MAX_MS) return ['Sequence done (' + MAX_MS / 1000 + ' s a press with headlight lights)', 'dim'];
                if (!usable(every).length) return ['Sequence stopped: none of its lights is on this car', 'warn'];
                return this._faultEnd('Sequence stopped: ', false);
            };
            for (;;) {
                await this._carryOn();
                if ((end = stopWhy())) break;
                await this._room();
                if ((end = stopWhy())) break;
                const i = k % drawn.length, at = this.now();
                this.beat = i; this.emit('beat', i);
                const want = usable(drawn[i]);
                // the steady lights first, the turn signals last (their short pulse ends with the beat) when due
                const lamps = want.filter((n) => !isInd(n)).concat(want.filter((n) => isInd(n) && this._indWait(indEvery, [n]) === 0));
                if (lamps.length) {
                    this._indMark(lamps.filter(isInd), at);
                    await this._beat(lamps, at + this.lead(lamps.length) + litMs, Math.ceil(litMs / 10));
                    lamps.forEach((n) => { used[n] = true; });
                    if (++beatsLit === 1) this._say('Sequence on' + (limited ? '' : ' · no time limit'));
                }
                k++;
                // the next beat a beat after this one began, however late the body controller answers this one
                await this._until(at + beatMs);
            }
        } finally {
            await this._end(used);
            this.running = null; this.runLimited = false; this.beat = null;
            this.emit('beat', null);
            if (beatsLit > 0 && limited) this._rest(t0);
            const msg = end || ['Sequence stopped', 'dim'];
            this.log.info('sequencer: ' + msg[0] + ' after ' + beatsLit + ' beats (sequence)');
            this._say(msg[0], msg[1]);
        }
    }

    /**
     * Which of lamps the body controller refuses (NRC 12 / 31): each asked alone for 30 ms, its reply waited for, and
     * marked unsupported. Only with nothing else in flight (_carryOn drains first), so each reply is that light's.
     */
    async _unsupportedOf(lamps) {
        const out = [];
        for (const name of lamps) {
            if (this.unsupported[name]) continue;
            const r = await (await this._volley([name], this.now() + 30, MIN_TICKS, { probe: true })).done;
            if (r.refused && LEAVE_OUT.test(r.refused)) {
                this.unsupported[name] = r.refused; out.push(name);
                this.log.info('sequencer: ' + NAMES[name] + ' refused (' + r.refused + '): left out');
            }
        }
        return out;
    }

    /** Whether the high beam at time t may be this app's own flash, not the driver's lever. */
    ownHigh(t) { return !!(this.running && this.highWindow && t >= this.highWindow[0] && t <= this.highWindow[1]); }

    stop() { this._stop = true; if (this._wake) this._wake(); }
}

module.exports = { Sequencer, F, ORDER, NAMES, HEADLIGHT, IND, IND_EVERY_MS, IND_EVERY_DEFAULT, IND_PULSE_MS, PLAY_FLASH_MS,
    FLASH_MS, DARK_MS, MAX_ON_TICKS, MAX_MS, HOLD_MS, REST_MS };
