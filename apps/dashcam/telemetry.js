'use strict';
/**
 * telemetry.js - what the car was doing during a clip, written beside it:
 *
 *   <clip>.csv   every sample: time, speed, rpm, gear, g long / lat, steering, GPS, height, heading
 *   <clip>.gpx   the GPS track (Google Earth, Strava, any map tool)
 *   <clip>.srt   subtitles, one a second: time, speed, gear, rpm, g, GPS. A video player shows them over the clip
 *                when the .srt has the video's name (export does that: the .srt is copied beside each .ts)
 *
 * Samples are kept in a ring (the last `keepMs`), so a clip's seconds before its trigger are there too.
 * A sample: { t (ms, wall clock), speed (km/h), rpm, gear (-1 R, 0 N/P, 1..), stage ('P','R','N','D'),
 * gLong, gLat (g), steer (deg, + left), lat, lon (deg), alt (m), heading (deg) }; anything not known is left out.
 */

/** BMW's scalings (from the oap-sdk's converters). */
const GPS = {
    deg: (raw) => (raw - 2147483648) / 3600000,
    lat: (raw) => (raw >= 1823483648 && raw <= 2471483648 ? (raw - 2147483648) / 3600000 : null),
    lon: (raw) => (raw >= 1499483648 && raw <= 2795483648 ? (raw - 2147483648) / 3600000 : null),
    heading: (raw) => (typeof raw === 'number' && raw >= 0 && raw <= 255 ? raw * 1.40625 : null),
    height: (raw) => (typeof raw === 'number' && raw >= 0 && raw <= 65535 ? raw - 32768 : null),
};
const steerDeg = (raw) => {
    if (typeof raw !== 'number') return null;
    const d = 0.04395 * raw - 1440.11;
    return d >= -1440 && d <= 1440.05 ? d : null;
};

class Telemetry {
    constructor(o) {
        o = o || {};
        this.keepMs = o.keepMs || 20 * 60 * 1000;
        this.minGapMs = 1000 / (o.hz || 5);
        this.rows = [];
    }
    push(s) {
        if (!s || typeof s.t !== 'number') return;
        let last = this.rows[this.rows.length - 1];
        if (last && s.t < last.t - 2000) { this.rows = []; last = null; }   // the clock was set back (start-up): start again
        if (last && s.t - last.t < this.minGapMs) return;
        this.rows.push(s);
        const cut = s.t - this.keepMs;
        let i = 0;
        while (i < this.rows.length && this.rows[i].t < cut) i++;
        if (i) this.rows.splice(0, i);
    }
    /** Samples from..to (wall ms), one before `from` too (the state at the clip's start). */
    slice(from, to) {
        const out = [];
        for (let i = 0; i < this.rows.length; i++) {
            const r = this.rows[i];
            if (r.t > to) break;
            if (r.t >= from) { if (!out.length && i > 0) out.push(this.rows[i - 1]); out.push(r); }
        }
        return out;
    }
}

const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v.toFixed(d) : '');
const MPH = 0.621371;
const pad = (n, w) => String(n).padStart(w || 2, '0');
const gearText = (r) => (r.stage === 'P' || r.stage === 'R' || r.stage === 'N' ? r.stage
    : typeof r.gear === 'number' ? (r.gear < 0 ? 'R' : r.gear === 0 ? 'N' : (r.stage === 'D' || !r.stage ? 'D' : '') + r.gear) : '');

