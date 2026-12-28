/*
 * 3D 관제 화면을 관제 탭 안에 띄운다.
 * 3D 화면은 별도 문서(src/view3d)이고, 지도와 FleetState 를 메시지로 받아 그리기만 한다.
 */
(function (root) {
  'use strict';
  var Sim = root.Sim = root.Sim || {};

  var TYPE = { CHARGING: 'CHARGING_STATION' }; // 3D 화면이 쓰는 이름으로 바꿀 것만 적는다

  /* 제공 지도(JSON) → 3D 화면이 받는 지도 */
  function toViewMap(map) {
    var pos = {};
    map.nodes.forEach(function (n) { pos[n.nodeId] = n.nodePosition; });
    return {
      mapId: map.mapId,
      nodes: map.nodes.map(function (n) { return { nodeId: n.nodeId, x: n.nodePosition.x, y: n.nodePosition.y }; }),
      edges: map.edges,
      locations: map.locations.filter(function (l) { return pos[l.nodeId]; }).map(function (l) {
        var p = pos[l.nodeId], out = { code: l.code, type: TYPE[l.type] || l.type, nodeId: l.nodeId, zone: l.zone };
        if (l.type === 'STORAGE') { out.x = p.x + (l.bay % 2 === 0 ? -1 : 1); out.y = p.y; out.capacity = 6; } // 왼쪽 짝수, 오른쪽 홀수
        return out;
      }),
    };
  }

  /* FleetState → 3D 화면이 받는 상태 */
  function toViewWorld(fs, this_locations) {
    fs = fs || {}; this_locations = this_locations || [];
    var orderBy = {};
    (fs.orders || []).forEach(function (o) { orderBy[o.id] = o; });
    return {
      vehicles: (fs.robots || []).map(function (r) {
        var o = orderBy[r.currentOrderId], rest = [];
        if (o && o.path) { var at = o.path.lastIndexOf(r.lastNodeId); rest = o.path.slice(at + 1); }
        var executing = r.displayState === 'EXECUTING';
        return {
          serialNumber: r.serialNumber,
          loadUnitType: 'TOTE',
          state: r.displayState === 'POSITION_UNKNOWN' ? 'OFFLINE' : r.displayState,
          subState: executing ? (r.blocked ? 'BLOCKED' : 'MOVING') : null,
          lastNodeId: r.lastNodeId,
          batteryCharge: r.stateOfCharge,
          charging: r.displayState === 'CHARGING',
          paused: r.displayState === 'PAUSED',
          transportOrderId: r.currentOrderId || null,
          loadUnitId: r.loadUnitId || null,
          nodeStates: rest.map(function (id) { return { nodeId: id, released: false }; }), // FleetState 에는 허가 여부가 없다
          errors: r.displayState === 'ERROR' ? [{ errorType: 'error', errorLevel: 'FATAL' }] : [],
        };
      }),
      transportOrders: (fs.orders || []).map(function (o) {
        return { id: o.id, type: o.type, from: o.from, to: o.to, status: o.state, vehicleId: o.robot, loadUnitId: o.loadUnitId };
      }),
      alarms: (fs.alarms || []).map(function (a) { return { id: a.id, priority: a.priority, message: a.message, vehicleId: a.robot, status: 'ACTIVE' }; }),
      customerOrders: [], loadUnits: [], locations: this_locations, inventoryEvents: [], metrics: {},
    };
  }

  function View3D(holder, map, options) {
    var self = this;
    this.holder = holder; this.map = toViewMap(map);
    // FleetState 에는 재고가 없다. 선반이 비어 보이지 않게 칸마다 상자 네 개를 그려 둔다(장식).
    this.shelves = this.map.locations.filter(function (l) { return l.type === 'STORAGE'; }).map(function (l) { return { code: l.code, loadUnits: 4 }; }); this.ready = false; this.frame = null;
    this.options = options || 'embed=1&tier=mid';
    this._onMessage = function (ev) {
      if (!self.frame || ev.source !== self.frame.contentWindow || !ev.data || ev.data.type !== 'view3d-ready') return;
      self.ready = true;
      self.frame.contentWindow.postMessage({ type: 'map', map: self.map }, '*');
      if (self.last) self.update(self.last);
    };
  }
  View3D.available = function () { return typeof root.__VIEW3D__ === 'string' && root.__VIEW3D__.length > 0; };
  View3D.prototype.open = function () {
    if (this.frame) return;
    root.addEventListener('message', this._onMessage);
    var f = this.frame = document.createElement('iframe');
    f.className = 'view3d'; f.title = '3D 관제 화면';
    f.srcdoc = root.__VIEW3D__.replace('/*__OPTIONS__*/', this.options);
    this.holder.appendChild(f);
  };
  View3D.prototype.close = function () {
    if (!this.frame) return;
    root.removeEventListener('message', this._onMessage);
    this.frame.remove(); this.frame = null; this.ready = false;
  };
  View3D.prototype.update = function (fleetState) {
    this.last = fleetState;
    if (this.ready && this.frame) this.frame.contentWindow.postMessage({ type: 'world', world: toViewWorld(fleetState, this.shelves) }, '*');
  };

  Sim.View3D = View3D; Sim.toViewMap = toViewMap; Sim.toViewWorld = toViewWorld;
  if (typeof module !== 'undefined' && module.exports) module.exports = { toViewMap: toViewMap, toViewWorld: toViewWorld };
})(typeof globalThis !== 'undefined' ? globalThis : this);
