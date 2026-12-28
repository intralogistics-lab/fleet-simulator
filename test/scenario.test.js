'use strict';
/* 시나리오 실행을 화면 없이 끝까지 돌려 본다. 서버 자리는 데모용 서버가 맡는다. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

require('../src/robot.js');
require('../src/fleet.js');
require('../src/demo-server.js');
require('../src/scenario.js');
const Sim = globalThis.Sim;
const root = path.join(__dirname, '..');
const map = JSON.parse(fs.readFileSync(path.join(root, 'map/warehouse-map-v1.json'), 'utf8'));
const scenario = (id) => JSON.parse(fs.readFileSync(path.join(root, 'scenarios', id + '.json'), 'utf8'));
const seed = fs.readFileSync(path.join(root, 'scenarios/scenario-seed.csv'), 'utf8').trim().split('\n').slice(1).map((line) => {
  const [sku, loadUnitId, type, location, qty] = line.split(',');
  return { sku, loadUnitId, type, location, qty: +qty };
});

async function run(id, opts) {
  opts = opts || {};
  const sc = scenario(id), broker = new Sim.LoopBroker();
  let clockMs = Date.parse('2027-05-20T10:00:00+09:00');
  const fleet = new Sim.Fleet(map, { team: 't01', robots: sc.robots, seed: 42, transport: { type: 'loop', broker }, now: () => new Date(clockMs) });
  const demo = new Sim.DemoServer(map, { conn: broker, team: 't01', seed: 42, loadUnits: seed, config: { orderIntervalSec: 0 }, now: () => new Date(clockMs),
    robots: fleet.robots.map((r) => r.serialNumber) });
  let down = false;
  const api = { token: '', calls: [], request(method, p, body) {
    this.calls.push(method + ' ' + p.split('?')[0]);
    return Promise.resolve(down ? { status: 0, body: { message: '서버 꺼짐' } } : demo.handle(method, p, body));
  } };
  const logs = [], notices = [];
  Sim.ScenarioRun.prototype.wait = (ms, fn) => fn(); // 시험에서는 기다리지 않는다
  const runner = new Sim.ScenarioRun({ scenario: sc, api, fleet, seed: 42, speed: opts.speed || 1, login: opts.login,
    runTag: opts.runTag, getFleetState: () => (down ? null : demo.fleetState()), now: () => new Date(clockMs), onLog: (t) => logs.push(t), onNotice: (t) => notices.push(t) });
  fleet.start();
  for (let i = 0; i < 30; i++) { fleet.tick(0.1); demo.tick(0.1); }
  const started = await runner.start();
  if (!started) return { runner, logs, api };
  const dt = 0.1;
  for (let i = 0; i < 40 * 60 / dt && runner.phase !== 'done' && runner.phase !== 'failed'; i++) {
    if (opts.outage) down = runner.t >= opts.outage[0] && runner.t < opts.outage[1];
    fleet.tick(dt); demo.tick(dt); runner.tick(dt);
    clockMs += dt * 1000;
    await null; await null;
  }
  for (let i = 0; i < 5; i++) await null;
  return { runner, logs, notices, api, demo, fleet };
}

test('S1: 주문 20건이 모두 결제·확정되고 리포트가 나온다', async () => {
  const { runner, logs } = await run('S1');
  assert.strictEqual(runner.phase, 'done', logs.slice(-5).join('\n'));
  const r = runner.report;
  assert.strictEqual(r.simulator.paymentsAccepted, 20);
  assert.strictEqual(r.simulator.lines, 27);
  assert.strictEqual(r.server.customerOrders.paid, 20);
  assert.strictEqual(r.server.customerOrders.picked, 20);
  assert.strictEqual(r.server.linesConfirmed, r.simulator.lines);
  assert.strictEqual(r.timeLimitHit, false);
  assert.deepStrictEqual(r.mismatches, []);
  assert.strictEqual(Sim.ScenarioRun.fileName(r), 'report-s1-demo.json');
});

test('같은 시나리오는 두 번 돌려도 같은 주문을 같은 시각에 넣는다', () => {
  const a = scenario('S1'), b = scenario('S1');
  assert.deepStrictEqual(a.orders, b.orders);
  assert.strictEqual(a.orders.length, 20);
  assert.strictEqual(scenario('S2').orders.length, 60);
  assert.strictEqual(scenario('S3').orders.length, 40);
});

test('등록되지 않은 로봇이 있으면 시작하지 않고 이름을 알려 준다', async () => {
  const sc = scenario('S1');
  const api = { request: () => Promise.resolve({ status: 200, body: { robots: [{ serialNumber: 'AMR-01' }, { serialNumber: 'AMR-03' }] } }) };
  const runner = new Sim.ScenarioRun({ scenario: sc, api });
  assert.strictEqual(await runner.start(), false);
  assert.strictEqual(runner.phase, 'failed');
  assert.match(runner.error, /AMR-02, AMR-04/);
});

test('로그인에 실패하면 시작하지 않는다', async () => {
  const api = { request: (m, p) => Promise.resolve(p === '/api/auth/login' ? { status: 401, body: {} } : { status: 200, body: {} }) };
  const runner = new Sim.ScenarioRun({ scenario: scenario('S1'), api, login: { email: 'op@team.com', password: 'x' } });
  assert.strictEqual(await runner.start(), false);
  assert.match(runner.error, /로그인 실패/);
});

test('주문을 다 넣기 전에는 로봇이 오래 쉬고 있어도 끝내지 않는다', async () => {
  const sc = { id: 'T', name: 'T', robots: 1, timeLimitSec: 900, confirmDelaySec: 5, orders: [
    { at: 1, orderNo: 'T-1', lines: [{ sku: 'SKU-0001', qty: 1 }] }, { at: 120, orderNo: 'T-2', lines: [{ sku: 'SKU-0001', qty: 1 }] }] };
  let ready = [];
  const api = { request(method, p) {
    if (p === '/api/fleet/state') return Promise.resolve({ status: 200, body: { robots: [{ serialNumber: 'AMR-01' }] } });
    if (p.startsWith('/api/metrics')) return Promise.resolve({ status: 200, body: { customerOrders: { paid: 2, picked: 2 }, linesConfirmed: 2 } });
    return Promise.resolve({ status: 200, body: {} });
  } };
  const runner = new Sim.ScenarioRun({ scenario: sc, api, getFleetState: () => ({ orders: [], stations: [{ code: 'ST-01', ready }] }) });
  await runner.start();
  for (let i = 0; i < 1300 && runner.phase === 'running'; i++) {
    if (i === 30) ready = [{ pickTaskId: 'PT-1', loadUnitId: 'TOTE-0001', sku: 'SKU-0001', qty: 1 }];
    if (i === 150) ready = [];
    runner.tick(0.1); await null; await null;
  }
  assert.strictEqual(runner.phase, 'running', '두 번째 주문의 확정이 없으므로 아직 끝나면 안 된다');
  assert.ok(runner.t > 125);
  assert.strictEqual(runner.count.paymentsAccepted, 2);
});

test('준비 중에 중지하면 다시 살아나지 않는다', async () => {
  let release;
  const api = { request: () => new Promise((resolve) => { release = () => resolve({ status: 200, body: { robots: [1, 2, 3, 4].map((n) => ({ serialNumber: 'AMR-0' + n })) } }); }) };
  const runner = new Sim.ScenarioRun({ scenario: scenario('S1'), api });
  const started = runner.start();
  await null; await null; // 로봇 등록 확인 요청이 나간 뒤
  runner.stop();
  release();
  assert.strictEqual(await started, false);
  assert.strictEqual(runner.phase, 'failed');
});

test('같은 서버에 다시 돌려도 주문 번호가 겹치지 않는다', () => {
  const a = new Sim.ScenarioRun({ scenario: scenario('S1'), api: {}, runTag: '0520100000' });
  const b = new Sim.ScenarioRun({ scenario: scenario('S1'), api: {}, runTag: '0520103000' });
  assert.strictEqual(a.orders[0].orderNo, 'S1-0001-0520100000');
  assert.notStrictEqual(a.orders[0].orderNo, b.orders[0].orderNo);
});

test('끝에서 지표를 읽지 못하면 다시 읽는다', async () => {
  let metricsCalls = 0;
  const sc = { id: 'T', name: 'T', robots: 1, timeLimitSec: 5, confirmDelaySec: 5, orders: [{ at: 0, orderNo: 'T-1', lines: [{ sku: 'SKU-0001', qty: 1 }] }] };
  const api = { request(method, p) {
    if (p === '/api/fleet/state') return Promise.resolve({ status: 200, body: { robots: [{ serialNumber: 'AMR-01' }] } });
    if (p.startsWith('/api/metrics')) return Promise.resolve(++metricsCalls < 3 ? { status: 0, body: {} } : { status: 200, body: { customerOrders: { paid: 1, picked: 0 }, linesConfirmed: 0 } });
    return Promise.resolve({ status: 200, body: {} });
  } };
  const runner = new Sim.ScenarioRun({ scenario: sc, api, getFleetState: () => null });
  runner.wait = (ms, fn) => fn();
  await runner.start();
  for (let i = 0; i < 100 && runner.phase === 'running'; i++) { runner.tick(0.1); await null; }
  for (let i = 0; i < 20; i++) await null;
  assert.strictEqual(runner.phase, 'done');
  assert.strictEqual(metricsCalls, 3);
  assert.strictEqual(runner.report.timeLimitHit, true);
  assert.deepStrictEqual(runner.report.server.customerOrders, { paid: 1, picked: 0 });
});

test('S3: 고장 세 번을 넣고 재시작 안내를 띄운 뒤 끝까지 간다', async () => {
  const { runner, logs, notices } = await run('S3');
  assert.strictEqual(runner.phase, 'done', logs.slice(-5).join('\n'));
  assert.strictEqual(runner.report.simulator.faultsInjected, 3);
  assert.strictEqual(notices.length, 1);
  assert.match(notices[0], /서버를 재시작/);
  assert.strictEqual(runner.report.simulator.paymentsAccepted, 40);
});

test('서버가 30초 죽어 있어도 주문을 잃지 않고 다시 보낸다', async () => {
  const { runner, logs } = await run('S1', { outage: [120, 150] });
  assert.strictEqual(runner.phase, 'done', logs.slice(-5).join('\n'));
  assert.ok(runner.report.simulator.retries > 0);
  assert.strictEqual(runner.report.simulator.paymentsAccepted, 20);
  assert.strictEqual(runner.report.server.customerOrders.paid, 20);
});
