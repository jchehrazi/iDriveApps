'use strict';
/**
 * make_icon.js [out.png] - the app's 140x140 tile: a headlight with its beam lines, all lit at once, in the kit's
 * icon style (white line art on transparent, one accent). Draws with the vendored kit canvas (kit/runtime/canvas.js).
 *
 *   node tools/exterior_lights/make_icon.js apps/exterior_lights/icon.png
 */
const fs = require('fs');
const path = require('path');
const { Canvas } = require(path.join(__dirname, '..', '..', 'kit', 'runtime', 'canvas'));

const W = '#ffffff', A = '#ffb000';
const out = process.argv[2] || path.join(__dirname, '..', '..', 'apps', 'exterior_lights', 'icon.png');
const c = new Canvas(140, 140);

// the lamp: a D-shaped headlight body, its flat side to the right
c.arc(58, 70, 24, 32, 180, 360, W);
c.fillRect(54, 38, 8, 64, W);
// the lit LED inside it
c.circle(45, 70, 10, A);
// beam lines, all of them at once
[[-26, 0], [-13, 0], [0, 0], [13, 0], [26, 0]].forEach(([dy], i) => {
    c.roundRect(72, 66 + dy - 3, 50 - Math.abs(dy) * 0.4, 6, 3, i === 2 ? A : W);
});
// the ground line: offroad
c.fillRect(18, 116, 104, 5, W);
fs.writeFileSync(out, c.png(9));
console.log('icon: ' + out);
