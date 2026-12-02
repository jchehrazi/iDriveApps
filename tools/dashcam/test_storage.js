'use strict';
/*
 * storage.js and telemetry.js in a temp folder (called by test_dashcam.js; also runs on its own).
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const APP = path.join(__dirname, '..', '..', 'apps', 'dashcam');
const { Storage, stamp, parseName, tsSeconds, allowed, rmrf } = require(path.join(APP, 'storage.js'));
const { Telemetry, csv, gpx, srt, GPS, steerDeg } = require(path.join(APP, 'telemetry.js'));

module.exports = async function (ok, log) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dashcam-'));
    try {
        // ---- names ----
        const t = new Date(2026, 11, 1, 14, 5, 9).getTime();
        ok(stamp(t) === '20261201_140509', 'names: YYYYMMDD_HHMMSS (' + stamp(t) + ')');
        const p = parseName('20261201_140509_Hardkey_2');
        ok(p && p.wall === t && p.kind === 'Hardkey' && p.n === 2, 'names: parsed back');
        ok(parseName('01.12.2026_14_05_09_Event') === null, 'names: BMW\'s own recordings are not ours');
        ok(tsSeconds('DriveRecorder_Event_all(37s).ts') === 37 && tsSeconds('DriveRecorder_Event_all.ts') === null, 'names: a .ts length, or still being written');
        ok(!allowed('/mnt/share/ent/driverecorder/x') && !allowed('/var/opt/public/ent/driverecorder') && allowed('/var/opt/hdshare/oap/hu/dashcam'),
            'roots: BMW\'s recorder folders are never used');

        // ---- probing ----
        const dataDir = path.join(tmp, 'data'); fs.mkdirSync(dataDir);
        const s = new Storage({ log, dataDir });
        const missingParent = path.join(tmp, 'no', 'such', 'dashcam');
        const good = path.join(tmp, 'hdd', 'dashcam'); fs.mkdirSync(path.join(tmp, 'hdd'));
        const root = s.probe([{ path: '/mnt/share/ent/driverecorder/dashcam', kind: 'hdd' }, { path: missingParent, kind: 'hdd' }, { path: good, kind: 'hdd' }]);
        ok(root === good && s.rootKind === 'hdd', 'probe: the first usable candidate');
        ok(s.probes.length === 3 && /not allowed/.test(s.probes[0].why) && s.probes[1].why === 'ENOENT', 'probe: why the others weren\'t taken');
        s.markBad(good, 'test');
        ok(s.root === null && s.probe([{ path: good, kind: 'hdd' }]) === null, 'probe: a root marked bad is skipped');
        ok(new Storage({ log, dataDir }).db.bad[good], 'probe: the mark is remembered');
        s.forget();
        ok(s.probe([{ path: good, kind: 'hdd' }]) === good, 'probe: forget() tries it again');

        // ---- clips ----
        const mk = (name, ts, size) => {
            const d = path.join(good, name); fs.mkdirSync(d);
            ts.forEach((f) => fs.writeFileSync(path.join(d, f), Buffer.alloc(size || 1000)));
            fs.writeFileSync(path.join(d, 'Thumbnail.jpg'), 'j');
        };
        const c1 = s.newClip('Loop', t);
        ok(c1.name === '20261201_140509_Loop' && c1.base === path.join(good, c1.name), 'clip: named by its first second and kind');
        mk(c1.name, ['DriveRecorder_Loop_all(120s).ts']);
        ok(s.newClip('Loop', t).name === '20261201_140509_Loop_2', 'clip: a name taken gets _2');
        const i1 = s.inspect(c1.name);
        ok(i1.exists && i1.ready && i1.seconds === 120 && i1.bytes === 1001, 'clip: inspected (ready, 120 s)');
        mk('20261201_140711_Loop', ['DriveRecorder_Loop_all.ts']);
        ok(!s.inspect('20261201_140711_Loop').ready, 'clip: still being written');
        fs.writeFileSync(s.sidecar(c1.name, '.csv'), 'x,y\n');
        s.changed();
        const l = s.list();
        ok(l.length === 2 && l[0].name === '20261201_140711_Loop' && l[1].bytes === 1005, 'list: newest first, our files counted');

        // ---- loop deletion ----
        for (let k = 0; k < 6; k++) mk(stamp(t + (k + 3) * 120000) + '_Loop', ['a(120s).ts'], 10000);
        s.changed();
        s.protect(stamp(t + 3 * 120000) + '_Loop', true);
        const before = s.list().length;
        const r = s.enforce(35000, { now: t + 3600 * 1000 * 2 });
        ok(r.deleted.length && s.totals().bytes <= 35000, 'enforce: down to the quota (' + r.deleted.length + ' deleted, ' + s.totals().bytes + ' bytes)');
        ok(s.list().some((c) => c.name === stamp(t + 3 * 120000) + '_Loop'), 'enforce: a protected clip stays');
        ok(r.deleted.indexOf(c1.name) >= 0 && !fs.existsSync(s.sidecar(c1.name, '.csv')), 'enforce: oldest first, with our files beside it');
        ok(s.list().length === before - r.deleted.length, 'enforce: the list follows');
        const r2 = s.enforce(1, { busy: s.list()[0].name, now: t + 3600 * 1000 * 2 });
        ok(s.list().length === 2 && r2.short > 0, 'enforce: what\'s busy or protected is left, and the shortfall said');
        const r3 = s.enforce(1e9, { freeBytes: 5000, keepFree: 15000, now: t + 3600 * 1000 * 2 });
        ok(r3.deleted.length === 1 && s.list().length === 1 && s.list()[0].protect, 'enforce: under the quota but the disk too full: deletes, the protected one stays');
        ok(s.remove('../etc') === 'not a clip', 'remove: only our clip names');
        s.noteEvent(s.list()[0].name, { kind: 'Crash', wall: t });
        ok(s.list()[0].events.length === 1, 'events: kept with the clip');
        rmrf(path.join(tmp, 'hdd'));
        ok(!fs.existsSync(path.join(tmp, 'hdd')), 'rmrf');

        // ---- telemetry ----
        ok(Math.abs(GPS.lat(2147483648 + 36.0 * 3600000) - 36.0) < 1e-9 && GPS.lat(5) === null, 'gps: BMW\'s scaling, out of range = none');
        ok(Math.abs(GPS.lon(2147483648 - 78.9 * 3600000) + 78.9) < 1e-9, 'gps: west is negative');
        ok(Math.abs(steerDeg(32768) - 0.0) < 0.1 && steerDeg(70000) === null, 'steering: centre near 0 deg');
        const tel = new Telemetry({ hz: 5, keepMs: 60000 });
        for (let ms = 0; ms <= 120000; ms += 100) {
            tel.push({ t: t + ms, speed: 80 + ms / 10000, rpm: 2500, gear: 6, stage: 'D', gLong: 0.1, gLat: -0.2, lat: 35.99, lon: -78.9 + ms / 1e8 });
        }
        ok(tel.rows.length <= 301 && tel.rows[0].t >= t + 60000, 'telemetry: 5 a second, the last minute kept');
        const sl = tel.slice(t + 100000, t + 110000);
        ok(sl.length >= 50 && sl[0].t <= t + 100000, 'telemetry: a slice, with the sample before its start');
        const c = csv(sl, 'mph').split('\n');
        ok(/^time,seconds,speed_mph,rpm,gear/.test(c[0]) && /,D6,/.test(c[1]), 'csv: header and rows');
        const g = gpx(sl, 'x & y');
        ok(g && (g.match(/<trkpt/g) || []).length === sl.length && /x &amp; y/.test(g), 'gpx: a point per sample');
        ok(gpx([{ t, speed: 1 }], 'n') === null, 'gpx: no positions, no file');
        const sub = srt(sl, t + 100000, 10, 'mph');
        ok((sub.match(/-->/g) || []).length === 10 && /00:00:00,000 --> 00:00:01,000/.test(sub) && /mph/.test(sub) && /W/.test(sub), 'srt: a cue a second, speed and position');
        tel.push({ t: t - 5000 });
        ok(tel.rows.length === 1, 'telemetry: the clock set back starts the ring again');
    } finally {
        try { rmrf(tmp); } catch (e) { /* temp */ }
    }
};

if (require.main === module) {
    let f = 0, n = 0;
    module.exports((c, m) => { n++; if (!c) { f++; console.log('FAIL ' + m); } }, { info() {}, warn() {}, error() {} })
        .then(() => { console.log((f ? 'FAILED ' + f + ' of ' : 'all ') + n + ' checks' + (f ? '' : ' passed')); process.exit(f ? 1 : 0); });
}
