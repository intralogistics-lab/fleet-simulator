'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { World, Robot } = require('../src/robot.js');
const { Fleet, LoopBroker } = require('../src/fleet.js');

const map = JSON.parse(fs.readFileSync(path.join(__dirname, '../map/warehouse-map-v1.json'), 'utf8'));
const loc = Object.fromEntries(map.locations.map((l) => [l.code, l.nodeId]));
const out = {};
map.edges.forEach((e) => (out[e.startNodeId] = out[e.startNodeId] || []).push(e.endNodeId));

function route(from, to) {
  const prev = { [from]: null };
  const queue = [from];
  while (queue.length) {
    const cur = queue.shift();
    if (cur === to) break;
    for (const next of out[cur] || []) if (!(next in prev)) { prev[next] = cur; queue.push(next); }
  }
  const p = [];
  for (let c = to; c; c = prev[c]) p.unshift(c);
  return p;
}

/** path: 노드 ID 열, actions: { 노드 위치(index): [액션] }, released: 허가할 노드 수(없으면 전부) */
function order(orderId, pathNodes, { actions = {}, released = pathNodes.length, orderUpdateId = 0 } = {}) {
  return {
    headerId: 1, timestamp: new Date().toISOString(), version: '3.0.0', manufacturer: 't01', serialNumber: 'AMR-01',
    orderId, orderUpdateId,
    nodes: pathNodes.map((nodeId, i) => ({ nodeId, sequenceId: i * 2, released: i < released, actions: actions[i] || [] })),
    edges: pathNodes.slice(1).map((nodeId, i) => ({
      edgeId: `E-${pathNodes[i].slice(2)}-${nodeId.slice(2)}`, sequenceId: i * 2 + 1, released: i + 1 < released,
      startNodeId: pathNodes[i], endNodeId: nodeId,
    })),
  };
}
const pick = (orderId, loadId) => ({ actionId: `${orderId}-pick`, actionType: 'pick', blockingType: 'HARD', actionParameters: [{ key: 'loadId', value: loadId }, { key: 'loadType', value: 'TOTE' }] });
const drop = (orderId, loadId) => ({ actionId: `${orderId}-drop`, actionType: 'drop', blockingType: 'HARD', actionParameters: [{ key: 'loadId', value: loadId }, { key: 'loadType', value: 'TOTE' }] });
const instant = (actionId, actionType, params = []) => ({ actions: [{ actionId, actionType, blockingType: 'HARD', actionParameters: params }] });

function setup(start = 'PP-01', extra = {}) {
  const world = new World(map);
  const states = [];
  const robot = new Robot(world, { serialNumber: 'AMR-01', manufacturer: 't01', startNodeId: loc[start], onState: (s) => states.push(s), ...extra });
  return { world, robot, states };
}
function run(robot, seconds, step = 0.1) {
  for (let t = 0; t < seconds - 1e-9; t += step) robot.tick(step);
}
const errorTypes = (robot) => robot.errors.map((e) => e.errorType);

test('허가된 노드까지만 가고 허가 끝에서 멈춘다', () => {
  const { robot } = setup();
  const p = route(loc['PP-01'], loc['A-01-05']);
  assert.equal(robot.handleOrder(order('TO-1', p, { released: 3 })), true);
  run(robot, 10);
  assert.equal(robot.nodeId, p[2]);
  assert.equal(robot.lastNodeSequenceId, 4);
  assert.equal(robot.driving, false);
  assert.equal(robot.waitingRelease, true);
  assert.equal(robot.hasActiveOrder(), true);
});

test('속도는 2노드/초, 노드 하나에 배터리 0.1%', () => {
  const { robot } = setup('PP-01', { stateOfCharge: 80 });
  const p = route(loc['PP-01'], loc['A-01-05']);
  robot.handleOrder(order('TO-1', p));
  run(robot, 1);
  assert.equal(robot.nodeId, p[2]);
  run(robot, 5);
  assert.equal(robot.nodeId, p[p.length - 1]);
  assert.ok(Math.abs(robot.soc - (80 - 0.1 * (p.length - 1))) < 1e-6);
});

test('허가를 늘린 갱신을 받아도 현재 위치를 첫 노드로 되돌리지 않는다', () => {
  const { robot } = setup();
  const p = route(loc['PP-01'], loc['A-01-05']);
  robot.handleOrder(order('TO-1', p, { released: 3 }));
  run(robot, 3);
  assert.equal(robot.handleOrder(order('TO-1', p, { released: 5, orderUpdateId: 1 })), true);
  assert.equal(robot.nodeId, p[2]);
  run(robot, 3);
  assert.equal(robot.nodeId, p[4]);
  assert.equal(robot.orderUpdateId, 1);
});

