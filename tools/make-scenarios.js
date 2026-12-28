#!/usr/bin/env node
/*
 * 시나리오 세 개(S1·S2·S3)와 시작 상태(scenario-seed.csv)를 만든다.
 * 결과 파일을 저장소에 함께 올린다. 실행할 때는 이 파일들만 읽으므로 누가 언제 돌려도 같은 주문이 같은 시각에 들어간다.
 *
 *   node tools/make-scenarios.js
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const map = JSON.parse(fs.readFileSync(path.join(root, 'map/warehouse-map-v1.json'), 'utf8'));

function random(seed) { // 고정된 난수열(mulberry32)
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pad = (n, w) => String(n).padStart(w, '0');
const sku = (n) => 'SKU-' + pad(n, 4);

/* ---------- 시작 상태: SKU 10종 × 상자 4개 = 토트 40개, 상자마다 20개 ---------- */
// SKU-0001~0004 는 A존, 0005~0007 은 B존, 0008~0010 은 C존. A존은 양방향 통로 03 에 많이 둔다(S2 가 이곳에 몰린다).
const storage = map.locations.filter((l) => l.type === 'STORAGE');
const pick = (zone, aisle, count, rand) => {
  const pool = storage.filter((l) => l.zone === zone && (aisle == null || l.aisle === aisle) && !l.used);
  const out = [];
  for (let i = 0; i < count; i++) { const l = pool.splice(Math.floor(rand() * pool.length), 1)[0]; l.used = true; out.push(l.code); }
  return out;
};
const rs = random(20270412);
const places = {
  A: [...pick('A', 3, 10, rs), ...pick('A', 1, 3, rs), ...pick('A', 2, 3, rs)],
  B: pick('B', null, 12, rs),
  C: [...pick('C', 8, 4, rs), ...pick('C', null, 8, rs)],
};
for (const z of Object.keys(places)) { const a = places[z]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rs() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } }
const zoneOf = (n) => (n <= 4 ? 'A' : n <= 7 ? 'B' : 'C');
const loadUnits = [];
const next = { A: 0, B: 0, C: 0 };
for (let s = 1; s <= 10; s++) for (let k = 0; k < 4; k++) {
  const z = zoneOf(s);
  loadUnits.push({ sku: sku(s), loadUnitId: 'TOTE-' + pad(loadUnits.length + 1, 4), type: 'TOTE', location: places[z][next[z]++], qty: 20 });
}
const csv = ['sku,loadUnitId,type,location,qty', ...loadUnits.map((u) => [u.sku, u.loadUnitId, u.type, u.location, u.qty].join(','))].join('\n') + '\n';
fs.writeFileSync(path.join(root, 'scenarios/scenario-seed.csv'), csv);

/* ---------- 주문 시각표 ---------- */
function orders(prefix, count, lengthSec, seed, pickSku, twoLineEvery, extraTwoLine) {
  const rand = random(seed), list = [];
  const gap = lengthSec / count;
  for (let i = 0; i < count; i++) {
    const at = Math.round((i * gap + rand() * gap * 0.8) * 10) / 10; // 평균 간격은 같고 조금씩 흔들린다
    const first = pickSku(rand), lines = [{ sku: sku(first), qty: 1 + Math.floor(rand() * 3) }];
    if ((twoLineEvery && i % twoLineEvery === twoLineEvery - 1) || i === extraTwoLine) {
      let second = pickSku(rand);
      while (second === first) second = pickSku(rand);
      lines.push({ sku: sku(second), qty: 1 + Math.floor(rand() * 3) });
    }
    list.push({ at, orderNo: prefix + '-' + pad(i + 1, 4), lines });
  }
  return list;
}
const anySku = (rand) => 1 + Math.floor(rand() * 10);
const zoneASku = (rand) => (rand() < 0.85 ? 1 + Math.floor(rand() * 4) : 5 + Math.floor(rand() * 6)); // 85% 가 A존 상품

const common = { mapId: map.mapId, lengthSec: 600, timeLimitSec: 900, confirmDelaySec: 5 };
const scenarios = [
  Object.assign({ id: 'S1', name: 'S1 기준', robots: 4, note: '고장 없음. 기본 구현과 비교하는 기준' }, common,
    { orders: orders('S1', 20, 600, 101, anySku, 3, 0), faults: [], notices: [] }),
  Object.assign({ id: 'S2', name: 'S2 밀집', robots: 8, note: 'A존 보관 로케이션에 주문이 몰린다. 좁은 통로에서 마주 보는 일이 잦다' }, common,
    { orders: orders('S2', 60, 600, 202, zoneASku, 3), faults: [], notices: [] }),
  Object.assign({ id: 'S3', name: 'S3 장애', robots: 6, note: '로봇 고장 세 번과 서버 재시작 안내' }, common,
    { orders: orders('S3', 40, 600, 303, anySku, 3),
      faults: [
        { at: 180, robot: 'AMR-02', type: 'offline', durationSec: 30 },
        { at: 300, robot: 'AMR-05', type: 'fatal', durationSec: 40 },
        { at: 420, robot: 'AMR-01', type: 'reboot' },
      ],
      notices: [{ at: 240, text: '지금 서버를 재시작하세요 (kill -9 뒤 다시 실행)' }] }),
];
for (const s of scenarios) {
  fs.writeFileSync(path.join(root, 'scenarios/' + s.id + '.json'), JSON.stringify(s, null, 1) + '\n');
  const lines = s.orders.reduce((n, o) => n + o.lines.length, 0);
  console.log(`${s.id}: 로봇 ${s.robots} · 주문 ${s.orders.length} · 라인 ${lines} · 마지막 주문 ${s.orders[s.orders.length - 1].at}초`);
}
console.log('scenario-seed.csv: 상자 ' + loadUnits.length + '개');
