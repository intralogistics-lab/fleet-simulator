/*
 * 창고 지도와 로봇을 2D 로 그린다. 지도는 제공 지도 JSON 을 그대로 읽는다.
 */
(function (root) {
  'use strict';

  var ZONE = { A: ['#17324d', '#3b82c4'], B: ['#163d30', '#34a37a'], C: ['#4a3016', '#d08a3c'] };
  var SPOT = {
    PICK_STATION: '#ea580c', PACK_STATION: '#b45309', STAGING: '#78716c', OUTBOUND_DOCK: '#64748b',
    INBOUND_DOCK: '#0f766e', CHARGING: '#16a34a', PARK_POSITION: '#7c3aed',
  };
  var STATE = {
    IDLE: '#94a3b8', EXECUTING: '#3b82f6', BLOCKED: '#3b82f6', CHARGING: '#22c55e', PAUSED: '#eab308', ERROR: '#dc2626',
    OFFLINE: '#475569', POSITION_UNKNOWN: '#a855f7', UNAVAILABLE: '#64748b',
  };

  function MapView(canvas, map) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.map = map;
    this.nodes = {};
    this.robots = [];
    this.paths = [];
    this.shown = {}; // 로봇별로 화면에 그려진 위치(부드럽게 따라간다)
    this.hover = null;
    this.selected = null;
    var self = this, xs = [], ys = [];
    map.nodes.forEach(function (n) { self.nodes[n.nodeId] = n.nodePosition; xs.push(n.nodePosition.x); ys.push(n.nodePosition.y); });
    this.bounds = { x0: Math.min.apply(null, xs) - 1.6, x1: Math.max.apply(null, xs) + 1.6, y0: Math.min.apply(null, ys) - 1.7, y1: Math.max.apply(null, ys) + 1.9 };
    this.pairs = {};
    map.edges.forEach(function (e) { self.pairs[e.startNodeId + '>' + e.endNodeId] = true; });
    // 양방향 통로: 보관 칸이 붙은 두 노드를 양쪽으로 잇는 엣지가 있는 통로
    var storageNode = {};
    map.locations.forEach(function (l) { if (l.type === 'STORAGE') storageNode[l.nodeId] = true; });
    this.twoWayStorage = {};
    map.edges.forEach(function (e) {
      if (storageNode[e.startNodeId] && storageNode[e.endNodeId] && self.pairs[e.endNodeId + '>' + e.startNodeId]) self.twoWayStorage[e.startNodeId] = true;
    });
    this.cells = []; // 마우스로 가리킬 수 있는 칸
    map.locations.forEach(function (l) {
      var p = self.nodes[l.nodeId];
      if (l.type === 'STORAGE') self.cells.push({ x: p.x + (l.bay % 2 === 0 ? -1 : 1), y: p.y, text: l.code + ' · ' + l.nodeId });
      else self.cells.push({ x: p.x, y: p.y, text: l.code + ' · ' + l.nodeId + ' · ' + l.zone + '존' });
    });
    map.nodes.forEach(function (n) { self.cells.push({ x: n.nodePosition.x, y: n.nodePosition.y, text: n.nodeId, node: true }); });
    canvas.addEventListener('mousemove', function (ev) { self.onMove(ev); });
    canvas.addEventListener('mouseleave', function () { self.hover = null; });
    this.resize();
  }
  var P = MapView.prototype;

  P.resize = function () {
    var rect = this.canvas.getBoundingClientRect();
    var dpr = Math.min(root.devicePixelRatio || 1, 2);
    if (rect.width < 10 || rect.height < 10) return;
    this.w = rect.width; this.h = rect.height; this.dpr = dpr;
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    var b = this.bounds;
    this.unit = Math.min(this.w / (b.x1 - b.x0), this.h / (b.y1 - b.y0));
    this.ox = (this.w - this.unit * (b.x1 - b.x0)) / 2 - b.x0 * this.unit;
    this.oy = (this.h - this.unit * (b.y1 - b.y0)) / 2 - b.y0 * this.unit;
    this.base = null;
  };
  P.X = function (x) { return this.ox + x * this.unit; };
  P.Y = function (y) { return this.oy + y * this.unit; };

  P.onMove = function (ev) {
    var rect = this.canvas.getBoundingClientRect();
    var x = (ev.clientX - rect.left - this.ox) / this.unit, y = (ev.clientY - rect.top - this.oy) / this.unit;
    var best = null;
    for (var i = 0; i < this.cells.length; i++) {
      var c = this.cells[i], d = Math.abs(c.x - x) + Math.abs(c.y - y);
      if (d < 0.6 && (!best || d < best.d || (d === best.d && !c.node))) best = { d: d, c: c };
    }
    this.hover = best ? { x: ev.clientX - rect.left, y: ev.clientY - rect.top, text: best.c.text } : null;
  };

  /* 바뀌지 않는 바탕(선반·길·운영 지점)은 한 번만 그려 둔다 */
  P.drawBase = function () {
    var self = this, U = this.unit, map = this.map;
    var c = document.createElement('canvas');
    c.width = this.canvas.width; c.height = this.canvas.height;
    var g = c.getContext('2d');
    g.scale(this.dpr, this.dpr);
    g.fillStyle = '#0d1117';
    g.fillRect(0, 0, this.w, this.h);
    g.textAlign = 'center'; g.textBaseline = 'middle';

    var aisles = {};
    map.locations.forEach(function (l) {
      if (l.type !== 'STORAGE') return;
      var p = self.nodes[l.nodeId], rx = p.x + (l.bay % 2 === 0 ? -1 : 1);
      g.fillStyle = ZONE[l.zone][0]; g.strokeStyle = ZONE[l.zone][1]; g.lineWidth = 0.6;
      g.beginPath(); g.rect(self.X(rx) - U * 0.44, self.Y(p.y) - U * 0.44, U * 0.88, U * 0.88); g.fill(); g.stroke();
      if (U >= 26) { g.fillStyle = 'rgba(226,232,240,.45)'; g.font = Math.round(U * 0.3) + 'px sans-serif'; g.fillText(String(l.bay).padStart(2, '0'), self.X(rx), self.Y(p.y) + 0.5); }
      aisles[l.aisle] = { x: p.x, zone: l.zone, both: (aisles[l.aisle] && aisles[l.aisle].both) || !!self.twoWayStorage[l.nodeId] };
    });

    // 길: 양방향은 노란 띠, 일방통행은 화살촉
    map.edges.forEach(function (e) {
      var a = self.nodes[e.startNodeId], b = self.nodes[e.endNodeId], two = self.pairs[e.endNodeId + '>' + e.startNodeId];
      if (two && e.startNodeId > e.endNodeId) return;
      if (two) {
        g.strokeStyle = 'rgba(250,204,21,.32)'; g.lineWidth = Math.max(3, U * 0.2); g.lineCap = 'round';
        g.beginPath(); g.moveTo(self.X(a.x), self.Y(a.y)); g.lineTo(self.X(b.x), self.Y(b.y)); g.stroke();
      }
      g.strokeStyle = '#334155'; g.lineWidth = 1.2; g.lineCap = 'butt';
      g.beginPath(); g.moveTo(self.X(a.x), self.Y(a.y)); g.lineTo(self.X(b.x), self.Y(b.y)); g.stroke();
      if (!two) {
        var mx = self.X((a.x + b.x) / 2), my = self.Y((a.y + b.y) / 2), ang = Math.atan2(b.y - a.y, b.x - a.x), s = Math.max(2.5, U * 0.13);
        g.fillStyle = '#64748b';
        g.beginPath();
        g.moveTo(mx + Math.cos(ang) * s, my + Math.sin(ang) * s);
        g.lineTo(mx + Math.cos(ang + 2.5) * s, my + Math.sin(ang + 2.5) * s);
        g.lineTo(mx + Math.cos(ang - 2.5) * s, my + Math.sin(ang - 2.5) * s);
        g.fill();
      }
    });
    g.fillStyle = '#475569';
    map.nodes.forEach(function (n) {
      g.beginPath(); g.arc(self.X(n.nodePosition.x), self.Y(n.nodePosition.y), Math.max(1.2, U * 0.05), 0, 6.3); g.fill();
    });

    map.locations.forEach(function (l) {
      if (l.type === 'STORAGE') return;
      var p = self.nodes[l.nodeId];
      g.fillStyle = SPOT[l.type] || '#64748b';
      roundRect(g, self.X(p.x) - U * 0.43, self.Y(p.y) - U * 0.43, U * 0.86, U * 0.86, U * 0.12); g.fill();
      if (U >= 18) {
        var parts = l.code.split('-');
        g.fillStyle = 'rgba(255,255,255,.92)'; g.font = 'bold ' + Math.round(U * 0.3) + 'px sans-serif';
        g.fillText(parts[0], self.X(p.x), self.Y(p.y) - U * 0.14);
        g.fillText(parts[1], self.X(p.x), self.Y(p.y) + U * 0.2);
      }
    });

    g.font = 'bold ' + Math.max(9, Math.round(U * 0.36)) + 'px sans-serif';
    Object.keys(aisles).forEach(function (k) {
      var a = aisles[k];
      g.fillStyle = ZONE[a.zone][1];
      g.fillText(String(k).padStart(2, '0') + (a.both ? ' ↕' : ''), self.X(a.x), self.Y(self.bounds.y0 + 0.55));
    });
    this.base = c;
  };

  function roundRect(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }

  /* robots: [{ id, x, y, state, blocked, load, exact }]  paths: [{ nodes: [nodeId], color, from }] */
  P.draw = function (dt) {
    if (!this.w) { this.resize(); if (!this.w) return; }
    if (!this.base) this.drawBase();
    var g = this.ctx, self = this, U = this.unit;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(this.base, 0, 0);
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    this.paths.forEach(function (p) {
      var pts = p.nodes.map(function (id) { return self.nodes[id]; }).filter(Boolean);
      if (pts.length < 2) return;
      g.strokeStyle = p.color || 'rgba(96,165,250,.55)'; g.lineWidth = Math.max(2, U * 0.12); g.lineJoin = 'round'; g.lineCap = 'round';
      g.globalAlpha = p.dim ? 0.3 : 0.75;
      g.beginPath();
      pts.forEach(function (pt, i) { if (i) g.lineTo(self.X(pt.x), self.Y(pt.y)); else g.moveTo(self.X(pt.x), self.Y(pt.y)); });
      g.stroke();
      g.globalAlpha = 1;
    });

    var blink = (Date.now() % 1000) < 500, alive = {};
    this.robots.forEach(function (r) {
      alive[r.id] = true;
      var s = self.shown[r.id];
      if (!s || r.exact) s = self.shown[r.id] = { x: r.x, y: r.y };
      else {
        // 서버가 알려 준 노드로 부드럽게 따라간다(로봇 속도보다 조금 빠르게)
        var dx = r.x - s.x, dy = r.y - s.y, dist = Math.sqrt(dx * dx + dy * dy), step = 6 * (dt || 0.016);
        if (dist > 6 || dist <= step) { s.x = r.x; s.y = r.y; } else { s.x += dx / dist * step; s.y += dy / dist * step; }
      }
      var x = self.X(s.x), y = self.Y(s.y), rad = U * 0.36;
      if (r.id === self.selected) { g.strokeStyle = '#f8fafc'; g.lineWidth = 2; g.beginPath(); g.arc(x, y, rad + 5, 0, 6.3); g.stroke(); }
      if (r.blocked && blink) { g.strokeStyle = '#f87171'; g.lineWidth = 3; g.beginPath(); g.arc(x, y, rad + 2.5, 0, 6.3); g.stroke(); }
      g.fillStyle = STATE[r.state] || '#94a3b8';
      g.beginPath(); g.arc(x, y, rad, 0, 6.3); g.fill();
      g.strokeStyle = '#0d1117'; g.lineWidth = 1.5; g.stroke();
      if (r.state === 'OFFLINE') { g.strokeStyle = '#cbd5e1'; g.setLineDash([3, 3]); g.beginPath(); g.arc(x, y, rad, 0, 6.3); g.stroke(); g.setLineDash([]); }
      g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.font = 'bold ' + Math.max(8, Math.round(U * 0.34)) + 'px sans-serif';
      g.fillText(r.id.replace(/^AMR-/, ''), x, y + 0.5);
      if (r.load) {
        g.fillStyle = '#fde68a'; g.strokeStyle = '#0d1117'; g.lineWidth = 1;
        g.beginPath(); g.rect(x + rad * 0.35, y - rad * 1.25, rad * 0.9, rad * 0.9); g.fill(); g.stroke();
      }
    });
    Object.keys(this.shown).forEach(function (id) { if (!alive[id]) delete self.shown[id]; });

    if (this.hover) {
      g.font = '12px sans-serif';
      var tw = g.measureText(this.hover.text).width + 14, tx = Math.min(this.hover.x + 12, this.w - tw - 4), ty = Math.max(this.hover.y - 30, 4);
      g.fillStyle = 'rgba(15,23,42,.95)'; g.strokeStyle = '#475569'; g.lineWidth = 1;
      roundRect(g, tx, ty, tw, 22, 5); g.fill(); g.stroke();
      g.fillStyle = '#e2e8f0'; g.textAlign = 'left'; g.textBaseline = 'middle';
      g.fillText(this.hover.text, tx + 7, ty + 11.5);
    }
  };

  root.Sim = Object.assign(root.Sim || {}, { MapView: MapView, STATE_COLOR: STATE });
})(typeof globalThis !== 'undefined' ? globalThis : this);