test('작은 orderUpdateId 와 같은 내용의 재전송은 무시, 같은 번호에 다른 내용은 거부', () => {
  const { robot } = setup();
  const p = route(loc['PP-01'], loc['A-01-05']);
  robot.handleOrder(order('TO-1', p, { released: 3, orderUpdateId: 1 }));
  assert.equal(robot.handleOrder(order('TO-1', p, { released: 5, orderUpdateId: 0 })), false);
  assert.equal(robot.handleOrder(order('TO-1', p, { released: 3, orderUpdateId: 1 })), false);
  assert.deepEqual(errorTypes(robot), []);
  assert.equal(robot.handleOrder(order('TO-1', p, { released: 4, orderUpdateId: 1 })), false);
  assert.deepEqual(errorTypes(robot), ['SAME_ORDER_UPDATE_ID']);
  assert.equal(robot.errors[0].errorLevel, 'WARNING');
});

test('첫 노드가 현재 위치와 다르면 START_NODE_OUT_OF_RANGE', () => {
  const { robot } = setup();
  const p = route(loc['PP-02'], loc['A-01-05']);
  assert.equal(robot.handleOrder(order('TO-1', p)), false);
  assert.deepEqual(errorTypes(robot), ['START_NODE_OUT_OF_RANGE']);
  assert.equal(robot.orderId, '');
});

test('다른 오더가 진행 중이면 OTHER_ORDER_ACTIVE, 끝난 뒤에는 새 오더를 받는다', () => {
  const { robot } = setup();
  const p = route(loc['PP-01'], loc['A-01-05']);
  robot.handleOrder(order('TO-1', p));
  run(robot, 1);
  assert.equal(robot.handleOrder(order('TO-2', [robot.nodeId])), false);
  assert.deepEqual(errorTypes(robot), ['OTHER_ORDER_ACTIVE']);
  run(robot, 10);
  assert.equal(robot.orderId, 'TO-1'); // 끝나도 orderId 는 남는다
  assert.equal(robot.hasActiveOrder(), false);
  assert.equal(robot.handleOrder(order('TO-2', route(robot.nodeId, loc['ST-01']))), true);
  assert.deepEqual(errorTypes(robot), []);
});

test('지도에 없는 엣지를 지나는 오더는 받지 않는다', () => {
  const { robot } = setup();
  assert.equal(robot.handleOrder(order('TO-1', [loc['PP-01'], loc['A-01-05']])), false);
  assert.deepEqual(errorTypes(robot), ['VALIDATION_ERROR']);
});

test('pick 2초 → loads 에 실림, drop 2초 → 내림. 액션은 WAITING → RUNNING → FINISHED', () => {
  const { robot, states } = setup();
  const toStorage = route(loc['PP-01'], loc['A-01-05']);
  const toStation = route(loc['A-01-05'], loc['ST-01']);
  const p = toStorage.concat(toStation.slice(1));
  const o = order('TO-1', p, { actions: { [toStorage.length - 1]: [pick('TO-1', 'TOTE-0001')], [p.length - 1]: [drop('TO-1', 'TOTE-0001')] } });
  robot.handleOrder(o);
  assert.deepEqual(robot.actionStates.map((a) => a.actionStatus), ['WAITING', 'WAITING']);
  run(robot, (toStorage.length - 1) / 2 + 1);
  assert.equal(robot.nodeId, loc['A-01-05']);
  assert.equal(robot.actionStates[0].actionStatus, 'RUNNING');
  assert.equal(robot.driving, false);
  run(robot, 1.2);
  assert.equal(robot.actionStates[0].actionStatus, 'FINISHED');
  assert.deepEqual(robot.loads, [{ loadId: 'TOTE-0001', loadType: 'TOTE' }]);
  run(robot, 60);
  assert.equal(robot.nodeId, loc['ST-01']);
  assert.deepEqual(robot.loads, []);
  assert.equal(robot.hasActiveOrder(), false);
  const last = states[states.length - 1];
  assert.equal(last.orderId, 'TO-1');
  assert.equal(last.lastNodeSequenceId, (p.length - 1) * 2);
  assert.deepEqual(last.actionStates.map((a) => a.actionStatus), ['FINISHED', 'FINISHED']);
});

