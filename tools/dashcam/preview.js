'use strict';
/*
 * The dashcam's pages as the GPU renderer would show them (buttons on the page), from made-up states, as PNGs.
 *
 *   node tools/dashcam/preview.js [outDir]
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const KIT = path.join(ROOT, 'kit', 'runtime');
// view.js requires './kit/...': point that at the vendored kit
const Module = require('module');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent) {
    if (/^\.\/kit\//.test(req) && parent && /apps[\\/]dashcam/.test(parent.filename)) req = path.join(KIT, req.slice(6));
    return resolve.apply(this, arguments.length > 2 ? [req].concat([].slice.call(arguments, 1)) : [req, parent]);
};
const { Canvas } = require(path.join(KIT, 'canvas'));
const { Recorder, play } = require(path.join(KIT, 'record'));
const G = require(path.join(KIT, 'gauges'));
const themes = require(path.join(KIT, 'themes'));
const View = require(path.join(ROOT, 'apps', 'dashcam', 'view'));
const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'dashcam', 'app.json'), 'utf8'));

const out = path.resolve(process.argv[2] || path.join(ROOT, 'preview', 'dashcam'));
fs.mkdirSync(out, { recursive: true });

const values = {};
spec.settings.forEach((s) => { values[s.key] = s.default; });
values.enabled = true;
const S = (k) => values[k];
const label = (k) => { const s = spec.settings.find((x) => x.key === k); const o = s && s.options && s.options.find((x) => x[0] === values[k]); return o ? o[1].replace(/ \(.*\)$/, '') : String(values[k]); };
const noop = () => null;
const act = { toggle: noop, saveNow: noop, set: noop, step: noop, select: noop, keep: noop, del: noop, exportClips: noop, findStorage: noop, report: noop };
const now = Date.now();
const clips = [];
for (let i = 0; i < 14; i++) {
    clips.push({ name: 'c' + i, wall: now - i * 181000, kind: i === 3 ? 'Crash' : i === 6 ? 'Hardkey' : 'Loop', bytes: 380e6 + i * 1e6, seconds: 180, ready: i > 0,
        parts: 1, protect: i === 3 || i === 4 || i === 6, exported: i === 6, events: i === 3 ? [{ kind: 'Crash' }] : [] });
}
const snap = (o) => Object.assign({
    wanted: true, state: 'storing', status: 'STORING', bufferS: 30, effective: { maxDuration: 30000, maxBitrate: 17500 },
    clip: { name: 'x', kind: 'Loop', protect: false, done: 83, total: 183, past: 3, future: 180 }, pending: null, note: '', lastError: '',
    stats: { clips: 12, failed: 0, gaps: 0, lostS: 0, errors: 0, foreign: 0 }, retryS: 0, cookie: 7,
    icam: { application: 'DR_ACTIVE', mode: 'MODE_MOSAIK', perspective: 7 }, lastClip: null,
}, o || {});
const base = (o) => Object.assign({
    snap: snap(), S, settings: null, label, totals: { count: 42, bytes: 15.1e9, seconds: 42 * 180, protected: 3, protectedBytes: 1.1e9 },
    root: '/var/opt/hdshare/oap/hu/dashcam', rootKind: 'hdd', rootLabel: 'Head unit disk', blocked: '', clips, sel: 'c3',
    scroll: { y: 0, max: 0 }, exporting: null, lastExport: null, usb: { name: 'SanDisk' }, reported: '', act,
    diag: {
        camera: [['Services', 'answering'], ['Camera unit', 'DR_ACTIVE / MODE_MOSAIK / 7'], ['Proxy', 'CAMERA_READY'], ['Stream', '1920x744, 30 fps, ~17400 kbit/s'],
            ['Target bitrate', '40960'], ['Our client', '7'], ['View asked', 'All four'], ['Camera faults', 'none'], ['Camera button', '2 presses'], ['Last trigger', 'Hardkey: marked, 3:12 ago']],
        buffer: [['Recorder', 'storing'], ['Buffer status', 'STORING'], ['Asked for', '30 s at 17.5 Mbit/s'], ['In use', '30 s at 17.5 Mbit/s'], ['Saved', '12 clips, 0 failed'],
            ['Gaps', 'none'], ['Errors', '0'], ['Others\' changes', '0'], ['Last clip', '20261201_141203_Loop ok'], ['Last error', '']],
        storage: [['Saving to', '/var/opt/hdshare/oap/hu/dashcam'], ['Tried', '~hd/oap/hu/dashcam: ok, clips seen'], ['Deleting', 'ok'], ['Free', '61 GB'], ['USB', 'SanDisk'],
            ['Car', 'driving, 43 mph'], ['GPS', '35.9940, -78.8986'], ['Peak g', '0.62']],
    },
}, o || {});

function page(name, fn, m) {
    const t = themes.theme('m_tricolour');
    const r = new Recorder(1600, 520, {});
    r.reset(); r.own = true; r.extra = 0;
    r.clear(t.bg);
    fn(r, t, m);
    G.frame(r, t, ['Recorder', 'Clips', 'Diagnostics'], name === 'clips' ? 1 : name === 'diag' ? 2 : 0, [m.snap.state === 'storing' && { text: 'REC', color: 'crit' }]);
    const c = new Canvas(1600, 520);
    play(r.words(), c);
    const f = path.join(out, name + '.png');
    fs.writeFileSync(f, c.png());
    console.log(f + '  (' + r.targets.length + ' targets)');
}
const rec = (cv, t, m) => { View.drawRecorder(cv, t, m); View.drawQuick(cv, t, m); };
page('recorder-loop', rec, base());
values.mode = 'event';
page('recorder-event', rec, base({ snap: snap({ state: 'armed', status: 'RECORDING', clip: null }) }));
values.mode = 'loop';
page('recorder-off', rec, base({ snap: snap({ state: 'off', status: null, clip: null, wanted: false }), blocked: 'Waiting for the drive', root: null, rootLabel: '' }));
page('clips', View.drawClips, base());
page('diag', View.drawDiag, base());
