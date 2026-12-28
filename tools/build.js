#!/usr/bin/env node
/*
 * src 의 파일과 지도, MQTT 라이브러리를 한 파일(simulator.html)로 묶는다.
 * 묶은 파일은 내려받아 더블클릭으로 열 수 있다.
 *
 *   npm install && npm run build
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const inline = (text) => text.replace(/<\/script/gi, '<\\/script');

const map = JSON.parse(read('map/warehouse-map-v1.json'));
const scripts = ['src/robot.js', 'src/fleet.js', 'src/demo-server.js', 'src/mapview.js', 'src/app.js'].map(read).join('\n');
const mqtt = read('node_modules/mqtt/dist/mqtt.min.js');

const parts = {
  '/*__CSS__*/': read('src/style.css'),
  '/*__MQTT__*/': inline(mqtt),
  '/*__MAP__*/': inline(JSON.stringify(map)),
  '/*__JS__*/': inline(scripts),
};
let html = read('src/index.html');
for (const [mark, text] of Object.entries(parts)) {
  if (!html.includes(mark)) throw new Error(`index.html 에 ${mark} 자리가 없습니다`);
  html = html.split(mark).join(text);
}
fs.writeFileSync(path.join(root, 'simulator.html'), html);
console.log(`simulator.html ${(html.length / 1024).toFixed(0)} KB (지도 ${map.mapId})`);