test('상자를 실은 채 drop 만 있는 오더, 노드가 하나뿐인 오더를 수행한다', () => {
  const { robot } = setup('A-01-05');
  robot.loads.push({ loadId: 'TOTE-0001', loadType: 'TOTE' });
  assert.equal(robot.handleOrder(order('TO-1', [loc['A-01-05']], { actions: { 0: [drop('TO-1', 'TOTE-0001')] } })), true);
  run(robot, 3);
  assert.deepEqual(robot.loads, []);
  assert.equal(robot.actionStates[0].actionStatus, 'FINISHED');
  assert.equal(robot.hasActiveOrder(), false);
});

test('다음 노드에 다른 로봇이 있으면 들어가지 않는다(BLOCKED, driving false)', () => {
  const { world, robot } = setup();
  const p = route(loc['PP-01'], loc['A-01-05']);
  const other = new Robot(world, { serialNumber: 'AMR-02', manufacturer: 't01', startNodeId: p[2] });
  robot.handleOrder(order('TO-1', p));
  run(robot, 5);
  assert.equal(robot.nodeId, p[1]);
  assert.equal(robot.driving, false);
  assert.equal(robot.blockedBy, 'AMR-02');
  assert.equal(robot.summary(), 'BLOCKED');
  delete world.occupied[other.nodeId];
  run(robot, 5);
  assert.equal(robot.nodeId, p[p.length - 1]);
});

test('startPause 는 정지(paused true, driving false), stopPause 는 재개. 같은 actionId 는 한 번만', () => {
  const { robot } = setup();
  const p = route(loc['PP-01'], loc['A-01-05']);
  robot.handleOrder(order('TO-1', p));
  run(robot, 1);
  robot.handleInstantActions(instant('pause-1', 'startPause'));
  run(robot, 3);
  const at = robot.nodeId;
  assert.equal(robot.paused, true);
  assert.equal(robot.driving, false);
  assert.notEqual(at, p[p.length - 1]);
  robot.handleInstantActions(instant('resume-1', 'stopPause'));
  robot.handleInstantActions(instant('pause-1', 'startPause')); // 재전송
  assert.equal(robot.paused, false);
  run(robot, 5);
  assert.equal(robot.nodeId, p[p.length - 1]);
  assert.deepEqual(robot.instantActionStates.map((a) => [a.actionId, a.actionStatus]), [['pause-1', 'FINISHED'], ['resume-1', 'FINISHED']]);
});

test('cancelOrder: 멈추고 orderId 를 비운다. 실린 상자는 남는다', () => {
  const { robot, states } = setup();
  const toStorage = route(loc['PP-01'], loc['A-01-05']);
  const p = toStorage.concat(route(loc['A-01-05'], loc['ST-01']).slice(1));
  robot.handleOrder(order('TO-1', p, { actions: { [toStorage.length - 1]: [pick('TO-1', 'TOTE-0001')], [p.length - 1]: [drop('TO-1', 'TOTE-0001')] } }));
  run(robot, (toStorage.length - 1) / 2 + 1); // pick 실행 중
  robot.handleInstantActions(instant('TO-1-cancel', 'cancelOrder', [{ key: 'orderId', value: 'TO-1' }]));
  assert.equal(robot.instantActionStates[0].actionStatus, 'RUNNING');
  run(robot, 3);
  assert.equal(robot.orderId, '');
  assert.equal(robot.nodeId, loc['A-01-05']);
  assert.deepEqual(robot.loads.map((l) => l.loadId), ['TOTE-0001']);
  assert.equal(robot.instantActionStates[0].actionStatus, 'FINISHED');
  // 끝난 pick 을 먼저 보고한 뒤 오더를 비웠는가
  const reported = states.find((s) => s.orderId === 'TO-1' && s.actionStates[0].actionStatus === 'FINISHED');
  assert.ok(reported);
});

test('갖고 있지 않은 오더의 cancelOrder 도 FINISHED', () => {
  const { robot } = setup();
  robot.handleInstantActions(instant('TO-9-cancel', 'cancelOrder', [{ key: 'orderId', value: 'TO-9' }]));
  assert.equal(robot.instantActionStates[0].actionStatus, 'FINISHED');
});

test('FATAL: 멈추고 실행 중 액션은 FAILED. loads 는 남고, 복구하면 오류가 비워진다', () => {
  const { robot } = setup('A-01-05');
  robot.loads.push({ loadId: 'TOTE-0001', loadType: 'TOTE' });
  robot.handleOrder(order('TO-1', route(loc['A-01-05'], loc['ST-01']), { actions: { 0: [drop('TO-1', 'TOTE-0001')] } }));
  run(robot, 0.5);
  robot.injectFatal();
  run(robot, 5);
  assert.equal(robot.nodeId, loc['A-01-05']);
  assert.equal(robot.actionStates[0].actionStatus, 'FAILED');
  assert.equal(robot.errors[0].errorLevel, 'FATAL');
  assert.deepEqual(robot.loads.map((l) => l.loadId), ['TOTE-0001']);
  assert.equal(robot.summary(), 'ERROR');
  robot.recover();
  assert.deepEqual(robot.errors, []);
});

