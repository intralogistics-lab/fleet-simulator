/*
 * 데모용 작은 관제 서버.
 * 수강생 서버가 없어도 시뮬레이터가 어떻게 움직이는지 볼 수 있게, 화면이 읽는 계약(FleetState·조작 API)을
 * 메모리 안에서 흉내 낸다. 저장소·인증·동시성 처리·복구가 없으므로 과제의 답이 아니다.
 */
(function (root) {
  'use strict';
  var Sim = root.Sim || {};
  if (typeof require !== 'undefined' && !Sim.random) Sim = Object.assign({}, require('./robot.js'), require('./fleet.js'));

  var ACTIVE = ['ASSIGNED', 'IN_PROGRESS', 'CANCELLING', 'UNKNOWN'];
  function pad(n, w) { return String(n).padStart(w, '0'); }

  function DemoServer(map, opts) {
    var self = this;
    this.map = map;
    this.conn = opts.conn;
    this.team = opts.team;
    this.cfg = Object.assign({
      orderIntervalSec: 12, autoConfirmSec: 0,
      releaseAheadNodes: 0,  // 0 = 경로 전부 허가. 1 이상이면 그만큼씩 나눠 허가한다
      releaseOnLoop: false,  // true 면 허가를 1초 루프에서만 늘린다(false 면 state 를 받을 때마다)
      batteryCritical: 20, batteryGood: 90, offlineSec: 3, resendSec: 5, parkAfterIdleSec: 5, blockedAlarmSec: 30,
      loadUnits: 40, avoidHeadOn: true,
    }, opts.config || {});
    this.rand = Sim.random(opts.seed == null ? 1 : opts.seed);
    this.now = 0;
    this.headerId = 0;
    this.seq = { order: 0, task: 0, alarm: 0 };
    this.fleetPaused = false;
    this.orders = [];
    this.tasks = [];
    this.alarms = [];
    this.robots = {};
    this.sinceOrder = 0;
    this.sinceLoop = 0;

    this.nodes = {};
    this.out = {};
    map.nodes.forEach(function (n) { self.nodes[n.nodeId] = n.nodePosition; self.out[n.nodeId] = []; });
    this.loc = {};
    var aisleOf = {};
    map.locations.forEach(function (l) { self.loc[l.code] = l; if (l.type === 'STORAGE') aisleOf[l.nodeId] = l.aisle; });
    var pairs = {};
    map.edges.forEach(function (e) { pairs[e.startNodeId + '>' + e.endNodeId] = true; });
    map.edges.forEach(function (e) {
      // 데모는 교착 처리를 하지 않으므로 양방향 통로를 한 방향으로만 쓴다(홀수 통로는 위로, 짝수 통로는 아래로)
      var aisle = aisleOf[e.startNodeId] || aisleOf[e.endNodeId];
      if (self.cfg.avoidHeadOn && aisle && pairs[e.endNodeId + '>' + e.startNodeId]) {
        var down = self.nodes[e.endNodeId].y > self.nodes[e.startNodeId].y;
        if (down !== (aisle % 2 === 0)) return;
      }
      self.out[e.startNodeId].push(e.endNodeId);
    });
    this.byType = function (type) {
      return map.locations.filter(function (l) { return l.type === type; }).sort(function (a, b) { return a.code < b.code ? -1 : 1; });
    };
    this.distCache = {};

    // 상자: SKU 10종 × 4개를 보관 칸에 흩어 놓는다
    var storage = this.byType('STORAGE').slice();
    for (var i = storage.length - 1; i > 0; i--) {
      var j = Math.floor(this.rand() * (i + 1)), tmp = storage[i];
      storage[i] = storage[j]; storage[j] = tmp;
    }
    this.loadUnits = [];
    if (opts.loadUnits) { // 시나리오의 시작 상태를 그대로 쓴다
      opts.loadUnits.forEach(function (u) { self.loadUnits.push({ id: u.loadUnitId, sku: u.sku, qty: u.qty, location: u.location, robot: null, home: u.location }); });
    } else for (var k = 0; k < this.cfg.loadUnits; k++) {
      this.loadUnits.push({ id: 'TOTE-' + pad(k + 1, 4), sku: 'SKU-' + pad((k % 10) + 1, 4), qty: 20, location: storage[k].code, robot: null, home: storage[k].code });
    }
    this.wall = opts.now ? function () { return opts.now().getTime(); } : Date.now;
    this.customerOrders = [];   // 시나리오가 넣은 주문
    this.waitingLines = [];     // 상자가 비기를 기다리는 주문 라인
    this.stats = { created: 0, completed: 0, failed: 0, cancelled: 0, waitSum: 0, waitCount: 0, busySec: 0, robotSec: 0 };

    (opts.robots || []).forEach(function (serial) {
      self.robots[serial] = { serial: serial, connection: null, state: null, lastSeen: -1e9, lastHeaderId: -1, idleSince: 0, blockedSince: null, excluded: false };
    });
    this.conn.subscribe('uagv/v3/' + this.team + '/+/state', function (topic, text) { self.onState(topic.split('/')[3], JSON.parse(text)); });
    this.conn.subscribe('uagv/v3/' + this.team + '/+/connection', function (topic, text) { self.onConnection(topic.split('/')[3], JSON.parse(text)); });
  }
  var P = DemoServer.prototype;

  /* ---------- 경로 ---------- */
  P.distancesFrom = function (from) {
    if (this.distCache[from]) return this.distCache[from];
    var dist = {}, prev = {}, queue = [from];
    dist[from] = 0; prev[from] = null;
    while (queue.length) {
      var cur = queue.shift(), nexts = this.out[cur];
      for (var i = 0; i < nexts.length; i++) if (!(nexts[i] in dist)) { dist[nexts[i]] = dist[cur] + 1; prev[nexts[i]] = cur; queue.push(nexts[i]); }
    }
    return (this.distCache[from] = { dist: dist, prev: prev });
  };
  P.route = function (from, to) {
    var r = this.distancesFrom(from);
    if (!(to in r.dist)) return null;
    var path = [];
    for (var c = to; c; c = r.prev[c]) path.unshift(c);
    return path;
  };
  P.distance = function (from, to) { var d = this.distancesFrom(from).dist[to]; return d == null ? Infinity : d; };

  /* ---------- 로봇 보고 ---------- */
  P.onConnection = function (serial, msg) {
    var r = this.robots[serial];
    if (!r) return;
    r.connection = msg.connectionState;
    if (msg.connectionState === 'ONLINE') {
      r.lastHeaderId = -1; // 재부팅이면 번호가 0부터 다시 온다
      if (this.fleetPaused) this.instant(serial, 'startPause', 'pause-' + this.now);
    }
  };

  P.onState = function (serial, s) {
    var r = this.robots[serial];
    if (!r || s.headerId <= r.lastHeaderId) return;
    r.lastHeaderId = s.headerId;
    r.state = s;
    r.lastSeen = this.now;
    var order = this.activeOrder(serial);
    if (!order) return;

    if (s.orderId !== order.id) { // 로봇이 내 오더를 보고하지 않음
      if (order.state === 'CANCELLING') this.close(order, 'CANCELLED');
      else if (order.state === 'UNKNOWN' || order.state === 'IN_PROGRESS') this.fail(order, '로봇이 오더를 잃었습니다');
      return;
    }
    order.seen = true;
    var started = s.driving || s.lastNodeSequenceId > 0 || s.actionStates.some(function (a) { return a.actionStatus === 'RUNNING' || a.actionStatus === 'FINISHED'; });
    if (order.state === 'UNKNOWN' || (order.state === 'ASSIGNED' && started)) order.state = 'IN_PROGRESS';

    var self = this, failed = false;
    s.actionStates.forEach(function (a) {
      if (a.actionStatus === 'FAILED') failed = true;
      if (a.actionStatus !== 'FINISHED' || order.applied[a.actionId]) return;
      order.applied[a.actionId] = true;
      var lu = self.loadUnit(order.loadUnitId);
      if (a.actionType === 'pick' && lu) { lu.location = null; lu.robot = serial; }
      if (a.actionType === 'drop' && lu) {
        lu.robot = null; lu.location = order.to;
        var task = self.task(order.pickTaskId);
        if (order.type === 'PICK' && task && task.status === 'WAITING') { task.status = 'READY'; task.readyAt = self.now; }
      }
    });
    if (failed || s.errors.some(function (e) { return e.errorLevel !== 'WARNING'; })) {
      if (order.state !== 'CANCELLING') { this.fail(order, serial + ' 오류로 오더 ' + order.id + ' 실패'); this.instant(serial, 'cancelOrder', order.id + '-cancel', order.id); }
      return;
    }
    var done = order.actionIds.every(function (id) { return order.applied[id]; });
    if (done && s.lastNodeSequenceId === order.lastSequenceId && (order.state === 'IN_PROGRESS' || order.state === 'CANCELLING')) {
      this.close(order, 'COMPLETED');
      return;
    }
    if (order.state === 'CANCELLING') {
      var c = s.instantActionStates.filter(function (a) { return a.actionId === order.id + '-cancel'; })[0];
      if (!c) this.instant(serial, 'cancelOrder', order.id + '-cancel', order.id);
    } else if (this.cfg.releaseAheadNodes > 0 && !this.cfg.releaseOnLoop) this.extendRelease(order, s);
  };

  /* ---------- 오더 ---------- */
  P.activeOrder = function (serial) {
    for (var i = 0; i < this.orders.length; i++) if (this.orders[i].robot === serial && ACTIVE.indexOf(this.orders[i].state) >= 0) return this.orders[i];
    return null;
  };
  P.loadUnit = function (id) { for (var i = 0; i < this.loadUnits.length; i++) if (this.loadUnits[i].id === id) return this.loadUnits[i]; return null; };
  P.task = function (id) { for (var i = 0; i < this.tasks.length; i++) if (this.tasks[i].id === id) return this.tasks[i]; return null; };
  P.order = function (id) { for (var i = 0; i < this.orders.length; i++) if (this.orders[i].id === id) return this.orders[i]; return null; };

  P.createOrder = function (type, from, to, loadUnitId, pickTaskId, robot) {
    var o = { id: 'TO-' + pad(++this.seq.order, 4), type: type, state: 'RELEASED', robot: robot || null, onlyFor: robot || null, from: from, to: to,
      loadUnitId: loadUnitId || null, pickTaskId: pickTaskId || null, path: [], applied: {}, actionIds: [], releasedAt: this.now, resend: 0 };
    this.orders.push(o);
    this.stats.created++;
    return o;
  };

  P.close = function (order, state) {
    order.state = state;
    order.closedAt = this.now;
    if (state === 'COMPLETED') this.stats.completed++; else if (state === 'FAILED') this.stats.failed++; else if (state === 'CANCELLED') this.stats.cancelled++;
    var lu = this.loadUnit(order.loadUnitId);
    if (state === 'COMPLETED' && order.type === 'RETURN' && lu) lu.home = order.to;
    if (state !== 'COMPLETED' && lu) this.rescue(lu, order);
    if (state === 'CANCELLED' && order.type === 'PICK') { var t = this.task(order.pickTaskId); if (t && t.status === 'WAITING') t.status = 'CANCELLED'; }
  };
  P.fail = function (order, message) {
    this.close(order, 'FAILED');
    this.alarm('HIGH', message, order.robot, order.id, 'fail:' + order.id);
    var t = this.task(order.pickTaskId);
    if (t && t.status === 'WAITING') t.status = 'CANCELLED';
  };
  /* 끝나지 못한 오더의 상자가 보관 칸에 없으면 되돌려 놓는 RETURN 을 만든다 */
  P.rescue = function (lu, order) {
    if (lu.robot) this.createOrder('RETURN', null, this.freeStorage(lu), lu.id, null, lu.robot);
    else if (lu.location && this.loc[lu.location].type !== 'STORAGE') this.createOrder('RETURN', lu.location, this.freeStorage(lu), lu.id, null, null);
  };
  P.freeStorage = function (lu) {
    var used = {};
    this.loadUnits.forEach(function (u) { if (u.location) used[u.location] = true; });
    this.orders.forEach(function (o) { if (o.type === 'RETURN' && ['COMPLETED', 'FAILED', 'CANCELLED'].indexOf(o.state) < 0) used[o.to] = true; });
    if (!used[lu.home]) return lu.home;
    var zone = this.loc[lu.home].zone, all = this.byType('STORAGE');
    var free = all.filter(function (l) { return !used[l.code] && l.zone === zone; })[0] || all.filter(function (l) { return !used[l.code]; })[0];
    return free.code;
  };

  P.header = function (serial) {
    return { headerId: this.headerId++, timestamp: new Date().toISOString(), version: '3.0.0', manufacturer: this.team, serialNumber: serial };
  };
  P.instant = function (serial, type, actionId, orderId) {
    var msg = this.header(serial);
    msg.actions = [{ actionId: actionId, actionType: type, blockingType: 'HARD', actionParameters: orderId ? [{ key: 'orderId', value: orderId }] : [] }];
    this.conn.publish('uagv/v3/' + this.team + '/' + serial + '/instantActions', JSON.stringify(msg), { qos: 1 });
  };

  P.buildVda = function (order) {
    var self = this, mapId = this.map.mapId, n = order.path.length;
    var released = this.cfg.releaseAheadNodes > 0 ? Math.min(n, order.releasedCount) : n;
    var msg = this.header(order.robot);
    msg.orderId = order.id;
    msg.orderUpdateId = order.updateId;
    msg.nodes = order.path.map(function (nodeId, i) {
      return { nodeId: nodeId, sequenceId: i * 2, released: i < released,
        nodePosition: { x: self.nodes[nodeId].x, y: self.nodes[nodeId].y, mapId: mapId }, actions: order.actionsAt[i] || [] };
    });
    msg.edges = order.path.slice(1).map(function (nodeId, i) {
      return { edgeId: 'E-' + order.path[i].slice(2) + '-' + nodeId.slice(2), sequenceId: i * 2 + 1, released: i + 1 < released,
        startNodeId: order.path[i], endNodeId: nodeId };
    });
    return msg;
  };
  P.send = function (order) {
    order.sentAt = this.now;
    this.conn.publish('uagv/v3/' + this.team + '/' + order.robot + '/order', JSON.stringify(this.buildVda(order)), { qos: 1 });
  };
  P.extendRelease = function (order, s) {
    var want = Math.min(order.path.length, s.lastNodeSequenceId / 2 + 1 + this.cfg.releaseAheadNodes);
    if (want > order.releasedCount) { order.releasedCount = want; order.updateId++; this.send(order); }
  };

  /* 로봇을 정하고 경로를 만들어 order 를 보낸다 */
  P.assign = function (order, robot) {
    var here = robot.state.lastNodeId, lu = this.loadUnit(order.loadUnitId), self = this;
    if (order.assignedOnce !== true) { order.assignedOnce = true; this.stats.waitSum += this.now - order.releasedAt; this.stats.waitCount++; }
    var fromNode = order.from ? this.loc[order.from].nodeId : here, toNode = this.loc[order.to].nodeId;
    var first = this.route(here, fromNode), second = this.route(fromNode, toNode);
    if (!first || !second) { order.state = 'UNROUTABLE'; this.alarm('MEDIUM', '오더 ' + order.id + ' 경로 없음', null, order.id, 'route:' + order.id); return; }
    order.path = first.concat(second.slice(1));
    order.actionsAt = {};
    var add = function (index, type) {
      var a = { actionId: order.id + '-' + type, actionType: type, blockingType: 'HARD',
        actionParameters: lu ? [{ key: 'loadId', value: lu.id }, { key: 'loadType', value: 'TOTE' }] : [] };
      (order.actionsAt[index] = order.actionsAt[index] || []).push(a);
      order.actionIds.push(a.actionId);
    };
    order.actionIds = [];
    if (lu && lu.robot !== robot.serial) add(first.length - 1, 'pick');
    if (lu) add(order.path.length - 1, 'drop');
    if (order.type === 'CHARGE') add(order.path.length - 1, 'startCharging');
    order.robot = robot.serial;
    order.state = 'ASSIGNED';
    order.assignedAt = this.now;
    order.updateId = 0;
    order.releasedCount = 1 + this.cfg.releaseAheadNodes;
    order.lastSequenceId = (order.path.length - 1) * 2;
    order.seen = false;
    order.applied = {};
    this.send(order);
  };

  /* ---------- 표시 상태 ---------- */
  P.display = function (r) {
    var s = r.state;
    if (r.connection !== 'ONLINE' || (s && this.now - r.lastSeen > this.cfg.offlineSec)) return 'OFFLINE';
    if (!s || !this.nodes[s.lastNodeId]) return 'POSITION_UNKNOWN';
    if (s.errors.some(function (e) { return e.errorLevel !== 'WARNING'; })) return 'ERROR';
    if (s.operatingMode !== 'AUTOMATIC' || r.excluded) return 'UNAVAILABLE';
    if (s.paused) return 'PAUSED';
    if (s.powerSupply.charging) return 'CHARGING';
    if (s.driving || s.actionStates.some(function (a) { return a.actionStatus === 'RUNNING' || a.actionStatus === 'INITIALIZING'; }) || this.blocked(r)) return 'EXECUTING';
    return 'IDLE';
  };
  P.blocked = function (r) {
    var s = r.state, o = this.activeOrder(r.serial);
    if (!s || !o || o.state === 'UNKNOWN' || s.paused || s.driving || s.orderId !== o.id) return false;
    if (s.actionStates.some(function (a) { return a.actionStatus === 'RUNNING' || a.actionStatus === 'INITIALIZING'; })) return false;
    return s.lastNodeSequenceId < o.lastSequenceId;
  };

  P.alarm = function (priority, message, robot, orderId, key) {
    if (this.alarms.some(function (a) { return a.key === key && a.status === 'UNACKNOWLEDGED'; })) return;
    this.alarms.push({ id: ++this.seq.alarm, priority: priority, message: message, robot: robot || null, orderId: orderId || null,
      status: 'UNACKNOWLEDGED', key: key, raisedAt: new Date().toISOString() });
  };

  /* ---------- 관제 루프 (1초) ---------- */
  P.tick = function (dt) {
    this.now += dt;
    this.sinceLoop += dt;
    this.sinceOrder += dt;
    if (this.sinceLoop < 1) return;
    this.sinceLoop = 0;
    var self = this, serials = Object.keys(this.robots);

    if (this.cfg.orderIntervalSec > 0 && this.sinceOrder >= this.cfg.orderIntervalSec && !this.fleetPaused) { this.sinceOrder = 0; this.newCustomerOrder(); }
    this.waitingLines = this.waitingLines.filter(function (w) { return !self.pickLine(w.order, w.line); });
    serials.forEach(function (serial) { // 가동률 재료
      var r0 = self.robots[serial];
      if (r0.connection !== 'ONLINE') return;
      self.stats.robotSec += 1;
      if (self.activeOrder(serial)) self.stats.busySec += 1;
    });
    if (this.cfg.autoConfirmSec > 0) this.tasks.forEach(function (t) {
      if (t.status === 'READY' && self.now - t.readyAt >= self.cfg.autoConfirmSec) self.confirm(t.id, { loadUnitId: t.loadUnitId, sku: t.sku, qty: t.qty, scanId: 'auto-' + t.id, operatorId: 'auto' });
    });

    serials.forEach(function (serial) {
      var r = self.robots[serial], d = self.display(r), order = self.activeOrder(serial), s = r.state;
      if (d === 'OFFLINE' && order && (order.state === 'ASSIGNED' || order.state === 'IN_PROGRESS')) {
        order.state = 'UNKNOWN';
        self.alarm('HIGH', serial + ' 응답 없음. 오더 ' + order.id + ' 결과 미확정', serial, order.id, 'unknown:' + order.id);
      }
      if (d === 'ERROR') self.alarm('HIGH', serial + ' 오류: ' + s.errors.map(function (e) { return e.errorType; }).join(', '), serial, null, 'error:' + serial);
      var blocked = self.blocked(r);
      r.blockedSince = blocked ? (r.blockedSince == null ? self.now : r.blockedSince) : null;
      if (blocked && self.now - r.blockedSince >= self.cfg.blockedAlarmSec) {
        self.alarm('MEDIUM', serial + ' ' + s.lastNodeId + '에서 ' + self.cfg.blockedAlarmSec + '초째 대기', serial, order.id, 'blocked:' + serial + ':' + order.id);
      }
      if (order && order.state === 'ASSIGNED' && !order.seen && self.now - order.sentAt >= self.cfg.resendSec) {
        if (order.resend++ < 3) self.send(order);
        else { self.fail(order, '오더 ' + order.id + ' 재전송 3회에도 응답 없음'); self.instant(serial, 'cancelOrder', order.id + '-cancel', order.id); }
      }
      if (order && order.state === 'IN_PROGRESS' && self.cfg.releaseAheadNodes > 0 && self.cfg.releaseOnLoop && s.orderId === order.id) self.extendRelease(order, s);
      var free = !order && (d === 'IDLE' || d === 'CHARGING');
      if (!free) { r.idleSince = self.now; return; }
      if (self.orders.some(function (o) { return o.state === 'RELEASED' && o.onlyFor === serial; })) return;
      var soc = s.powerSupply.stateOfCharge, here = s.lastNodeId, at = (self.locationAt(here) || {}).type;
      if (d === 'IDLE' && soc < self.cfg.batteryCritical) {
        var ch = self.emptySpot('CHARGING', here);
        if (ch) self.createOrder('CHARGE', null, ch.code, null, null, serial);
      } else if (self.now - r.idleSince >= self.cfg.parkAfterIdleSec && ((d === 'IDLE' && at !== 'PARK_POSITION') || (d === 'CHARGING' && soc >= self.cfg.batteryGood))) {
        var pp = self.emptySpot('PARK_POSITION', here);
        if (pp) { self.createOrder('MOVE', null, pp.code, null, null, serial); r.idleSince = self.now; }
      }
    });

    if (!this.fleetPaused) this.dispatch();
  };

  P.locationAt = function (nodeId) {
    return this.map.locations.filter(function (l) { return l.nodeId === nodeId && l.type !== 'STORAGE'; })[0] || null;
  };
  /* 로봇이 서 있지 않고 다른 오더의 목적지도 아닌 가장 가까운 자리 */
  P.emptySpot = function (type, from) {
    var self = this, taken = {};
    Object.keys(this.robots).forEach(function (k) { var s = self.robots[k].state; if (s) taken[s.lastNodeId] = true; });
    this.orders.forEach(function (o) { if (['COMPLETED', 'FAILED', 'CANCELLED'].indexOf(o.state) < 0 && (o.type === 'MOVE' || o.type === 'CHARGE')) taken[self.loc[o.to].nodeId] = true; });
    var best = null;
    this.byType(type).forEach(function (l) {
      if (taken[l.nodeId]) return;
      var d = self.distance(from, l.nodeId);
      if (!best || d < best.d) best = { d: d, l: l };
    });
    return best && best.l;
  };

  P.newCustomerOrder = function () {
    var self = this;
    var free = this.loadUnits.filter(function (u) {
      return u.location && self.loc[u.location].type === 'STORAGE' && u.qty > 0 &&
        !self.tasks.some(function (t) { return t.loadUnitId === u.id && (t.status === 'WAITING' || t.status === 'READY'); }) &&
        !self.orders.some(function (o) { return o.loadUnitId === u.id && ['COMPLETED', 'FAILED', 'CANCELLED'].indexOf(o.state) < 0; });
    });
    if (!free.length) return;
    var lu = free[Math.floor(this.rand() * free.length)], from = this.loc[lu.location].nodeId, station = null;
    this.byType('PICK_STATION').forEach(function (st) {
      var d = self.distance(from, st.nodeId);
      if (!station || d < station.d) station = { d: d, code: st.code };
    });
    var task = { id: 'PT-' + pad(++this.seq.task, 4), loadUnitId: lu.id, sku: lu.sku, qty: 1 + Math.floor(this.rand() * 3), station: station.code, status: 'WAITING', from: lu.location };
    this.tasks.push(task);
    this.createOrder('PICK', lu.location, station.code, lu.id, task.id, null);
  };

  /* 주문 라인 하나에 상자를 골라 피킹 작업과 PICK 오더를 만든다. 쓸 수 있는 상자가 없으면 false */
  P.pickLine = function (order, line) {
    var self = this;
    var lu = this.loadUnits.filter(function (u) {
      return u.sku === line.sku && u.qty >= line.qty && u.location && self.loc[u.location].type === 'STORAGE' &&
        !self.tasks.some(function (t) { return t.loadUnitId === u.id && (t.status === 'WAITING' || t.status === 'READY'); }) &&
        !self.orders.some(function (o) { return o.loadUnitId === u.id && ['COMPLETED', 'FAILED', 'CANCELLED'].indexOf(o.state) < 0; });
    })[0];
    if (!lu) return false;
    var from = this.loc[lu.location].nodeId, station = null;
    this.byType('PICK_STATION').forEach(function (st) {
      var d = self.distance(from, st.nodeId);
      if (!station || d < station.d) station = { d: d, code: st.code };
    });
    var task = { id: 'PT-' + pad(++this.seq.task, 4), loadUnitId: lu.id, sku: lu.sku, qty: line.qty, station: station.code, status: 'WAITING', from: lu.location, line: line };
    this.tasks.push(task);
    this.createOrder('PICK', lu.location, station.code, lu.id, task.id, null);
    return true;
  };

  P.acceptOrder = function (body) {
    if (!body || !body.orderNo || !Array.isArray(body.lines) || !body.lines.length) return { status: 400, body: { message: 'orderNo 와 lines 가 필요합니다' } };
    if (this.customerOrders.some(function (o) { return o.orderNo === body.orderNo; })) return { status: 409, body: { message: '이미 있는 주문 번호' } };
    this.customerOrders.push({ orderNo: body.orderNo, state: 'CREATED', lines: body.lines.map(function (l) { return { sku: l.sku, qty: l.qty, done: false }; }) });
    return { status: 201, body: { orderNo: body.orderNo, state: 'CREATED' } };
  };
  P.paymentCallback = function (body) {
    var self = this, order = this.customerOrders.filter(function (o) { return o.orderNo === (body || {}).orderNo; })[0];
    if (!order) return { status: 404, body: { message: '없는 주문' } };
    if (body.result === 'PAID' && order.state === 'CREATED') {
      order.state = 'PAID'; order.paidAt = this.wall();
      order.lines.forEach(function (line) { if (!self.pickLine(order, line)) self.waitingLines.push({ order: order, line: line }); });
    }
    return { status: 200, body: { orderNo: order.orderNo, state: order.state, reason: null } };
  };
  P.metrics = function (from, to) {
    var a = Date.parse(from), b = Date.parse(to), s = this.stats, hours = (b - a) / 3600000;
    var paid = this.customerOrders.filter(function (o) { return o.paidAt >= a && o.paidAt <= b; });
    var picked = paid.filter(function (o) { return o.lines.every(function (l) { return l.done; }); }).length;
    var lines = this.customerOrders.reduce(function (n, o) { return n + o.lines.filter(function (l) { return l.doneAt >= a && l.doneAt <= b; }).length; }, 0);
    var r2 = function (x) { return Math.round(x * 100) / 100; };
    return { from: from, to: to, scheduler: 'demo', robots: Object.keys(this.robots).length,
      customerOrders: { paid: paid.length, picked: picked },
      transportOrders: { created: s.created, completed: s.completed, failed: s.failed, cancelled: s.cancelled, closedByOperator: 0 },
      completionRate: paid.length ? r2(picked / paid.length) : 0, linesConfirmed: lines, lph: hours > 0 ? r2(lines / hours) : 0,
      utilization: s.robotSec ? r2(s.busySec / s.robotSec) : 0, avgWaitSec: s.waitCount ? r2(s.waitSum / s.waitCount) : 0,
      deadlockCount: 0, recoveryTimeSec: null };
  };

  P.dispatch = function () {
    var self = this;
    this.orders.forEach(function (order) {
      if (order.state !== 'RELEASED') return;
      var fromNode = order.from ? self.loc[order.from].nodeId : null, best = null;
      Object.keys(self.robots).forEach(function (serial) {
        var r = self.robots[serial], s = r.state, d = self.display(r);
        if (order.onlyFor && order.onlyFor !== serial) return;
        if (self.activeOrder(serial) || !s) return;
        var soc = s.powerSupply.stateOfCharge;
        if (!(d === 'IDLE' || (d === 'CHARGING' && soc >= self.cfg.batteryGood) || (d === 'CHARGING' && order.type !== 'PICK' && order.type !== 'RETURN'))) return;
        if (!order.onlyFor && (soc < self.cfg.batteryCritical || s.loads.length)) return;
        var dist = fromNode ? self.distance(s.lastNodeId, fromNode) : 0;
        if (!best || dist < best.dist) best = { dist: dist, r: r };
      });
      if (best) self.assign(order, best.r);
    });
  };

  /* ---------- 화면 계약 ---------- */
  P.fleetState = function () {
    var self = this, blockedCount = 0;
    var robots = Object.keys(this.robots).map(function (serial) {
      var r = self.robots[serial], s = r.state, o = self.activeOrder(serial), b = self.blocked(r);
      if (b) blockedCount++;
      return { serialNumber: serial, displayState: self.display(r), stateOfCharge: s ? s.powerSupply.stateOfCharge : null, lastNodeId: s ? s.lastNodeId : null,
        currentOrderId: o ? o.id : null, loadUnitId: s && s.loads.length ? s.loads[0].loadId : null, blocked: b };
    });
    var orders = this.orders.filter(function (o) { return ['COMPLETED', 'FAILED', 'CANCELLED'].indexOf(o.state) < 0; }).map(function (o) {
      return { id: o.id, type: o.type, state: o.state, robot: o.robot, from: o.from, to: o.to, loadUnitId: o.loadUnitId, path: o.path };
    });
    var stations = this.byType('PICK_STATION').map(function (st) {
      return { code: st.code,
        ready: self.tasks.filter(function (t) { return t.station === st.code && t.status === 'READY'; })
          .map(function (t) { return { pickTaskId: t.id, loadUnitId: t.loadUnitId, sku: t.sku, qty: t.qty }; }),
        incoming: self.tasks.filter(function (t) { return t.station === st.code && t.status === 'WAITING'; }).length };
    });
    return { generatedAt: new Date().toISOString(), fleetPaused: this.fleetPaused, blockedRobots: blockedCount, robots: robots, orders: orders,
      alarms: this.alarms.filter(function (a) { return a.status === 'UNACKNOWLEDGED'; })
        .map(function (a) { return { id: a.id, priority: a.priority, message: a.message, robot: a.robot, orderId: a.orderId, raisedAt: a.raisedAt }; }),
      stations: stations };
  };

  P.confirm = function (taskId, body) {
    var t = this.task(taskId);
    if (!t) return { status: 404, body: { message: '없는 피킹 작업' } };
    if (t.scanId && t.scanId === body.scanId) return { status: 200, body: { pickTaskId: t.id, status: 'DONE' } };
    if (t.status !== 'READY') return { status: 409, body: { message: 'READY 가 아닌 피킹 작업' } };
    if (body.loadUnitId !== t.loadUnitId || body.sku !== t.sku || body.qty !== t.qty) return { status: 400, body: { message: '상자·SKU·수량이 피킹 작업과 다릅니다' } };
    var lu = this.loadUnit(t.loadUnitId);
    t.status = 'DONE'; t.scanId = body.scanId; lu.qty -= t.qty;
    if (t.line) { t.line.done = true; t.line.doneAt = this.wall(); }
    this.createOrder('RETURN', t.station, this.freeStorage(lu), lu.id, null, null);
    return { status: 200, body: { pickTaskId: t.id, status: 'DONE' } };
  };

  /* 화면이 REST 로 부르는 조작. 경로는 README 의 표와 같다 */
  P.handle = function (method, path, body) {
    var self = this, m;
    var all = function (type) { Object.keys(self.robots).forEach(function (s) { self.instant(s, type, type + '-' + self.now + '-' + s); }); };
    if (method === 'GET' && path === '/api/fleet/state') return { status: 200, body: this.fleetState() };
    if (path === '/api/auth/login') return { status: 200, body: { token: 'demo' } };
    if (method === 'POST' && path === '/api/orders') return this.acceptOrder(body);
    if (path === '/api/payments/callback') return this.paymentCallback(body);
    if (method === 'GET' && (m = /^\/api\/metrics\?from=([^&]+)&to=([^&]+)$/.exec(path))) return { status: 200, body: this.metrics(decodeURIComponent(m[1]), decodeURIComponent(m[2])) };
    if (path === '/api/fleet/pause') { this.fleetPaused = true; all('startPause'); return { status: 200, body: {} }; }
    if (path === '/api/fleet/resume') { this.fleetPaused = false; all('stopPause'); return { status: 200, body: {} }; }
    if ((m = /^\/api\/robots\/([^/]+)\/(pause|resume)$/.exec(path)) && this.robots[m[1]]) {
      this.instant(m[1], m[2] === 'pause' ? 'startPause' : 'stopPause', m[2] + '-' + this.now + '-' + m[1]);
      return { status: 200, body: {} };
    }
    if ((m = /^\/api\/alarms\/(\d+)\/ack$/.exec(path))) {
      var a = this.alarms.filter(function (x) { return x.id === +m[1]; })[0];
      if (!a) return { status: 404, body: { message: '없는 알람' } };
      a.status = 'ACKNOWLEDGED';
      return { status: 200, body: {} };
    }
    if ((m = /^\/api\/transport-orders\/([^/]+)\/cancel$/.exec(path))) {
      var o = this.order(m[1]);
      if (!o) return { status: 404, body: { message: '없는 오더' } };
      if (['COMPLETED', 'FAILED', 'CANCELLED'].indexOf(o.state) >= 0) return { status: 409, body: { message: '이미 끝난 오더' } };
      if (!o.robot || o.state === 'RELEASED' || o.state === 'UNROUTABLE') this.close(o, 'CANCELLED');
      else { o.state = 'CANCELLING'; this.instant(o.robot, 'cancelOrder', o.id + '-cancel', o.id); }
      return { status: 200, body: {} };
    }
    if ((m = /^\/api\/pick-tasks\/([^/]+)\/confirm$/.exec(path))) return this.confirm(m[1], body || {});
    return { status: 404, body: { message: '없는 경로 ' + path } };
  };

  var api = { DemoServer: DemoServer };
  root.Sim = Object.assign(root.Sim || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
