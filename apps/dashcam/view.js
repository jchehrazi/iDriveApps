'use strict';
/**
 * view.js - the three pages, drawn from a model (main.js builds it; tools/dashcam/preview.js feeds made-up ones):
 *
 *   Recorder     what it is doing now, recording on / off, Save now (Keep this moment in loop mode), and the
 *                settings changed most: mode, camera view, before / after or the segment length
 *   Clips        every clip, newest first: tap one, then Keep (never loop-deleted), Export to USB, Delete
 *   Diagnostics  every state there is, for the first drives on a car (camera unit, buffer, where clips can go)
 *
 * m = { snap (recorder.snapshot()), S(key), settings, label(key), totals, root, rootKind, rootLabel, blocked,
 *       clips, sel, exporting, lastExport, usb, diag, act: { ... } }
 */
const G = require('./kit/gauges');
const { withAlpha } = require('./kit/canvas');
const { VIEWS, BMW_VIEWS, viewName } = require('./recorder');

const W = 1600;
const GO = '#2fd27a';
const ROW = 46;

const pad = (n) => String(n).padStart(2, '0');
function dur(s) {
    s = Math.max(0, Math.round(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return (h ? h + ':' + pad(m) : String(m)) + ':' + pad(s % 60);
}
function size(b) {
    if (!(b > 0)) return '0 MB';
    if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(b >= 10 * 1024 * 1024 * 1024 ? 0 : 1) + ' GB';
    return Math.max(1, Math.round(b / (1024 * 1024))) + ' MB';
}
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function when(ms) {
    const d = new Date(ms);
    return DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()] + '  ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}
const KINDS = { Loop: 'Loop', Screen: 'Saved', Hardkey: 'Button', Crash: 'Crash', GForce: 'G-force' };
function fit(cv, s, sz, w, opt) {
    s = String(s);
    if (cv.textWidth(s, sz, opt) <= w) return s;
    while (s.length > 1 && cv.textWidth(s + '...', sz, opt) > w) s = s.slice(0, -1);
    return s + '...';
}

/** The headline: what the recorder is doing. { title, color, sub, progress } */
function headline(m, t) {
    const s = m.snap, S = m.S;
    if (s.state === 'storing' && s.clip) {
        const c = s.clip;
        return {
            title: 'REC  ' + (KINDS[c.kind] || c.kind) + '  ' + dur(c.done) + ' / ' + dur(c.total), color: t.crit,
            sub: c.protect ? 'Kept: an event is in this clip' : s.pending ? 'Next clip queued (' + (KINDS[s.pending.kind] || s.pending.kind) + ')' : '',
            progress: c.total ? c.done / c.total : 0,
        };
    }
    if (s.state === 'armed') {
        return { title: S('mode') === 'event' ? 'Ready  ·  the last ' + s.bufferS + ' s are buffered' : 'Starting the next segment', color: GO, sub: '' };
    }
    if (s.state === 'arming') return { title: 'Starting the cameras...', color: t.warn, sub: '' };
    if (s.state === 'disarming') return { title: 'Stopping...', color: t.warn, sub: '' };
    if (s.state === 'waiting') return { title: 'Trying again in ' + s.retryS + ' s', color: t.warn, sub: s.lastError || s.note };
    if (m.blocked) return { title: m.blocked, color: S('enabled') ? t.warn : t.dim, sub: '' };
    return { title: 'Off', color: t.dim, sub: '' };
}

function line(cv, t, x, y, label, value, w, col) {
    cv.text(label, x, y, 17, t.dim);
    cv.text(fit(cv, value, 22, w), x, y + 25, 22, col || t.text);
}

function drawRecorder(cv, t, m) {
    const s = m.snap, S = m.S, a = m.act;
    G.panel(cv, t, 24, 44, 760, 468, 'Recorder');
    const h = headline(m, t);
    const pulse = s.state === 'storing' ? 0.55 + 0.45 * Math.abs(Math.sin(Date.now() / 450)) : 1;
    cv.circle(56, 128, 13, withAlpha(h.color, pulse));
    cv.text(fit(cv, h.title, 32, 680, { font: 'bold' }), 82, 139, 32, t.text, { font: 'bold' });
    if (h.progress !== undefined) {
        cv.roundRect(48, 158, 712, 8, 4, t.track);
        cv.roundRect(48, 158, Math.max(8, 712 * h.progress), 8, 4, h.color);
    }
    const note = h.sub || s.note || (s.lastError && s.state !== 'storing' ? 'Last error: ' + s.lastError : '');
    if (note) cv.text(fit(cv, note, 19, 712), 48, 196, 19, t.warn);

    const loop = S('mode') !== 'event';
    const eff = s.effective;
    const buf = eff ? Math.round(eff.maxDuration / 1000) + ' s at ' + (eff.maxBitrate / 1000).toFixed(1) + ' Mbit/s' + (eff.assumed ? ' (asked)' : '')
        : m.label('buffer') + ' at ' + m.label('bitrate');
    const tot = m.totals;
    line(cv, t, 48, 226, 'Mode', loop ? 'Loop, ' + m.label('segment') + ' segments' : 'Events: ' + S('pre') + ' s before, ' + m.label('post') + ' after', 340);
    line(cv, t, 410, 226, 'Camera', viewName(S('view')), 340);
    line(cv, t, 48, 284, 'Buffer', buf, 340);
    line(cv, t, 410, 284, 'Saving to', m.rootLabel || 'Nowhere yet (see Diagnostics)', 340, m.root ? t.text : t.warn);
    line(cv, t, 48, 342, 'Used', size(tot.bytes) + ' of ' + S('quota') + ' GB  ·  ' + tot.count + ' clips', 340);
    line(cv, t, 410, 342, 'Kept', tot.protected + ' clips  ·  ' + size(tot.protectedBytes), 340);

    const on = S('enabled') === true;
    G.button(cv, t, 48, 420, 340, 72, on ? 'Recording: on' : 'Recording: off', a.toggle, { primary: on, key: 'rec' });
    const armed = s.state === 'armed' || s.state === 'storing';
    G.button(cv, t, 408, 420, 352, 72, loop ? 'Keep this moment' : 'Save now', a.saveNow,
        { primary: true, color: t.crit, key: 'save', busy: !armed });
}

function stepper(cv, t, x, y, label, value, minus, plus, key) {
    cv.text(label, x, y - 10, 18, t.dim);
    G.button(cv, t, x, y, 56, 48, '-', minus, { key: key + '-' });
    cv.text(value, x + 56 + 80, y + 33, 24, t.text, { align: 'center', font: 'bold' });
    G.button(cv, t, x + 216, y, 56, 48, '+', plus, { key: key + '+' });
}

function drawQuick(cv, t, m) {
    const S = m.S, a = m.act;
    G.panel(cv, t, 800, 44, 776, 468, 'Quick settings');
    const loop = S('mode') !== 'event';
    cv.text('Mode', 820, 122, 18, t.dim);
    G.segment(cv, t, 820, 132, 420, 48, [
        { label: 'Loop (all the time)', on: loop, run: () => a.set('mode', 'loop'), key: 'm-loop' },
        { label: 'Events only', on: !loop, run: () => a.set('mode', 'event'), key: 'm-event' },
    ]);
    cv.text('Camera', 820, 210, 18, t.dim);
    const cw = (776 - 40 - 3 * 12) / 4;
    VIEWS.forEach(([v, name], i) => {
        const x = 820 + (i % 4) * (cw + 12), y = 220 + Math.floor(i / 4) * 52;
        const label = name + (BMW_VIEWS.indexOf(v) < 0 ? ' *' : '');
        G.chip(cv, t, x, y, cw, 44, label, String(v) === String(S('view')) ? true : 0, () => a.set('view', String(v)), { key: 'v' + v });
    });
    if (loop) {
        stepper(cv, t, 820, 368, 'Segment length', m.label('segment'), () => a.step('segment', -1), () => a.step('segment', 1), 'seg');
        cv.text('A trigger keeps the segments around it (' + S('pre') + ' s before, ' + m.label('post') + ' after).', 1112, 401, 17, t.dim);
    } else {
        stepper(cv, t, 820, 368, 'Before the trigger', m.label('pre'), () => a.step('pre', -1), () => a.step('pre', 1), 'pre');
        stepper(cv, t, 1120, 368, 'After it', m.label('post'), () => a.step('post', -1), () => a.step('post', 1), 'post');
    }
    cv.text('* Views BMW\'s recorder doesn\'t offer: not tried on this car yet.', 820, 456, 17, t.dim);
    cv.text('Buffer, bitrate, storage, triggers, USB export: Settings.', 820, 482, 17, t.dim);
}

function drawClips(cv, t, m) {
    const a = m.act, tot = m.totals, sel = m.sel ? m.clips.find((c) => c.name === m.sel) : null;
    const p = G.panel(cv, t, 24, 44, 1552, 468, 'Clips');
    let bx = 42 + cv.textWidth('Clips', 26, { font: 'bold' }) + 28;
    const btn = (label, run, o) => { bx += G.button(cv, t, bx, 57, 0, 40, label, run, o) + 12; };
    btn(sel && sel.protect ? 'Unkeep' : 'Keep', () => a.keep(sel.name, !sel.protect), { key: 'keep', busy: !sel });
    btn('Export', () => a.exportClips([sel.name]), { key: 'exp', busy: !sel || !m.usb || !!m.exporting });
    btn('Delete', () => a.del(sel.name), { key: 'del', busy: !sel, confirm: true, color: t.crit });
    btn('Export kept', () => a.exportClips(m.clips.filter((c) => c.protect && !c.exported).map((c) => c.name)),
        { key: 'expk', busy: !m.usb || !!m.exporting || !m.clips.some((c) => c.protect && !c.exported) });
    let right = tot.count + ' clips  ·  ' + size(tot.bytes) + '  ·  ' + dur(tot.seconds);
    if (m.exporting) right = 'Exporting ' + Math.round(m.exporting.progress * 100) + '%';
    else if (m.lastExport && Date.now() - m.lastExport.at < 30000) right = m.lastExport.text;
    else if (!m.usb && m.rootKind !== 'usb') right += '  ·  no USB stick';
    cv.text(fit(cv, right, 20, Math.max(200, 1552 - bx)), 1552, 84, 20, t.dim, { align: 'right' });

    if (!m.clips.length) {
        cv.text(m.root ? 'No clips yet.' : 'Nowhere to save clips yet: see Diagnostics.', 800, 300, 30, t.dim, { align: 'center' });
        return;
    }
    const top = 112, bottom = p.y + p.h - 8;
    const listH = m.clips.length * ROW, room = bottom - top;
    const sc = m.scroll;
    sc.max = Math.max(0, listH - room);
    sc.y = G.clamp(sc.y, 0, sc.max);
    const rows = cv.own ? m.clips : m.clips.slice(0, Math.floor(room / ROW));
    if (cv.own && cv.clip) cv.clip(p.x, top, p.w, room);
    rows.forEach((c, i) => {
        const y = top + i * ROW - (cv.own ? sc.y : 0);
        if (y + ROW < top || y > bottom) return;
        const on = c.name === m.sel;
        if (on) cv.roundRect(40, y + 2, 1520, ROW - 4, 8, withAlpha(t.sel || t.accent, 0.22));
        cv.text(when(c.wall), 56, y + 31, 22, t.text);
        const kc = c.kind === 'Crash' ? t.crit : c.kind === 'Loop' ? t.dim : t.warn;
        cv.roundRect(390, y + 9, 120, 28, 6, withAlpha(kc, 0.2));
        cv.text(KINDS[c.kind] || c.kind, 450, y + 30, 18, kc, { align: 'center', font: 'bold' });
        cv.text(c.ready ? dur(c.seconds) : 'saving...', 540, y + 31, 22, c.ready ? t.text : t.warn);
        cv.text(size(c.bytes), 660, y + 31, 22, t.dim);
        let fx = 800;
        const flag = (txt, col) => { const w = cv.textWidth(txt, 16, { font: 'bold' }) + 20; cv.roundRect(fx, y + 10, w, 26, 6, withAlpha(col, 0.2)); cv.text(txt, fx + w / 2, y + 29, 16, col, { align: 'center', font: 'bold' }); fx += w + 10; };
        if (c.protect) flag('KEPT', GO);
        if (c.exported) flag('ON USB', t.cold || t.accent);
        if (c.parts > 1) flag(c.parts + ' PARTS', t.dim);
        (c.events || []).slice(0, 3).forEach((e) => flag(String(KINDS[e.kind] || e.kind).toUpperCase(), t.warn));
        if (i < rows.length - 1) cv.fillRect(48, y + ROW - 1, 1504, 1, withAlpha(t.tick, 0.25));
        if (cv.own) {
            const ty = Math.max(y, top), th = Math.min(y + ROW, bottom) - ty;
            if (th >= 20) cv.target(40, ty, 1520, th, () => a.select(on ? null : c.name), 'clip' + c.name, 8);
        }
    });
    if (cv.own && cv.noclip) cv.noclip();
    if (cv.own && sc.max) {
        const bh = Math.max(40, room * room / (room + sc.max));
        const bar = { x: p.x + p.w - 11, y: top + (room - bh) * sc.y / sc.max, w: 6, h: bh };
        cv.roundRect(bar.x, bar.y, bar.w, bar.h, 3, withAlpha(t.text, 0.3));
        cv.scroll = { y: top, bar };
    }
}

function drawDiag(cv, t, m) {
    const a = m.act, d = m.diag;
    G.panel(cv, t, 24, 44, 1552, 468, 'Diagnostics');
    let bx = 42 + cv.textWidth('Diagnostics', 26, { font: 'bold' }) + 28;
    bx += G.button(cv, t, bx, 57, 0, 40, 'Find storage again', a.findStorage, { key: 'find' }) + 12;
    G.button(cv, t, bx, 57, 0, 40, 'Write report', a.report, { key: 'report' });
    if (m.reported) cv.text(m.reported, 1552, 84, 18, t.dim, { align: 'right' });
    const col = (x, title, rows) => {
        cv.text(title, x, 132, 20, t.accent2 || t.accent, { font: 'bold' });
        rows.forEach(([k, v, warn], i) => {
            const y = 162 + i * 25;
            cv.text(k, x, y, 17, t.dim);
            cv.text(fit(cv, v === undefined || v === null || v === '' ? '--' : v, 17, 500 - 150), x + 150, y, 17, warn ? t.warn : t.text);
        });
    };
    col(48, 'Cameras', d.camera);
    col(560, 'Video buffer', d.buffer);
    col(1072, 'Storage and car', d.storage);
}

module.exports = { drawRecorder, drawQuick, drawClips, drawDiag, dur, size, when, KINDS, headline };