test('재부팅: 오더를 잃고 orderId 가 빈다. 상자는 남고 headerId 는 0부터', () => {
  const { robot, states } = setup();
  robot.loads.push({ loadId: 'TOTE-0001', loadType: 'TOTE' });
  robot.handleOrder(order('TO-1', route(loc['PP-01'], loc['A-01-05'])));
  run(robot, 1.2);
  robot.reboot();
  run(robot, 0.1);
  const s = states[states.length - 1];
  assert.equal(s.orderId, '');
  assert.equal(s.headerId, 0);
  assert.deepEqual(s.loads.map((l) => l.loadId), ['TOTE-0001']);
  assert.equal(robot.buildConnection('ONLINE').headerId, 0);
});

test('충전: 충전소에서 startCharging → 초당 2%, 새 오더로 떠나면 충전 종료', () => {
  const { robot } = setup('CH-01', { stateOfCharge: 50 });
  robot.handleOrder(order('TO-1', [loc['CH-01']], { actions: { 0: [{ actionId: 'TO-1-charge', actionType: 'startCharging', blockingType: 'HARD' }] } }));
  run(robot, 10);
  assert.equal(robot.charging, true);
  assert.ok(robot.soc > 68 && robot.soc <= 70.1);
  assert.equal(robot.summary(), 'CHARGING');
  robot.handleOrder(order('TO-2', route(loc['CH-01'], loc['PP-04'])));
  run(robot, 3);
  assert.equal(robot.charging, false);
});

test('충전소가 아닌 곳의 startCharging 은 FAILED', () => {
  const { robot } = setup('PP-01');
  robot.handleOrder(order('TO-1', [loc['PP-01']], { actions: { 0: [{ actionId: 'c', actionType: 'startCharging' }] } }));
  run(robot, 1);
  assert.equal(robot.actionStates[0].actionStatus, 'FAILED');
});

test('state 는 1초마다 + 변화가 있을 때, 필드는 축소 프로파일 그대로', () => {
  const { robot, states } = setup();
  run(robot, 3.05);
  assert.ok(states.length >= 3 && states.length <= 5);
  const s = states[states.length - 1];
  assert.deepEqual(Object.keys(s), ['headerId', 'timestamp', 'version', 'manufacturer', 'serialNumber', 'orderId', 'orderUpdateId',
    'lastNodeId', 'lastNodeSequenceId', 'driving', 'paused', 'operatingMode', 'nodeStates', 'edgeStates', 'actionStates',
    'instantActionStates', 'powerSupply', 'errors', 'loads', 'mobileRobotPosition']);
  assert.equal(s.version, '3.0.0');
  assert.equal(s.operatingMode, 'AUTOMATIC');
  assert.equal(s.mobileRobotPosition.mapId, 'sparta-fc-v1');
  assert.equal(s.mobileRobotPosition.localized, true);
  assert.ok(states.every((x, i) => i === 0 || x.headerId === states[i - 1].headerId + 1));
});

test('플릿: PP-01 부터 서고, 같은 시드면 같은 배터리, 연결·유언·재부팅 메시지', async () => {
  const broker = new LoopBroker();
  const seen = [];
  broker.subscribe('uagv/v3/t01/+/connection', (topic, text) => seen.push([topic.split('/')[3], JSON.parse(text).connectionState]));
  const make = () => new Fleet(map, { team: 't01', robots: 3, seed: 7, transport: { type: 'loop', broker: new LoopBroker() } });
  assert.deepEqual(make().robots.map((r) => r.soc), make().robots.map((r) => r.soc));
  const fleet = new Fleet(map, { team: 't01', robots: 3, seed: 7, transport: { type: 'loop', broker } });
  assert.deepEqual(fleet.robots.map((r) => r.nodeId), [loc['PP-01'], loc['PP-02'], loc['PP-03']]);
  assert.ok(fleet.robots.every((r) => r.soc >= 60 && r.soc <= 100));
  fleet.start();
  fleet.setOffline('AMR-02', true);
  fleet.reboot('AMR-01');
  fleet.stop();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(seen, [['AMR-01', 'ONLINE'], ['AMR-02', 'ONLINE'], ['AMR-03', 'ONLINE'],
    ['AMR-02', 'CONNECTION_BROKEN'], ['AMR-01', 'ONLINE'], ['AMR-01', 'OFFLINE'], ['AMR-03', 'OFFLINE']]);
});
