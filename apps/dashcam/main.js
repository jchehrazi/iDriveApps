'use strict';
/**
 * Dashcam - your own drive recorder, on the car's surround cameras (Parking Assistant Plus).
 *
 * It drives the same head-unit services as BMW's Drive Recorder (recorder.js, camlink.js), without that app's
 * limits: loop recording of the whole drive, or event clips with up to 2 min before and 10 min after; all eight
 * camera views; a longer buffer and a higher bitrate; a storage limit with oldest-first deletion and kept clips;
 * triggers from the camera button, the screen, a crash and a g-force; telemetry beside every clip (CSV, GPX,
 * subtitles: telemetry.js); export to a USB stick (usb.js).
 *
 * It runs from start-up (app.json autostart) without its screen: background() records, start() draws.
 *
 * Switch BMW's Drive Recorder off ("Allow recordings") before using this one: both use the one video buffer, and
 * BMW's sets it back to 20 s every time it starts. Clips are never saved in BMW's folders (storage.js).
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const Car = require('./kit/car');
const { Recorder, viewName } = require('./recorder');
const { Storage } = require('./storage');
const { Telemetry, csv, gpx, srt, GPS, steerDeg } = require('./telemetry');
const { CamLink } = require('./camlink');
const { Usb } = require('./usb');
const View = require('./view');

const W = 1600, H = 520;
const TABS = ['Recorder', 'Clips', 'Diagnostics'];
const GB = 1024 * 1024 * 1024;
const KEEP_FREE = 2 * GB;                  // never fill the disk past this
const G_DEBOUNCE_MS = 15000;
// where clips may go on the head unit's hard disk, in order: folders this app makes, never BMW's recorder folders
const HDD = ['/var/opt/hdshare/oap/hu/dashcam', '/var/opt/hdshare/oap/dashcam', '/var/opt/hdshare/dashcam', '/var/opt/hdshare/ent/dashcam'];
const CONDITIONS = { 1: 'parked (low battery)', 2: 'parked', 3: 'parked, nobody in', 5: 'residing', 7: 'ignition on', 8: 'starting', 10: 'driving', 12: 'ending the drive' };
const DEGRADED = [[1, 'front'], [2, 'right'], [4, 'rear'], [8, 'left']];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Free bytes on the disk holding p (BusyBox df), or null. */
function freeBytes(p) {
    return new Promise((res) => {
        if (!p || process.platform === 'win32') return res(null);
        execFile('df', ['-k', p], { timeout: 4000 }, (err, out) => {
            if (err) return res(null);
            const cols = String(out).trim().split('\n').slice(1).join(' ').trim().split(/\s+/);
            const avail = Number(cols[3]);
            res(isFinite(avail) ? avail * 1024 : null);
        });
    });
}

/* ---------------- recording: with or without the screen ---------------- */

