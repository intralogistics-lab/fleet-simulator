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
const sources = (withDemo) => ['src/robot.js', 'src/fleet.js', withDemo ? 'src/demo-server.js' : null, 'src/mapview.js', 'src/view3d-host.js', 'src/scenario.js', 'src/app.js']
  .filter(Boolean).map(read).join('\n');
const mqtt = read('node_modules/mqtt/dist/mqtt.min.js');

// 3D 관제 화면: three.js 와 함께 문서 하나로 묶어 문자열로 넣는다. 관제 탭에서 3D 를 켤 때 iframe 으로 연다.
const view3dJs = require('esbuild').buildSync({
  entryPoints: [path.join(root, 'src/view3d/view.js')], bundle: true, format: 'iife', minify: true, write: false, target: 'es2020', legalComments: 'none',
}).outputFiles[0].text;
const view3d = read('src/view3d/index.html')
  .split('/*__CSS__*/').join(read('src/view3d/style.css'))
  .split('/*__BODY__*/').join(read('src/view3d/body.html'))
  .split('/*__JS__*/').join(inline(view3dJs));

// 시나리오 세 개와 시작 상태(데모에서 쓴다)
const seedRows = read('scenarios/scenario-seed.csv').trim().split('\n').slice(1).map((line) => {
  const [sku, loadUnitId, type, location, qty] = line.split(',');
  return { sku, loadUnitId, type, location, qty: +qty };
});
const scenarios = { list: ['S1', 'S2', 'S3'].map((id) => JSON.parse(read('scenarios/' + id + '.json'))), seed: seedRows };

/*
 * 두 파일을 만든다.
 *   simulator.html       수강생에게 주는 파일. 데모용 서버가 들어 있지 않다
 *   simulator-demo.html  서버 없이 보여 줄 때 쓰는 파일. 데모용 서버가 들어 있다(시작 재고도 함께)
 */
function build(file, withDemo) {
  const parts = {
    '/*__SCENARIOS__*/': inline(JSON.stringify(withDemo ? scenarios : { list: scenarios.list, seed: [] })),
    '/*__VIEW3D__*/': inline(JSON.stringify(view3d)),
    '/*__CSS__*/': read('src/style.css'),
    '/*__MQTT__*/': inline(mqtt),
    '/*__MAP__*/': inline(JSON.stringify(map)),
    '/*__JS__*/': inline(sources(withDemo)),
  };
  let html = read('src/index.html');
  for (const [mark, text] of Object.entries(parts)) {
    if (!html.includes(mark)) throw new Error(`index.html 에 ${mark} 자리가 없습니다`);
    html = html.split(mark).join(text);
  }
  fs.writeFileSync(path.join(root, file), html);
  console.log(`${file} ${(html.length / 1024).toFixed(0)} KB (지도 ${map.mapId})`);
}
build('simulator.html', false);
build('simulator-demo.html', true);
