'use strict';
/**
 * make_icon.js [out.png] - the app's 140x140 tile: a camera with its lens and a red recording dot, in the kit's
 * icon style (white line art on transparent, one accent). Draws with the vendored kit canvas.
 *
 *   node tools/dashcam/make_icon.js apps/dashcam/icon.png
 */
const fs = require('fs');
const path = require('path');
const { Canvas } = require(path.join(__dirname, '..', '..', 'kit', 'runtime', 'canvas'));

const W = '#ffffff', A = '#ef2b2d';
const out = process.argv[2] || path.join(__dirname, '..', '..', 'apps', 'dashcam', 'icon.png');
const c = new Canvas(140, 140);

// the body, as an outline
c.strokeRoundRect(18, 44, 104, 66, 14, 7, W);
// the mount on top
c.roundRect(46, 32, 34, 14, 5, W);
// the lens: a ring and its glass
c.arc(64, 77, 17, 25, 0, 360, W);
c.circle(64, 77, 9, W);
// recording
c.circle(104, 30, 11, A);
fs.writeFileSync(out, c.png(9));
console.log('icon: ' + out);