async function background(bg) {
    const { settings, signals, log } = bg;
    const S = (k) => settings.get(k);
    const storage = new Storage({ log, dataDir: bg.dataDir });
    const tel = new Telemetry({ hz: 5, keepMs: 20 * 60 * 1000 });
    const link = await new CamLink(signals, log).init();
    const usb = new Usb(signals, log);
    usb.init();

    const opts = () => ({
        mode: S('mode') === 'event' ? 'event' : 'loop',
        pre: +S('pre') || 0, post: +S('post') || 0, segment: +S('segment') || 180,
        view: +S('view') || 7, bufferMs: (+S('buffer') || 30) * 1000, kbps: +S('bitrate') || 17500,
    });
    const recorder = new Recorder({ link, log, opts, newClip: (kind, wall) => storage.newClip(kind, wall) });

    /* the car: drive state, speed, rpm, gear, g, steering, GPS */
    const live = { steer: null, lat: null, lon: null, alt: null, heading: null, gpsAt: 0 };
    const car = new Car(bg, ['rpm', 'speed', 'accel', 'gear', 'condition'], {
        'de.bmw.infotainment.drivingexcitement.XView': { statusSteeringAngleDriver: (v) => { live.steer = steerDeg(v && v.actualValueSteeringAngleDriver); } },
        'de.bmw.infotainment.GPSData': {
            GPSPositionCAN: (v) => {
                const la = GPS.lat(v && v.statusGPSLatitudeCAN), lo = GPS.lon(v && v.statusGPSLongitudeCAN);
                if (la !== null && lo !== null) { live.lat = la; live.lon = lo; live.gpsAt = Date.now(); }
            },
            GPSPositionExtendedCAN: (v) => { live.alt = GPS.height(v && v.statusHeightGPSCAN); live.heading = GPS.heading(v && v.statusHeadingGPSCAN); },
        },
    });
    setInterval(() => {
        if (!recorder.wanted) return;
        const d = car.data();
        if (d.demo) return;
        const fix = Date.now() - live.gpsAt < 5000;
        tel.push({
            t: Date.now(), speed: d.speed, rpm: d.rpm, gear: d.gear, stage: d.stage, gLong: d.gLong, gLat: d.gLat,
            steer: live.steer, lat: fix ? live.lat : undefined, lon: fix ? live.lon : undefined, alt: fix ? live.alt : undefined, heading: fix ? live.heading : undefined,
        });
    }, 200);

    /* triggers */
    let lastTrigger = null;
    const trigger = (kind) => {
        const r = recorder.trigger(kind);
        lastTrigger = { kind, result: r, at: Date.now() };
        log.info('trigger ' + kind + ': ' + r);
        return r;
    };
    let degradation = null, hardkeys = 0;
    Promise.resolve(signals.proxy('de.bmw.dass.XView3D', '1')).then(async (p) => {
        await signals.on(p, 'PerspectiveChangeTriggered', (v) => {
            const s = (v && v.xView3DState) || v || {};
            const app = s.application, mode = s.mode;
            if ((app === 'DR_ACTIVE' || app === 51) && (mode === 'MODE_MOSAIK' || mode === 50) && s.perspective === 255) {
                hardkeys++;
                if (S('hardkey') === true) trigger('Hardkey');
            }
        }, log);
        await signals.on(p, 'DegradationDriveRecorder', (v) => {
            const n = v && typeof v === 'object' ? v.DegradationDriveRecorder : v;
            if (typeof n === 'number') degradation = n;
        }, log);
    }).catch((e) => log.warn('camera button: ' + (e && e.message || e)));
    let damage = null;
    signals.watch('de.bmw.infotainment.vehicle.Vehicle', '1', {
        statusVehicleDamage: (v) => {
            // stage: BESCHAEDIGUNGSSTUFE_1..4 (1..4) = damage, KEINE_BESCHAEDIGUNG (0) = none, 15 = no value
            const st = v && v.vehicleDamageStage, m = /_([1-4])$/.exec(String(st));
            const n = typeof st === 'number' ? st : m ? +m[1] : /KEINE/.test(String(st)) ? 0 : null;
            const now = { stage: n, counter: v && v.vehicleDamageCounter };
            // only a change counts: a damage stage the car still reports from before isn't a new crash
            const isNew = damage && n >= 1 && n <= 4 && (damage.stage !== n || damage.counter !== now.counter);
            damage = now;
            if (isNew && S('crash') === true) trigger('Crash');
        },
    }, log).catch((e) => log.warn('crash signal: ' + (e && e.message || e)));
    let lastG = 0, peakG = 0;
    car.onSample((d) => {
        if (d.demo) return;
        const g = Math.sqrt(Math.pow(d.gLong || 0, 2) + Math.pow(d.gLat || 0, 2));
        if (g > peakG) peakG = g;
        const thr = +S('gforce');
        if (!thr || g < thr || Date.now() - lastG < G_DEBOUNCE_MS) return;
        lastG = Date.now();
        trigger('GForce');
    });

    /* where clips go */
    let resolving = null;
    const resolveStorage = () => {
        if (resolving) return resolving;
        resolving = (async () => {
            const pref = S('storage');
            if (pref !== 'usb') storage.probe(HDD.map((p) => ({ path: p, kind: 'hdd', label: 'Head unit' })));
            else storage.probe([]);
            if (!storage.root && pref !== 'hdd') {
                const d = usb.first();
                if (d) {
                    try {
                        await usb.hold(d);
                        storage.probe([{ path: path.join(d.mount, 'DashCam'), kind: 'usb', label: 'USB: ' + d.name }], true);
                    } catch (e) { storage.probes.push({ path: d.mount, kind: 'usb', label: 'USB: ' + d.name, ok: false, why: e.message || String(e) }); }
                }
            }
            if (storage.rootKind !== 'usb' && usb.held) await usb.unhold();
            evalArm();
        })().catch((e) => log.warn('storage: ' + (e && e.stack || e))).then(() => { resolving = null; });
        return resolving;
    };
    usb.on('change', () => {
        if (!storage.root || (storage.rootKind === 'usb' && !usb.held)) resolveStorage();
        runExports();
    });

    /* quota */
    let full = false, freeNow = null;
    const enforce = async () => {
        if (!storage.root) return;
        freeNow = await freeBytes(storage.root);
        const r = storage.enforce((+S('quota') || 16) * GB, { busy: recorder.clip && recorder.clip.name, freeBytes: freeNow, keepFree: KEEP_FREE });
        full = r.short > 0 && freeNow !== null && freeNow < KEEP_FREE;
        if (full) log.warn('storage: full (kept clips fill it, or deleting is not allowed)');
    };

    /* USB export */
    const exportQ = [];
    let exporting = null, lastExport = null;
    const runExports = async () => {
        if (exporting || !exportQ.length || storage.rootKind === 'usb') { if (storage.rootKind === 'usb') exportQ.length = 0; return; }
        const d = usb.first();
        if (!d || !storage.root) return;
        const names = exportQ.splice(0);
        exporting = { names, progress: 0 };
        const root = storage.root;
        const items = names.map((n) => ({ name: n, dir: path.join(root, n), sidecar: (ext) => storage.sidecar(n, ext, root) }));
        try {
            const r = await usb.exportClips(d, items, (f) => { exporting.progress = f; });
            r.done.forEach((n) => storage.markExported(n));
            lastExport = { at: Date.now(), text: r.failed.length ? 'Exported ' + r.done.length + ', ' + r.failed.length + ' failed: ' + r.failed[0].why : 'Exported ' + r.done.length + (r.done.length === 1 ? ' clip' : ' clips') + ' to ' + d.name };
        } catch (e) { lastExport = { at: Date.now(), text: 'Export failed: ' + (e.message || e) }; }
        log.info('usb: ' + lastExport.text);
        exporting = null;
        if (exportQ.length) runExports();
    };
    const exportClips = (names) => { names.forEach((n) => { if (exportQ.indexOf(n) < 0) exportQ.push(n); }); runExports(); };

    /* a clip ended: check the head unit saved it, telemetry beside it, keep it, loop deletion, export */
    const onClip = async (c) => {
        if (!c.ok) return;
        const root = c.root;
        let info = storage.inspect(c.name, root);
        for (let i = 0; i < 60 && !info.ready; i++) {
            if (i >= 15 && !info.exists) break;
            await wait(2000);
            info = storage.inspect(c.name, root);
        }
        if (!info.exists) {
            // the head unit said it saved, but nothing is there: it can't write in this root
            if (!storage.verified(root)) { storage.markBad(root, 'the head unit saved no clip here'); resolveStorage(); }
            else log.warn('clip ' + c.name + ': no folder appeared');
            return;
        }
        storage.verify(root);
        if (S('telemetry') === true) {
            const t0 = c.wall - c.past * 1000, secs = c.past + c.future, rows = tel.slice(t0, t0 + secs * 1000), units = S('units');
            try {
                fs.writeFileSync(storage.sidecar(c.name, '.csv', root), csv(rows, units));
                const g = gpx(rows, c.name);
                if (g) fs.writeFileSync(storage.sidecar(c.name, '.gpx', root), g);
                fs.writeFileSync(storage.sidecar(c.name, '.srt', root), srt(rows, t0, secs, units));
            } catch (e) { log.warn('telemetry ' + c.name + ': ' + e.message); }
        }
        (c.events || []).forEach((e) => storage.noteEvent(c.name, e));
        const keep = S('protectEvents') === true && (c.protect || c.kind !== 'Loop');
        if (keep) storage.protect(c.name, true);
        storage.changed();
        await enforce();
        const ae = S('autoExport');
        if (ae === 'all' || (ae === 'kept' && keep)) exportClips([c.name]);
    };
    recorder.on('clip', (c) => { onClip(c).catch((e) => log.warn('clip ' + c.name + ': ' + (e && e.stack || e))); });
    recorder.on('protect', (name) => { if (S('protectEvents') === true) storage.protect(name, true); });

    /* record or not */
    let lastDrive = 0, blocked = 'Recording is switched off';
    const evalArm = () => {
        const d = car.data(), cond = d.demo ? undefined : d.condition;
        const driveNow = cond === 10 || (S('armWhen') === 'ignition' && (cond === 7 || cond === 8));
        if (driveNow) lastDrive = Date.now();
        const driving = driveNow || (lastDrive && Date.now() - lastDrive < (+S('afterOff') || 0) * 1000);
        blocked = S('enabled') !== true ? 'Recording is switched off'
            : !driving ? (cond === undefined ? 'Waiting for the car' : 'Waiting for the drive')
            : !storage.root ? (resolving ? 'Looking for a place to save...' : 'Nowhere to save clips (see Diagnostics)')
            : full ? 'Storage full of kept clips' : '';
        recorder.want(!blocked);
    };
    setInterval(evalArm, 1000);

    settings.onChange((k) => {
        if (k === 'buffer' || k === 'bitrate') recorder.reconfigure();
        if (['mode', 'view', 'pre', 'post', 'segment'].indexOf(k) >= 0) recorder.poke();
        if (k === 'storage') resolveStorage();
        if (k === 'quota') enforce();
        evalArm();
    });
    if (bg.app && bg.app.on) bg.app.on('shutdown', () => { recorder.shutdown(); usb.unhold(); });

    await resolveStorage();
    storage.changed();
    enforce().catch(() => {});
    log.info('dashcam: ' + (storage.root ? 'clips go to ' + storage.root : 'no place to save clips yet'));

    /** Everything the Diagnostics page shows (and the report holds). */
    const diag = () => {
        const s = recorder.snapshot(), d = car.data(), ic = s.icam;
        const deg = degradation === null ? null : degradation === 0 ? 'none' : DEGRADED.filter(([b]) => degradation & b).map((x) => x[1]).join(', ');
        const si = link.streamInfo;
        return {
            camera: [
                ['Services', link.available() ? 'answering' : link.error || 'not there yet', !link.available()],
                ['Camera unit', ic ? ic.application + ' / ' + ic.mode + ' / ' + ic.perspective : null],
                ['Proxy', link.proxyState],
                ['Stream', si ? si.imageWidth + 'x' + si.imageHeight + ', ' + si.framesPerSecond + ' fps, ~' + Math.round(si.approximateBitrate / 1000) + ' kbit/s' : null],
                ['Target bitrate', link.targetBitrate],
                ['Our client', s.cookie >= 0 ? String(s.cookie) : 'not attached'],
                ['View asked', viewName(S('view'))],
                ['Camera faults', deg, !!degradation],
                ['Camera button', hardkeys + ' presses' + (S('hardkey') === true ? '' : ' (trigger off)')],
                ['Last trigger', lastTrigger ? lastTrigger.kind + ': ' + lastTrigger.result + ', ' + View.dur((Date.now() - lastTrigger.at) / 1000) + ' ago' : null],
            ],
            buffer: [
                ['Recorder', s.state + (s.wanted ? '' : ' (not wanted: ' + blocked + ')')],
                ['Buffer status', s.status],
                ['Asked for', (+S('buffer')) + ' s at ' + (+S('bitrate') / 1000) + ' Mbit/s'],
                ['In use', s.effective ? Math.round(s.effective.maxDuration / 1000) + ' s at ' + (s.effective.maxBitrate / 1000) + ' Mbit/s' + (s.effective.assumed ? ' (no echo)' : '') : null,
                    s.effective && s.effective.maxDuration !== (+S('buffer')) * 1000],
                ['Saved', s.stats.clips + ' clips, ' + s.stats.failed + ' failed'],
                ['Gaps', s.stats.gaps ? s.stats.gaps + ' (' + s.stats.lostS + ' s lost)' : 'none', s.stats.gaps > 0],
                ['Errors', String(s.stats.errors), s.stats.errors > 0],
                ['Others\' changes', String(s.stats.foreign), s.stats.foreign > 0],
                ['Last clip', s.lastClip ? s.lastClip.name + (s.lastClip.ok ? ' ok' : ': ' + s.lastClip.why) : null, s.lastClip && !s.lastClip.ok],
                ['Last error', s.lastError, !!s.lastError],
            ],
            storage: [
                ['Saving to', storage.root || 'nowhere', !storage.root],
                ...storage.probes.slice(0, 5).map((p) => [p.kind === 'usb' ? 'USB' : 'Tried', p.path.replace('/var/opt/hdshare', '~hd') + ': ' + (p.ok ? 'ok' + (storage.verified(p.path) ? ', clips seen' : '') + (p.note ? ' (' + p.note + ')' : '') : p.why), !p.ok]),
                ['Deleting', storage.cannotDelete || 'ok', !!storage.cannotDelete],
                ['Free', freeNow === null ? null : View.size(freeNow)],
                ['USB', usb.list.length ? usb.list.map((x) => x.name + (usb.held === x ? ' (writable)' : '')).join(', ') : usb.error || 'none'],
                ['Car', d.demo || d.condition === undefined ? 'no state yet' : (CONDITIONS[d.condition] || 'state ' + d.condition) + ', ' + (typeof d.speed === 'number' ? Math.round(d.speed * 0.621371) + ' mph' : '-- mph')],
                ['GPS', Date.now() - live.gpsAt < 5000 ? live.lat.toFixed(4) + ', ' + live.lon.toFixed(4) : 'no fix'],
                ['Peak g', peakG.toFixed(2)],
            ],
        };
    };

    return {
        recorder, storage, usb, link, car, tel, trigger, exportClips, resolveStorage, diag, enforce,
        state: () => ({ blocked, exporting, lastExport, full, freeNow }),
    };
}

