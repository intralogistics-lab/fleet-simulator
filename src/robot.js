/*
 * 가상 로봇 한 대의 동작 규칙.
 * 화면·MQTT와 분리되어 있어 브라우저와 Node 양쪽에서 같은 코드로 돈다.
 * 메시지 형식은 VDA 5050 3.0.0 축소 프로파일이다.
 */
(function (root) {
  'use strict';

  var VERSION = '3.0.0';
  var DEFAULTS = {
    speed: 2,            // 노드/초
    drainPerNode: 0.1,   // 노드 하나를 지날 때 줄어드는 배터리(%)
    chargePerSec: 2,     // 충전 중 초당 늘어나는 배터리(%)
    loadActionSec: 2,    // pick·drop 에 걸리는 시간(초)
    stateIntervalSec: 1, // state 주기(초). 변화가 있으면 바로 한 번 더 보낸다
  };

  /* ---------- 지도 ---------- */
  function World(map) {
    this.mapId = map.mapId;
    this.nodes = {};
    this.edges = {};
    this.chargers = {};
    this.locationsByNode = {};
    this.occupied = {}; // nodeId -> Robot (지금 서 있거나 들어가는 중)
    var i;
    for (i = 0; i < map.nodes.length; i++) {
      var n = map.nodes[i];
      this.nodes[n.nodeId] = { x: n.nodePosition.x, y: n.nodePosition.y };
    }
    for (i = 0; i < map.edges.length; i++) {
      var e = map.edges[i];
      this.edges[e.startNodeId + '>' + e.endNodeId] = true;
    }
    for (i = 0; i < map.locations.length; i++) {
      var l = map.locations[i];
      (this.locationsByNode[l.nodeId] = this.locationsByNode[l.nodeId] || []).push(l);
      if (l.type === 'CHARGING') this.chargers[l.nodeId] = l.code;
    }
  }
  World.prototype.hasEdge = function (a, b) { return !!this.edges[a + '>' + b]; };

  /* ---------- 로봇 ---------- */
  function Robot(world, opts) {
    this.world = world;
    this.cfg = Object.assign({}, DEFAULTS, opts.config || {});
    this.serialNumber = opts.serialNumber;
    this.manufacturer = opts.manufacturer;
    this.now = opts.now || function () { return new Date(); };
    this.onState = opts.onState || function () {};
    this.onLog = opts.onLog || function () {};

    this.nodeId = opts.startNodeId;
    this.soc = opts.stateOfCharge == null ? 100 : opts.stateOfCharge;
    this.charging = false;
    this.driving = false;
    this.paused = false;
    this.operatingMode = 'AUTOMATIC';
    this.loads = [];
    this.errors = [];
    this.instantActionStates = [];
    this.handledInstantIds = {};

    this.stalled = false;      // 고장 주입: 일시 멈춤
    this.blockedBy = null;     // 다음 노드를 막고 있는 로봇의 기기 ID
    this.waitingRelease = false;

    this.headerId = 0;
    this.connectionHeaderId = 0;
    this.sinceState = 0;
    this.dirty = true;
    this._clearOrder();
    world.occupied[this.nodeId] = this;
  }

  Robot.prototype._clearOrder = function () {
    this.orderId = '';
    this.orderUpdateId = 0;
    this.lastNodeSequenceId = 0;
    this.orderNodes = [];
    this.orderEdges = [];
    this.orderIndex = 0;
    this.actionStates = [];
    this.orderSignature = '';
    this.move = null;          // { from, to, progress }
    this.actionTimer = 0;
    this.cancelPending = null; // 처리 중인 cancelOrder 의 actionId
  };

  /* 아직 할 일이 남은 오더가 있는가 */
  Robot.prototype.hasActiveOrder = function () {
    if (!this.orderId) return false;
    if (this.move) return true;
    if (this.orderIndex < this.orderNodes.length - 1) return true;
    return this.actionStates.some(function (a) { return a.actionStatus === 'WAITING' || a.actionStatus === 'RUNNING'; });
  };

  Robot.prototype._log = function (text) { this.onLog(this.serialNumber, text); };

  Robot.prototype._addError = function (type, level, description, references) {
    this.errors = this.errors.filter(function (e) { return e.errorType !== type; });
    this.errors.push({ errorType: type, errorLevel: level, errorDescription: description, errorReferences: references || [] });
    this.dirty = true;
    this._log(level + ' ' + type + ' : ' + description);
  };
  Robot.prototype._removeErrors = function (pred) {
    var before = this.errors.length;
    this.errors = this.errors.filter(function (e) { return !pred(e); });
    if (this.errors.length !== before) this.dirty = true;
  };
  Robot.prototype._hasBlockingError = function () {
    return this.errors.some(function (e) { return e.errorLevel !== 'WARNING'; });
  };

  /* ---------- order ---------- */
  function actionParams(action) {
    var p = action.actionParameters || {};
    if (Array.isArray(p)) {
      var o = {};
      p.forEach(function (kv) { if (kv && kv.key != null) o[kv.key] = kv.value; });
      return o;
    }
    return p;
  }
  function signature(nodes, edges) {
    return JSON.stringify([
      nodes.map(function (n) {
        return [n.nodeId, n.sequenceId, !!n.released, (n.actions || []).map(function (a) { return [a.actionId, a.actionType]; })];
      }),
      edges.map(function (e) { return [e.startNodeId, e.endNodeId, e.sequenceId, !!e.released]; }),
    ]);
  }
  var ORDER_ERRORS = ['START_NODE_OUT_OF_RANGE', 'OTHER_ORDER_ACTIVE', 'SAME_ORDER_UPDATE_ID', 'VALIDATION_ERROR'];

  Robot.prototype.handleOrder = function (msg) {
    if (!msg || typeof msg.orderId !== 'string' || !msg.orderId || !Array.isArray(msg.nodes) || !msg.nodes.length) {
      this._addError('VALIDATION_ERROR', 'WARNING', 'order 에 orderId 또는 nodes 가 없습니다');
      return false;
    }
    var nodes = msg.nodes.slice().sort(function (a, b) { return a.sequenceId - b.sequenceId; });
    var edges = (msg.edges || []).slice().sort(function (a, b) { return a.sequenceId - b.sequenceId; });
    var updateId = msg.orderUpdateId | 0;
    var refs = [{ referenceKey: 'orderId', referenceValue: msg.orderId }];
    var i;

    if (msg.orderId !== this.orderId) {
      if (this.hasActiveOrder()) {
        this._addError('OTHER_ORDER_ACTIVE', 'WARNING', '오더 ' + this.orderId + ' 가 진행 중입니다. 먼저 cancelOrder 를 보내세요', refs);
        return false;
      }
      if (nodes[0].nodeId !== this.nodeId) {
        this._addError('START_NODE_OUT_OF_RANGE', 'WARNING',
          '첫 노드 ' + nodes[0].nodeId + ' 가 현재 위치 ' + this.nodeId + ' 와 다릅니다', refs);
        return false;
      }
      if (!this._validPath(nodes, refs)) return false;
      this._clearOrder();
      this.orderId = msg.orderId;
      this.orderUpdateId = updateId;
      this.orderNodes = nodes;
      this.orderEdges = edges;
      this.orderIndex = 0;
      this.lastNodeSequenceId = nodes[0].sequenceId;
      this.orderSignature = signature(nodes, edges);
      this._syncActionStates();
      this._removeErrors(function (e) { return ORDER_ERRORS.indexOf(e.errorType) >= 0; });
      this.dirty = true;
      this._log('order 수락 ' + msg.orderId + ' (노드 ' + nodes.length + '개)');
      return true;
    }

    // 같은 오더
    if (updateId < this.orderUpdateId) return false; // 옛 메시지
    var sig = signature(nodes, edges);
    if (updateId === this.orderUpdateId) {
      if (sig === this.orderSignature) return false; // 같은 내용 재전송
      this._addError('SAME_ORDER_UPDATE_ID', 'WARNING',
        'orderUpdateId ' + updateId + ' 가 같은데 내용이 다릅니다', refs);
      return false;
    }
    // 허가를 늘린 갱신. 지나온 노드는 그대로 두고, 받은 노드로 뒤를 바꾼다(현재 위치는 되돌리지 않는다)
    var firstSeq = nodes[0].sequenceId;
    var merged = this.orderNodes.filter(function (n) { return n.sequenceId < firstSeq; }).concat(nodes);
    var current = this.move ? this.move.toSeq : this.lastNodeSequenceId;
    var index = -1;
    for (i = 0; i < merged.length; i++) if (merged[i].sequenceId === this.lastNodeSequenceId) index = i;
    if (index < 0 || merged[index].nodeId !== this.nodeId || current > merged[merged.length - 1].sequenceId) {
      this._addError('VALIDATION_ERROR', 'WARNING', '갱신된 order 에 현재 위치(순번 ' + this.lastNodeSequenceId + ')가 없습니다', refs);
      return false;
    }
    if (!this._validPath(merged, refs)) return false;
    var firstEdgeSeq = edges.length ? edges[0].sequenceId : Infinity;
    this.orderNodes = merged;
    this.orderEdges = this.orderEdges.filter(function (e) { return e.sequenceId < firstEdgeSeq; }).concat(edges);
    this.orderIndex = index;
    this.orderUpdateId = updateId;
    this.orderSignature = sig;
    this._syncActionStates();
    this._removeErrors(function (e) { return ORDER_ERRORS.indexOf(e.errorType) >= 0; });
    this.dirty = true;
    return true;
  };

  Robot.prototype._validPath = function (nodes, refs) {
    for (var i = 0; i < nodes.length; i++) {
      if (!this.world.nodes[nodes[i].nodeId]) {
        this._addError('VALIDATION_ERROR', 'WARNING', '지도에 없는 노드 ' + nodes[i].nodeId, refs);
        return false;
      }
      if (i > 0 && !this.world.hasEdge(nodes[i - 1].nodeId, nodes[i].nodeId)) {
        this._addError('VALIDATION_ERROR', 'WARNING',
          nodes[i - 1].nodeId + ' → ' + nodes[i].nodeId + ' 로 가는 엣지가 지도에 없습니다', refs);
        return false;
      }
    }
    return true;
  };

  /* 오더의 모든 액션을 actionStates 에 올린다. 이미 있는 것은 상태를 유지한다 */
  Robot.prototype._syncActionStates = function () {
    var known = {};
    this.actionStates.forEach(function (a) { known[a.actionId] = a; });
    var list = [];
    this.orderNodes.forEach(function (n) {
      (n.actions || []).forEach(function (a) {
        list.push(known[a.actionId] || { actionId: a.actionId, actionType: a.actionType, actionStatus: 'WAITING' });
      });
    });
    this.actionStates = list;
  };

  /* ---------- instantActions ---------- */
  Robot.prototype.handleInstantActions = function (msg) {
    var actions = (msg && (msg.actions || msg.instantActions)) || [];
    for (var i = 0; i < actions.length; i++) this._instant(actions[i]);
  };

  Robot.prototype._instantState = function (action, status, description) {
    var s = null;
    for (var i = 0; i < this.instantActionStates.length; i++) {
      if (this.instantActionStates[i].actionId === action.actionId) s = this.instantActionStates[i];
    }
    if (!s) {
      s = { actionId: action.actionId, actionType: action.actionType, actionStatus: status };
      this.instantActionStates.push(s);
      if (this.instantActionStates.length > 10) this.instantActionStates.shift();
    }
    s.actionStatus = status;
    if (description) s.resultDescription = description;
    this.dirty = true;
  };

  Robot.prototype._instant = function (action) {
    if (!action || !action.actionId) return;
    if (this.handledInstantIds[action.actionId]) { this.dirty = true; return; } // 같은 actionId 는 한 번만
    this.handledInstantIds[action.actionId] = true;
    switch (action.actionType) {
      case 'startPause':
        this.paused = true;
        this._instantState(action, 'FINISHED');
        this._log('startPause → 정지');
        break;
      case 'stopPause':
        this.paused = false;
        this._instantState(action, 'FINISHED');
        this._log('stopPause → 재개');
        break;
      case 'stateRequest':
        this._instantState(action, 'FINISHED');
        break;
      case 'cancelOrder': {
        var target = actionParams(action).orderId;
        if (!this.orderId || (target && target !== this.orderId) || !this.hasActiveOrder()) {
          // 갖고 있지 않거나 이미 끝난 오더: 할 일 없이 FINISHED (규격과 다르게 단순화)
          if (this.orderId && (!target || target === this.orderId)) this._finishCancel(null);
          this._instantState(action, 'FINISHED');
          this._log('cancelOrder → 취소할 오더 없음');
        } else {
          this.cancelPending = action.actionId;
          this._instantState(action, 'RUNNING');
          this._log('cancelOrder → 오더 ' + this.orderId + ' 취소 중');
        }
        break;
      }
      default:
        this._instantState(action, 'FAILED', '지원하지 않는 액션 ' + action.actionType);
    }
  };

  Robot.prototype._finishCancel = function (actionId) {
    var id = this.orderId;
    this._clearOrder();
    this.driving = false;
    if (actionId) {
      this._instantState({ actionId: actionId, actionType: 'cancelOrder' }, 'FINISHED');
      this._log('오더 ' + id + ' 취소 완료');
    }
    this.dirty = true;
  };

  /* ---------- 고장 주입 (시뮬레이터 조작, VDA 메시지가 아니다) ---------- */
  Robot.prototype.injectFatal = function () {
    this.actionStates.forEach(function (a) { if (a.actionStatus === 'RUNNING') a.actionStatus = 'FAILED'; });
    this.actionTimer = 0;
    this._addError('SIMULATED_FAULT', 'FATAL', '고장 주입');
  };
  Robot.prototype.recover = function () {
    this._removeErrors(function (e) { return e.errorLevel !== 'WARNING'; });
    this._log('복구');
  };
  Robot.prototype.setStalled = function (on) { this.stalled = !!on; this.dirty = true; this._log(on ? '일시 멈춤' : '멈춤 해제'); };
  Robot.prototype.setStateOfCharge = function (value) {
    this.soc = Math.max(0, Math.min(100, value));
    if (this.soc > 0) this._removeErrors(function (e) { return e.errorType === 'BATTERY_EMPTY'; });
    this.dirty = true;
  };
  /* 재부팅: 오더를 잃는다. 실린 상자와 위치는 남는다. headerId 는 0부터 */
  Robot.prototype.reboot = function () {
    if (this.move) delete this.world.occupied[this.move.to];
    this._clearOrder();
    this.driving = false;
    this.paused = false;
    this.stalled = false;
    this.charging = false;
    this.errors = [];
    this.instantActionStates = [];
    this.handledInstantIds = {};
    this.headerId = 0;
    this.connectionHeaderId = 0;
    this.dirty = true;
    this._log('재부팅');
  };

  /* ---------- 시간 진행 ---------- */
  Robot.prototype.tick = function (dt) {
    this.sinceState += dt;
    if (this.charging && this.soc < 100) {
      var before = Math.round(this.soc);
      this.soc = Math.min(100, this.soc + this.cfg.chargePerSec * dt);
      if (Math.round(this.soc) !== before) this.dirty = true;
    }
    var wasDriving = this.driving;
    var blockedBefore = this.blockedBy;
    this.blockedBy = null;
    this.waitingRelease = false;
    var budget = dt;
    var guard = 0;
    while (budget > 1e-9 && guard++ < 200) {
      var frozen = this.paused || this.stalled || this._hasBlockingError();
      if (this.move) {
        if (frozen) { this.driving = false; break; }
        this.driving = true;
        var need = (1 - this.move.progress) / this.cfg.speed;
        var step = Math.min(budget, need);
        this.move.progress += step * this.cfg.speed;
        budget -= step;
        if (this.move.progress >= 1 - 1e-9) this._arrive();
        continue;
      }
      this.driving = false;
      if (this.cancelPending && !this._runningAction()) {
        // 방금 끝난 액션이 있으면 그 결과를 먼저 보고한 뒤 오더를 비운다(서버가 완료를 놓치지 않게)
        if (this.dirty) this.publishState();
        this._finishCancel(this.cancelPending);
        break;
      }
      if (frozen || !this.orderId) break;

      var action = this._runningAction() || (this.cancelPending ? null : this._nextActionHere());
      if (action) {
        if (action.actionStatus === 'WAITING') {
          action.actionStatus = 'RUNNING';
          this.actionTimer = this._actionDuration(action);
          this.dirty = true;
        }
        var run = Math.min(budget, this.actionTimer);
        this.actionTimer -= run;
        budget -= run;
        if (this.actionTimer <= 1e-9) this._finishAction(action);
        else break;
        continue;
      }
      if (this.cancelPending) continue;

      var next = this.orderNodes[this.orderIndex + 1];
      if (!next) break;                                  // 마지막 노드
      if (!next.released) { this.waitingRelease = true; break; } // 허가 끝
      var occupant = this.world.occupied[next.nodeId];
      if (occupant && occupant !== this) { this.blockedBy = occupant.serialNumber; break; } // 온보드 안전 정지
      this.world.occupied[next.nodeId] = this;
      this.move = { from: this.nodeId, to: next.nodeId, toSeq: next.sequenceId, progress: 0 };
      if (this.charging) { this.charging = false; this._log('충전소를 떠남 → 충전 종료'); }
      this.driving = true;
      this.dirty = true;
    }
    if (this.driving !== wasDriving || this.blockedBy !== blockedBefore) this.dirty = true;
    if (this.dirty || this.sinceState >= this.cfg.stateIntervalSec) this.publishState();
  };

  Robot.prototype._arrive = function () {
    delete this.world.occupied[this.move.from];
    this.nodeId = this.move.to;
    this.lastNodeSequenceId = this.move.toSeq;
    this.orderIndex += 1;
    this.move = null;
    this.soc = Math.max(0, this.soc - this.cfg.drainPerNode);
    if (this.soc <= 0) this._addError('BATTERY_EMPTY', 'FATAL', '배터리가 0% 입니다');
    this.dirty = true;
  };

  Robot.prototype._actionsOfNode = function (node) {
    var states = this.actionStates;
    return (node.actions || []).map(function (a) {
      for (var i = 0; i < states.length; i++) if (states[i].actionId === a.actionId) return { def: a, state: states[i] };
      return null;
    }).filter(Boolean);
  };
  Robot.prototype._runningAction = function () {
    for (var i = 0; i < this.actionStates.length; i++) if (this.actionStates[i].actionStatus === 'RUNNING') return this.actionStates[i];
    return null;
  };
  Robot.prototype._nextActionHere = function () {
    var node = this.orderNodes[this.orderIndex];
    if (!node || !node.released) return null;
    var list = this._actionsOfNode(node);
    for (var i = 0; i < list.length; i++) if (list[i].state.actionStatus === 'WAITING') return list[i].state;
    return null;
  };
  Robot.prototype._actionDef = function (state) {
    for (var i = 0; i < this.orderNodes.length; i++) {
      var acts = this.orderNodes[i].actions || [];
      for (var j = 0; j < acts.length; j++) if (acts[j].actionId === state.actionId) return acts[j];
    }
    return null;
  };
  Robot.prototype._actionDuration = function (state) {
    return state.actionType === 'pick' || state.actionType === 'drop' ? this.cfg.loadActionSec : 0;
  };
  Robot.prototype._finishAction = function (state) {
    var def = this._actionDef(state) || {};
    var p = actionParams(def);
    var status = 'FINISHED';
    switch (state.actionType) {
      case 'pick':
        if (p.loadId && !this.loads.some(function (l) { return l.loadId === p.loadId; })) {
          this.loads.push({ loadId: p.loadId, loadType: p.loadType || 'TOTE' });
        }
        break;
      case 'drop':
        this.loads = p.loadId ? this.loads.filter(function (l) { return l.loadId !== p.loadId; }) : [];
        break;
      case 'startCharging':
        if (this.world.chargers[this.nodeId]) this.charging = true;
        else { status = 'FAILED'; state.resultDescription = this.nodeId + ' 는 충전소가 아닙니다'; }
        break;
      case 'stopCharging':
        this.charging = false;
        break;
      default:
        status = 'FAILED';
        state.resultDescription = '지원하지 않는 액션 ' + state.actionType;
    }
    state.actionStatus = status;
    this.actionTimer = 0;
    this.dirty = true;
    this._log(state.actionType + ' ' + status + (p.loadId ? ' (' + p.loadId + ')' : ''));
  };

  /* ---------- state ---------- */
  Robot.prototype.position = function () {
    var a = this.world.nodes[this.nodeId];
    if (!this.move) return { x: a.x, y: a.y, theta: this.theta || 0 };
    var b = this.world.nodes[this.move.to];
    this.theta = Math.atan2(b.y - a.y, b.x - a.x);
    return { x: a.x + (b.x - a.x) * this.move.progress, y: a.y + (b.y - a.y) * this.move.progress, theta: this.theta };
  };

  Robot.prototype.header = function (counter) {
    counter = counter || 'headerId';
    return {
      headerId: this[counter]++,
      timestamp: this.now().toISOString(),
      version: VERSION,
      manufacturer: this.manufacturer,
      serialNumber: this.serialNumber,
    };
  };

  Robot.prototype.buildState = function () {
    var seq = this.lastNodeSequenceId;
    var pos = this.position();
    var s = this.header();
    s.orderId = this.orderId;
    s.orderUpdateId = this.orderUpdateId;
    s.lastNodeId = this.nodeId;
    s.lastNodeSequenceId = seq;
    s.driving = this.driving;
    s.paused = this.paused;
    s.operatingMode = this.operatingMode;
    s.nodeStates = this.orderNodes.filter(function (n) { return n.sequenceId > seq; })
      .map(function (n) { return { nodeId: n.nodeId, sequenceId: n.sequenceId, released: !!n.released }; });
    s.edgeStates = this.orderEdges.filter(function (e) { return e.sequenceId > seq; })
      .map(function (e) { return { edgeId: e.edgeId, sequenceId: e.sequenceId, released: !!e.released }; });
    s.actionStates = this.actionStates.map(function (a) { return Object.assign({}, a); });
    s.instantActionStates = this.instantActionStates.map(function (a) { return Object.assign({}, a); });
    s.powerSupply = { stateOfCharge: Math.round(this.soc), charging: this.charging };
    s.errors = this.errors.map(function (e) { return Object.assign({}, e); });
    s.loads = this.loads.map(function (l) { return Object.assign({}, l); });
    s.mobileRobotPosition = {
      x: Math.round(pos.x * 100) / 100, y: Math.round(pos.y * 100) / 100,
      theta: Math.round(pos.theta * 1000) / 1000, mapId: this.world.mapId, localized: true,
    };
    return s;
  };

  Robot.prototype.publishState = function () {
    this.dirty = false;
    this.sinceState = 0;
    this.onState(this.buildState());
  };

  Robot.prototype.buildConnection = function (connectionState) {
    var c = this.header('connectionHeaderId');
    c.connectionState = connectionState;
    return c;
  };

  /* 화면에 보여 줄 한 단어. 서버의 표시 상태와 같은 순서로 계산한다 */
  Robot.prototype.summary = function () {
    if (this._hasBlockingError()) return 'ERROR';
    if (this.paused) return 'PAUSED';
    if (this.charging) return 'CHARGING';
    if (this.driving || this._runningAction()) return 'EXECUTING';
    if (this.hasActiveOrder()) return 'BLOCKED';
    return 'IDLE';
  };

  var api = { World: World, Robot: Robot, DEFAULTS: DEFAULTS, VERSION: VERSION, actionParams: actionParams };
  root.Sim = Object.assign(root.Sim || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