/** CSV with a header; speed in the unit chosen (mph / kmh). */
function csv(rows, units) {
    const mph = units !== 'kmh';
    const head = ['time', 'seconds', mph ? 'speed_mph' : 'speed_kmh', 'rpm', 'gear', 'g_long', 'g_lat', 'steering_deg', 'lat', 'lon', 'height_m', 'heading_deg'];
    const t0 = rows.length ? rows[0].t : 0;
    const lines = rows.map((r) => [
        new Date(r.t).toISOString(), ((r.t - t0) / 1000).toFixed(1),
        num(typeof r.speed === 'number' ? r.speed * (mph ? MPH : 1) : null, 1), num(r.rpm, 0), gearText(r),
        num(r.gLong, 3), num(r.gLat, 3), num(r.steer, 1), num(r.lat, 6), num(r.lon, 6), num(r.alt, 0), num(r.heading, 1),
    ].join(','));
    return head.join(',') + '\n' + lines.join('\n') + (lines.length ? '\n' : '');
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** GPX 1.1 track of the samples with a position (null: none). */
function gpx(rows, name) {
    const pts = rows.filter((r) => typeof r.lat === 'number' && typeof r.lon === 'number');
    if (!pts.length) return null;
    const trk = pts.map((r) => '      <trkpt lat="' + r.lat.toFixed(6) + '" lon="' + r.lon.toFixed(6) + '">'
        + (typeof r.alt === 'number' ? '<ele>' + r.alt.toFixed(0) + '</ele>' : '')
        + '<time>' + new Date(r.t).toISOString() + '</time>'
        + (typeof r.speed === 'number' ? '<extensions><speed>' + (r.speed / 3.6).toFixed(2) + '</speed></extensions>' : '')
        + '</trkpt>').join('\n');
    return '<?xml version="1.0" encoding="UTF-8"?>\n'
        + '<gpx version="1.1" creator="Dashcam (iDriveApps)" xmlns="http://www.topografix.com/GPX/1/1">\n'
        + '  <trk><name>' + esc(name) + '</name>\n    <trkseg>\n' + trk + '\n    </trkseg>\n  </trk>\n</gpx>\n';
}

const srtTime = (ms) => {
    const s = Math.floor(ms / 1000);
    return pad(Math.floor(s / 3600)) + ':' + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60) + ',' + pad(ms % 1000, 3);
};
const clock = (ms) => { const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); };
const latLon = (r) => Math.abs(r.lat).toFixed(5) + (r.lat >= 0 ? ' N  ' : ' S  ') + Math.abs(r.lon).toFixed(5) + (r.lon >= 0 ? ' E' : ' W');

/**
 * SRT subtitles for a clip that starts at wall time t0 and lasts durS seconds: one cue a second, from the last
 * sample at or before it. Lines: "14:32:05   52 mph   D3   2850 rpm" and "0.21 g   35.99412 N  78.90123 W".
 */
function srt(rows, t0, durS, units) {
    const mph = units !== 'kmh';
    const cues = [];
    let j = 0;
    for (let s = 0; s < durS; s++) {
        const at = t0 + s * 1000;
        while (j + 1 < rows.length && rows[j + 1].t <= at + 999) j++;
        const r = rows[j] && rows[j].t <= at + 999 ? rows[j] : null;
        const l1 = [clock(at)];
        const l2 = [];
        if (r) {
            if (typeof r.speed === 'number') l1.push(Math.round(r.speed * (mph ? MPH : 1)) + (mph ? ' mph' : ' km/h'));
            const g = gearText(r);
            if (g) l1.push(g);
            if (typeof r.rpm === 'number') l1.push(Math.round(r.rpm) + ' rpm');
            if (typeof r.gLong === 'number' || typeof r.gLat === 'number') {
                const gt = Math.sqrt(Math.pow(r.gLong || 0, 2) + Math.pow(r.gLat || 0, 2));
                l2.push(gt.toFixed(2) + ' g');
            }
            if (typeof r.lat === 'number' && typeof r.lon === 'number') l2.push(latLon(r));
        }
        cues.push((s + 1) + '\n' + srtTime(s * 1000) + ' --> ' + srtTime(s * 1000 + 1000) + '\n' + l1.join('   ') + (l2.length ? '\n' + l2.join('   ') : '') + '\n');
    }
    return cues.join('\n');
}

module.exports = { Telemetry, csv, gpx, srt, GPS, steerDeg, gearText, MPH };