/* ---------------- the screen ---------------- */

mgu.run({
    background,
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const B = ctx.background || await background(ctx);
        const S = (k) => settings.get(k);
        let page = 0, sel = null, reported = '';
        const scroll = { y: 0, max: 0 };

        const step = (key, dir) => {
            const it = settings.item(key);
            if (!it || !it.options) return;
            const vals = it.options.map((o) => o[0]), i = vals.indexOf(String(S(key)));
            const j = Math.max(0, Math.min(vals.length - 1, (i < 0 ? 0 : i) + dir));
            if (vals[j] !== S(key)) settings.set(key, vals[j]);
        };
        const act = {
            toggle: () => { settings.set('enabled', S('enabled') !== true); return redraw(); },
            saveNow: () => { B.trigger('Screen'); return redraw(); },
            set: (k, v) => { settings.set(k, v); return redraw(); },
            step: (k, d) => { step(k, d); return redraw(); },
            select: (name) => { sel = name; return redraw(); },
            keep: (name, on) => { B.storage.protect(name, on); return redraw(); },
            del: (name) => { const why = B.storage.remove(name); if (!why && sel === name) sel = null; return redraw(); },
            exportClips: (names) => { if (names.length) B.exportClips(names); return redraw(); },
            findStorage: () => { B.storage.forget(); B.resolveStorage().then(redraw); return redraw(); },
            report: () => {
                try {
                    const file = path.join(ctx.dataDir, 'diagnostics.json');
                    fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), version: ctx.spec.version, diag: B.diag(), snapshot: B.recorder.snapshot(),
                        probes: B.storage.probes, settings: settings.values }, null, 1));
                    reported = 'Written: ' + file;
                } catch (e) { reported = 'Not written: ' + e.message; }
                return redraw();
            },
        };
        ctx.onScroll((dy) => {
            if (page !== 1) return false;
            const y = G.clamp(scroll.y + dy, 0, scroll.max), moved = y !== scroll.y;
            scroll.y = y;
            if (moved) redraw();
            return moved;
        });

        const model = () => {
            const st = B.state(), clips = page === 1 ? B.storage.list() : [];
            return {
                // (a value's text without its note in brackets: "20 s (BMW's longest)" -> "20 s")
                snap: B.recorder.snapshot(), S, settings, label: (k) => settings.display(k).replace(/ \(.*\)$/, ''), totals: B.storage.totals(),
                root: B.storage.root, rootKind: B.storage.rootKind,
                rootLabel: B.storage.root ? (B.storage.rootKind === 'usb' ? 'USB stick' : 'Head unit disk') : '',
                blocked: st.blocked, clips, sel, scroll, exporting: st.exporting, lastExport: st.lastExport,
                usb: B.usb.first(), diag: page === 2 ? B.diag() : null, reported, act,
            };
        };

        let rendering = false;
        async function render() {
            if (rendering) return;
            rendering = true;
            try {
                const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg), m = model();
                if (page === 0) { View.drawRecorder(cv, t, m); View.drawQuick(cv, t, m); }
                else if (page === 1) View.drawClips(cv, t, m);
                else View.drawDiag(cv, t, m);
                const s = m.snap;
                G.frame(cv, t, TABS, page, [s.state === 'storing' && { text: 'REC', color: 'crit' }, s.stats.gaps > 0 && { text: 'GAPS' }]);
                await ui.image('MAIN_GFX', cv);
            } finally { rendering = false; }
        }
        const redraw = () => render();

        ctx.onTab((i) => { if (i >= 0 && i < TABS.length) { page = i; scroll.y = 0; } return redraw(); });
        B.recorder.on('change', () => { if (ui.isVisible('MAIN')) redraw(); });
        ctx.loop('MAIN', 4, () => render());
        render().then(() => log.info('first frame done')).catch((e) => log.warn('first render: ' + e));
    },
});
