/*
 * 화면: 로봇 탭(가상 로봇), 관제 화면 탭, 작업자 패널 탭, 시나리오 탭.
 * 관제 화면과 작업자 패널은 서버가 준 FleetState 만 그린다. 스스로 판단하지 않는다.
 */
(function () {
  'use strict';
  var Sim = window.Sim, map = window.WAREHOUSE_MAP;
  var $ = function (id) { return document.getElementById(id); };
  var query = new URLSearchParams(location.search);

  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'class') n.className = attrs[k];
      else if (k === 'text') n.textContent = attrs[k];
      else if (k === 'onclick') n.addEventListener('click', attrs[k]);
      else n.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) n.appendChild(c); });
    return n;
  }
  function setText(node, text) { text = text == null ? '' : String(text); if (node.textContent !== text) node.textContent = text; }
  function setClass(node, name) { if (node.className !== name) node.className = name; }

  /* 목록을 키로 맞춰 갱신한다. 버튼을 매번 새로 만들면 누르는 도중에 사라져 클릭이 먹지 않는다 */
  function syncList(container, items, key, create, update, emptyText) {
    var store = container._items || (container._items = {});
    var seen = {};
    items.forEach(function (item, i) {
      var k = key(item), entry = store[k];
      if (!entry) { entry = store[k] = create(item); }
      seen[k] = true;
      update(entry, item);
      if (container.children[i] !== entry.node) container.insertBefore(entry.node, container.children[i] || null);
    });
    Object.keys(store).forEach(function (k) { if (!seen[k]) { store[k].node.remove(); delete store[k]; } });
    var empty = container._empty || (container._empty = el('div', { class: 'empty', text: emptyText || '없음' }));
    if (emptyText && empty.textContent !== emptyText) empty.textContent = emptyText;
    if (!items.length) { if (!empty.parentNode) container.appendChild(empty); } else if (empty.parentNode) empty.remove();
  }

  /* ---------- 설정 ---------- */
  var DEFAULTS = { brokerUrl: 'ws://localhost:9001', team: 't01', brokerPass: '', robotCount: 3, seed: 1, robotSpeed: 2, drainPerNode: 0.1,
    apiBase: 'http://localhost:8080', wsUrl: 'ws://localhost:8080/ws', jwt: '', cancelPath: '/api/transport-orders/{id}/cancel', operatorId: 'op-01' };
  var FIELDS = ['brokerUrl', 'team', 'brokerPass', 'robotCount', 'seed', 'robotSpeed', 'drainPerNode', 'apiBase', 'wsUrl', 'jwt', 'cancelPath', 'operatorId'];
  var settings = Object.assign({}, DEFAULTS);
  try { Object.assign(settings, JSON.parse(localStorage.getItem('fleet-simulator') || '{}')); } catch (e) { /* 저장소를 못 쓰는 환경 */ }
  [['broker', 'brokerUrl'], ['team', 'team'], ['robots', 'robotCount'], ['seed', 'seed'], ['api', 'apiBase'], ['ws', 'wsUrl']].forEach(function (p) {
    if (query.has(p[0])) settings[p[1]] = query.get(p[0]);
  });
  FIELDS.forEach(function (f) { $(f).value = settings[f]; });
  function readSettings() {
    FIELDS.forEach(function (f) { settings[f] = $(f).value.trim(); });
    settings.robotCount = Math.max(1, Math.min(12, parseInt(settings.robotCount, 10) || 3));
    settings.seed = parseInt(settings.seed, 10) || 1;
    settings.robotSpeed = Math.max(0.5, Math.min(10, parseFloat(settings.robotSpeed) || DEFAULTS.robotSpeed));
    var drain = parseFloat(settings.drainPerNode);
    settings.drainPerNode = isNaN(drain) ? DEFAULTS.drainPerNode : Math.max(0, Math.min(5, drain));
    settings.cancelPath = settings.cancelPath || DEFAULTS.cancelPath;
    try { localStorage.setItem('fleet-simulator', JSON.stringify(settings)); } catch (e) { /* 무시 */ }
  }

  /* ---------- 상태 ---------- */
  var S = { mode: null, fleet: null, demo: null, server: null, run: null, fleetState: null, stateAt: 0, selected: null,
    blockedSince: {}, lastScan: {}, hiddenAt: 0 };
  $('mapId').textContent = map.mapId;
  var robotMap = new Sim.MapView($('robotMap'), map);
  var controlMap = new Sim.MapView($('controlMap'), map);
  window.addEventListener('resize', function () { robotMap.resize(); controlMap.resize(); });

  // 관제 탭의 2D / 3D 전환. 3D 는 켤 때만 만들고, 끄면 없앤다(그리는 비용이 크다).
  var view3d = Sim.View3D && Sim.View3D.available() ? new Sim.View3D($('controlStage'), map) : null;
  if (!view3d) $('viewSwitch').hidden = true;
  function setView(kind) {
    if (!view3d) return;
    if (kind === '3d') { view3d.open(); view3d.update(S.fleetState || {}); } else view3d.close();
    $('controlLegend').hidden = kind === '3d';
    Array.prototype.forEach.call($('viewSwitch').children, function (b) { b.classList.toggle('on', b.dataset.view === kind); });
    try { localStorage.setItem('fleet-simulator-view', kind); } catch (e) { /* 저장 못 해도 동작에는 지장 없다 */ }
  }
  $('viewSwitch').addEventListener('click', function (ev) { if (ev.target.dataset.view) setView(ev.target.dataset.view); });

  /* ---------- 탭 ---------- */
  var currentTab = 'robots';
  function showTab(name) {
    currentTab = name;
    Array.prototype.forEach.call($('tabs').children, function (b) { b.classList.toggle('on', b.dataset.tab === name); });
    ['robots', 'control', 'worker', 'scenario'].forEach(function (t) { $('tab-' + t).classList.toggle('on', t === name); });
    robotMap.resize(); controlMap.resize();
  }
  $('tabs').addEventListener('click', function (ev) { if (ev.target.dataset.tab) showTab(ev.target.dataset.tab); });
  $('openSetup').addEventListener('click', function () {
    if (S.mode) { stop(); } else { $('setup').hidden = !$('setup').hidden; robotMap.resize(); controlMap.resize(); }
  });

  /* ---------- 서버 연결: REST + STOMP ---------- */
  function HttpServer(cfg, onState) {
    this.base = cfg.apiBase.replace(/\/+$/, '');
    this.wsUrl = cfg.wsUrl;
    this.token = cfg.jwt;
    this.onState = onState;
    this.status = 'down'; // ws · poll · down
    this.lastPush = 0;
    this.closed = false;
    this.connect();
    var self = this;
    this.timer = setInterval(function () { self.poll(); }, 1000);
    this.poll();
  }
  /* opts.auth === false 면 토큰을 붙이지 않는다(로그인, 결제 콜백). 10초 안에 답이 없으면 실패로 본다 */
  HttpServer.prototype.request = function (method, path, body, opts) {
    var headers = { 'Content-Type': 'application/json' };
    if (this.token && !(opts && opts.auth === false)) headers.Authorization = 'Bearer ' + this.token;
    var abort = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = abort ? setTimeout(function () { abort.abort(); }, 10000) : null;
    return fetch(this.base + path, { method: method, headers: headers, body: body == null ? undefined : JSON.stringify(body), signal: abort ? abort.signal : undefined })
      .then(function (res) {
        return res.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) { data = { message: text.slice(0, 200) }; }
          clearTimeout(timer);
          return { status: res.status, body: data };
        });
      })
      .catch(function (err) { return { status: 0, body: { message: '서버에 닿지 않습니다. 주소와 CORS 설정을 확인하세요 (' + err.message + ')' } }; });
  };
  /* WebSocket 이 끊겨 있으면 1초마다 GET /api/fleet/state 로 읽는다 */
  HttpServer.prototype.poll = function () {
    var self = this;
    if (this.closed || (this.status === 'ws' && Date.now() - this.lastPush < 3000)) return;
    this.request('GET', '/api/fleet/state').then(function (r) {
      if (self.closed) return;
      if (r.status === 200 && r.body) { if (self.status !== 'ws') self.status = 'poll'; self.error = ''; self.onState(r.body); }
      else { if (self.status !== 'ws') self.status = 'down'; self.error = r.status ? 'GET /api/fleet/state → ' + r.status : r.body.message; }
    });
  };
  HttpServer.prototype.connect = function () {
    var self = this, ws, buffer = '';
    if (this.closed || !this.wsUrl) return;
    try { ws = new WebSocket(this.wsUrl, ['v12.stomp', 'v11.stomp', 'v10.stomp']); } catch (e) { return; }
    this.ws = ws;
    var frame = function (command, headers) {
      ws.send(command + '\n' + Object.keys(headers).map(function (k) { return k + ':' + headers[k]; }).join('\n') + '\n\n\0');
    };
    ws.onopen = function () {
      var h = { 'accept-version': '1.1,1.2', 'heart-beat': '0,0' };
      if (self.token) h.Authorization = 'Bearer ' + self.token;
      frame('CONNECT', h);
    };
    ws.onmessage = function (ev) {
      buffer += typeof ev.data === 'string' ? ev.data : '';
      var parts = buffer.split('\0');
      buffer = parts.pop();
      parts.forEach(function (raw) {
        raw = raw.replace(/^\n+/, '');
        var split = raw.indexOf('\n\n'), head = split < 0 ? raw : raw.slice(0, split), body = split < 0 ? '' : raw.slice(split + 2);
        var command = head.split('\n')[0];
        if (command === 'CONNECTED') frame('SUBSCRIBE', { id: 'fleet', destination: '/topic/fleet', ack: 'auto' });
        else if (command === 'MESSAGE') {
          try { self.status = 'ws'; self.lastPush = Date.now(); self.error = ''; self.onState(JSON.parse(body)); } catch (e) { self.error = '/topic/fleet 메시지가 JSON 이 아닙니다'; }
        }
      });
    };
    ws.onclose = function () {
      if (self.ws === ws) { if (self.status === 'ws') self.status = 'down'; setTimeout(function () { self.connect(); }, 3000); }
    };
    ws.onerror = function () { /* onclose 에서 다시 붙는다 */ };
  };
  HttpServer.prototype.close = function () { this.closed = true; clearInterval(this.timer); if (this.ws) { var w = this.ws; this.ws = null; w.close(); } };

  /* 데모: 페이지 안의 작은 서버를 직접 부른다 */
  function DemoClient(demo) { this.demo = demo; this.status = 'demo'; this.token = ''; }
  DemoClient.prototype.request = function (method, path, body) { return Promise.resolve(this.demo.handle(method, path, body)); };
  DemoClient.prototype.close = function () {};

  function onFleetState(state) { S.fleetState = state; S.stateAt = Date.now(); if (view3d) view3d.update(state); }

  /* ---------- 시작·중지 ---------- */
  /* 위쪽 JWT 칸은 실행 중에도 바꿀 수 있다 */
  $('jwt').addEventListener('input', function () {
    settings.jwt = this.value.trim();
    if (S.server) S.server.token = settings.jwt;
    try { localStorage.setItem('fleet-simulator', JSON.stringify(settings)); } catch (e) { /* 무시 */ }
  });

  /* over: 시나리오가 정하는 값 { robots, speed, loadUnits, msg } */
  function start(mode, over) {
    readSettings();
    over = over || {};
    var msg = $(over.msg || 'setupMsg'), factor = over.speed || 1;
    var robotCount = over.robots || settings.robotCount;
    var base = Sim.DEFAULTS;
    var config = { speed: settings.robotSpeed * factor, drainPerNode: settings.drainPerNode,
      loadActionSec: base.loadActionSec / factor, chargePerSec: base.chargePerSec * factor };
    msg.textContent = '';
    if (mode !== 'view') {
      var transport;
      if (mode === 'demo') transport = { type: 'loop', broker: new Sim.LoopBroker() };
      else {
        if (!/^wss?:\/\//.test(settings.brokerUrl)) { msg.textContent = '브로커 주소는 ws:// 로 시작해야 합니다(예: ws://localhost:9001)'; return false; }
        if (!settings.team) { msg.textContent = '팀 계정을 넣으세요'; return false; }
        transport = { type: 'mqtt', mqtt: window.mqtt, url: settings.brokerUrl, username: settings.team, password: settings.brokerPass };
      }
      S.fleet = new Sim.Fleet(map, { team: settings.team || 'demo', robots: robotCount, seed: settings.seed, transport: transport, onLog: appendLog, config: config });
      if (mode === 'demo') {
        S.demo = new Sim.DemoServer(map, { conn: transport.broker, team: S.fleet.team, seed: settings.seed,
          robots: S.fleet.robots.map(function (r) { return r.serialNumber; }),
          loadUnits: over.loadUnits, config: over.loadUnits ? { orderIntervalSec: 0 } : null });
      }
      S.fleet.start();
      var filter = $('logFilter');
      filter.length = 1;
      S.fleet.robots.forEach(function (r) { filter.appendChild(el('option', { value: r.serialNumber, text: r.serialNumber })); });
    }
    S.server = mode === 'demo' ? new DemoClient(S.demo) : new HttpServer(settings, onFleetState);
    S.mode = mode;
    $('setup').hidden = true;
    $('openSetup').textContent = '중지';
    if (!over.keepTab) showTab(mode === 'view' ? 'control' : 'robots');
    return true;
  }
  function stop() {
    if (S.run) S.run.stop();
    if (S.fleet) S.fleet.stop();
    if (S.server) S.server.close();
    S.mode = null; S.fleet = null; S.demo = null; S.server = null; S.fleetState = null; S.blockedSince = {};
    // 끝난 시나리오의 리포트는 남겨 둔다
    $('setup').hidden = false;
    $('openSetup').textContent = '설정';
    $('log').textContent = '';
  }
  $('startAll').addEventListener('click', function () { start('robots'); });
  $('startView').addEventListener('click', function () { start('view'); });
  $('startDemo').addEventListener('click', function () { start('demo'); });
  // 데모용 서버는 simulator-demo.html 에만 들어 있다. 없으면 데모 버튼을 감춘다
  var HAS_DEMO = typeof Sim.DemoServer === 'function';
  if (!HAS_DEMO) { $('startDemo').hidden = true; $('scnDemo').hidden = true; }
  window.addEventListener('beforeunload', function () { if (S.fleet) S.fleet.stop(); });

  /* ---------- 시간 진행 ---------- */
  var lastTick = performance.now();
  function tick() {
    var now = performance.now(), dt = Math.min(5, (now - lastTick) / 1000);
    lastTick = now;
    for (var t = dt; t > 1e-6; t -= 0.1) {
      var step = Math.min(0.1, t);
      if (S.fleet) S.fleet.tick(step);
      if (S.demo) S.demo.tick(step);
      if (S.run) S.run.tick(step);
    }
  }
  // 탭이 뒤로 가도 늦어지지 않게 타이머를 워커에 둔다. 워커를 못 만들면 일반 타이머로 돈다
  try {
    var worker = new Worker(URL.createObjectURL(new Blob(['setInterval(function(){postMessage(0)},50)'], { type: 'text/javascript' })));
    worker.onmessage = tick;
    worker.onerror = function () { setInterval(tick, 50); };
  } catch (e) { setInterval(tick, 50); }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { S.hiddenAt = Date.now(); return; }
    if (S.fleet && S.hiddenAt && Date.now() - S.hiddenAt > 5000) {
      $('hiddenWarn').hidden = false;
      setTimeout(function () { $('hiddenWarn').hidden = true; }, 12000);
    }
  });

  /* ---------- 로그 ---------- */
  function appendLog(entry) {
    var box = $('log');
    var line = el('div', { 'data-serial': entry.serial, class: /FATAL/.test(entry.text) ? 'e' : /WARNING|거부|오류/.test(entry.text) ? 'w' : '' }, [
      el('time', { text: entry.time.toTimeString().slice(0, 8) }), el('b', { text: entry.serial }), document.createTextNode(entry.text)]);
    var f = $('logFilter').value;
    if (f && f !== entry.serial) line.hidden = true;
    var stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
    box.appendChild(line);
    while (box.children.length > 300) box.firstChild.remove();
    if (stick) box.scrollTop = box.scrollHeight;
  }
  $('logFilter').addEventListener('change', function () {
    var f = this.value;
    Array.prototype.forEach.call($('log').children, function (line) { line.hidden = !!f && line.dataset.serial !== f; });
  });
  $('logClear').addEventListener('click', function () { $('log').textContent = ''; });

  /* ---------- 로봇 탭 ---------- */
  function stateTag(state) {
    var t = el('span', { class: 'tag' });
    t._set = function (s) { setText(t, s); t.style.background = Sim.STATE_COLOR[s] || '#94a3b8'; t.style.color = s === 'IDLE' || s === 'PAUSED' || s === 'CHARGING' ? '#0d1117' : '#fff'; };
    t._set(state);
    return t;
  }
  function select(serial) { S.selected = S.selected === serial ? null : serial; robotMap.selected = controlMap.selected = S.selected; }

  function createRobotCard(r) {
    var e = { state: stateTag('IDLE'), link: el('span', { class: 'tag line' }), sub: el('div', { class: 'sub' }), fill: el('i'), soc: el('span', { class: 'muted' }) };
    var serial = r.serialNumber, f = function () { return S.fleet; };
    e.offline = el('button', { onclick: function () { f().setOffline(serial, f().links[serial].status !== 'offline'); } });
    e.fatal = el('button', { onclick: function () { if (f().robot(serial)._hasBlockingError()) f().recover(serial); else f().injectFatal(serial); } });
    e.stall = el('button', { onclick: function () { f().setStalled(serial, !f().robot(serial).stalled); } });
    e.node = el('div', { class: 'item' }, [
      el('div', { class: 'head', onclick: function () { select(serial); } }, [el('b', { text: serial }), e.state, el('span', { class: 'right' }, [e.soc, e.link])]),
      el('div', { class: 'bar' }, [e.fill]), e.sub,
      el('div', { class: 'btns' }, [e.offline, e.fatal, e.stall, el('button', { text: '재부팅', onclick: function () { f().reboot(serial); } })]),
    ]);
    return e;
  }
  function updateRobotCard(e, r) {
    var link = S.fleet.links[r.serialNumber].status, sum = r.summary();
    e.state._set(sum === 'BLOCKED' ? 'EXECUTING' : sum);
    setText(e.link, link === 'online' ? '연결됨' : link === 'connecting' ? '연결 중' : '끊김');
    setText(e.soc, Math.round(r.soc) + '%');
    e.fill.style.width = r.soc + '%';
    setClass(e.fill, r.soc < 20 ? 'low' : '');
    var parts = [r.nodeId];
    if (r.orderId) parts.push('오더 ' + r.orderId + (r.hasActiveOrder() ? '' : ' (끝남)'));
    if (r.loads.length) parts.push('상자 ' + r.loads.map(function (l) { return l.loadId; }).join(','));
    if (r.blockedBy) parts.push(r.blockedBy + ' 에 막혀 대기');
    else if (r.waitingRelease) parts.push('허가 대기');
    if (r.stalled) parts.push('일시 멈춤');
    r.errors.forEach(function (x) { parts.push(x.errorLevel + ' ' + x.errorType); });
    setText(e.sub, parts.join(' · '));
    setText(e.offline, link === 'offline' ? '다시 연결' : '오프라인');
    setText(e.fatal, r._hasBlockingError() ? '오류 복구' : 'FATAL 오류');
    setText(e.stall, r.stalled ? '멈춤 해제' : '일시 멈춤');
    setClass(e.offline, link === 'offline' ? 'active' : '');
    setClass(e.fatal, r._hasBlockingError() ? 'active' : '');
    setClass(e.stall, r.stalled ? 'active' : '');
    setClass(e.node, 'item' + (S.selected === r.serialNumber ? ' sel' : ''));
  }

  /* ---------- 관제 화면 탭 ---------- */
  function act(method, path, body, target) {
    var box = $(target || 'controlMsg');
    if (!S.server) return Promise.resolve(null);
    setText(box, method + ' ' + path + ' …'); setClass(box, 'msg');
    return S.server.request(method, path, body).then(function (r) {
      var ok = r.status >= 200 && r.status < 300;
      var detail = r.body && (r.body.message || r.body.error) ? ' ' + (r.body.message || r.body.error) : '';
      setText(box, method + ' ' + path + ' → ' + (r.status || '응답 없음') + detail);
      setClass(box, 'msg ' + (ok ? 'ok' : 'bad'));
      return r;
    });
  }
  $('fleetPause').addEventListener('click', function () { act('POST', '/api/fleet/pause'); });
  $('fleetResume').addEventListener('click', function () { act('POST', '/api/fleet/resume'); });

  function createCtlRobot(r) {
    var serial = r.serialNumber;
    var e = { state: stateTag('IDLE'), blocked: el('span', { class: 'tag HIGH', text: '대기' }), soc: el('span', { class: 'muted' }), sub: el('div', { class: 'sub' }) };
    e.node = el('div', { class: 'item' }, [
      el('div', { class: 'head', onclick: function () { select(serial); } }, [el('b', { text: serial }), e.state, e.blocked, el('span', { class: 'right' }, [e.soc])]),
      e.sub,
      el('div', { class: 'btns' }, [
        el('button', { text: '정지', onclick: function () { act('POST', '/api/robots/' + encodeURIComponent(serial) + '/pause'); } }),
        el('button', { text: '재개', onclick: function () { act('POST', '/api/robots/' + encodeURIComponent(serial) + '/resume'); } })]),
    ]);
    return e;
  }
  function updateCtlRobot(e, r) {
    e.state._set(r.displayState || '?');
    e.blocked.hidden = !r.blocked;
    setText(e.soc, r.stateOfCharge == null ? '' : r.stateOfCharge + '%');
    setText(e.sub, [r.lastNodeId || '위치 모름', r.currentOrderId ? '오더 ' + r.currentOrderId : null, r.loadUnitId ? '상자 ' + r.loadUnitId : null].filter(Boolean).join(' · '));
    setClass(e.node, 'item' + (S.selected === r.serialNumber ? ' sel' : ''));
  }
  function createOrder(o) {
    var e = { type: el('span', { class: 'tag line' }), state: el('span', { class: 'tag line' }), sub: el('div', { class: 'sub' }) };
    e.node = el('div', { class: 'item' }, [
      el('div', { class: 'head' }, [el('b', { text: o.id }), e.type, e.state, el('span', { class: 'right' }, [
        el('button', { class: 'tiny', text: '취소', onclick: function () { act('POST', settings.cancelPath.replace('{id}', encodeURIComponent(o.id))); } })])]),
      e.sub]);
    return e;
  }
  function updateOrder(e, o) {
    setText(e.type, o.type); setText(e.state, o.state);
    setText(e.sub, [o.robot || '로봇 없음', (o.from || '현재 위치') + ' → ' + (o.to || '?'), o.loadUnitId].filter(Boolean).join(' · '));
  }
  function createAlarm(a) {
    var e = { pri: el('span', { class: 'tag' }), msg: el('div', { class: 'sub' }), at: el('span', { class: 'muted' }) };
    e.node = el('div', { class: 'item' }, [
      el('div', { class: 'head' }, [e.pri, e.at, el('span', { class: 'right' }, [
        el('button', { class: 'tiny', text: '확인', onclick: function () { act('POST', '/api/alarms/' + encodeURIComponent(a.id) + '/ack'); } })])]),
      e.msg]);
    return e;
  }
  function updateAlarm(e, a) {
    setText(e.pri, a.priority); setClass(e.pri, 'tag ' + (a.priority || ''));
    setText(e.msg, a.message);
    setText(e.at, a.raisedAt ? String(a.raisedAt).slice(11, 19) : '');
  }
  function createStation(s) {
    var e = { count: el('span', { class: 'right muted' }) };
    e.node = el('div', { class: 'item' }, [el('div', { class: 'head' }, [el('b', { text: s.code }), e.count])]);
    return e;
  }
  function updateStation(e, s) { setText(e.count, '도착 ' + (s.ready || []).length + ' · 오는 중 ' + (s.incoming || 0)); }

  /* ---------- 작업자 패널 ---------- */
  /* wrong: 일부러 틀린 값을 넣어 보낸다 { loadUnitId } 또는 { qty } */
  function confirmPick(item, scanId, wrong) {
    readSettings();
    scanId = scanId || 'scan-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    S.lastScan[item.pickTaskId] = scanId;
    var body = { loadUnitId: item.loadUnitId, sku: item.sku, qty: item.qty, scanId: scanId, operatorId: settings.operatorId };
    return act('POST', '/api/pick-tasks/' + encodeURIComponent(item.pickTaskId) + '/confirm', Object.assign(body, wrong || {}), 'workerMsg');
  }
  function createWorkerStation(s) {
    var e = { count: el('span'), list: el('div') };
    e.node = el('div', { class: 'station' }, [el('h4', {}, [document.createTextNode(s.code), e.count]), e.list]);
    return e;
  }
  function updateWorkerStation(e, s) {
    var ready = s.ready || [];
    setText(e.count, '도착 ' + ready.length + ' · 오는 중 ' + (s.incoming || 0));
    syncList(e.list, ready, function (t) { return t.pickTaskId; }, function (t) {
      var w = { what: el('div', { class: 'what' }) };
      w.node = el('div', { class: 'tote' }, [
        el('div', { class: 'id', text: t.loadUnitId + ' · ' + t.pickTaskId }), w.what,
        el('div', { class: 'btns' }, [
          el('button', { class: 'primary', text: '확정', onclick: function () { confirmPick(w.item); } }),
          el('button', { text: '같은 스캔 두 번', title: '같은 scanId 로 두 번 보냅니다', onclick: function () {
            var id = 'scan-' + Date.now().toString(36) + '-twice';
            confirmPick(w.item, id).then(function () { confirmPick(w.item, id); });
          } }),
          el('button', { text: '틀린 상자', title: '다른 상자 ID 로 확정을 보냅니다(서버는 400 으로 거절해야 합니다)', onclick: function () { confirmPick(w.item, null, { loadUnitId: 'TOTE-9999' }); } }),
          el('button', { text: '틀린 수량', title: '수량을 하나 더해 확정을 보냅니다(서버는 400 으로 거절해야 합니다)', onclick: function () { confirmPick(w.item, null, { qty: w.item.qty + 1 }); } })])]);
      return w;
    }, function (w, t) { w.item = t; setText(w.what, t.sku + ' × ' + t.qty); }, '도착한 상자가 없습니다');
  }

  /* ---------- 로봇 찾기 ---------- */
  $('robotFind').addEventListener('input', function () {
    var q = this.value.trim().toUpperCase(), robots = (S.fleetState && S.fleetState.robots) || [];
    var hit = q ? robots.filter(function (r) { return String(r.serialNumber).toUpperCase().indexOf(q) >= 0; })[0] : null;
    if (!q) { setClass(this, 'find'); return; } // 칸을 비웠을 때는 눌러서 고른 로봇을 그대로 둔다
    S.selected = hit ? hit.serialNumber : null;
    robotMap.selected = controlMap.selected = S.selected;
    setClass(this, 'find' + (q && !hit ? ' miss' : ''));
    var entry = hit && $('ctlRobots')._items && $('ctlRobots')._items[hit.serialNumber];
    if (entry) entry.node.scrollIntoView({ block: 'nearest' });
  });

  /* ---------- 시나리오 ---------- */
  var SCN = window.SCENARIOS || { list: [], seed: [] };
  SCN.list.forEach(function (s) { $('scnId').appendChild(el('option', { value: s.id, text: s.name + ' · 로봇 ' + s.robots + '대 · 주문 ' + s.orders.length + '건' })); });
  function scenarioById(id) { return SCN.list.filter(function (s) { return s.id === id; })[0]; }
  function describeScenario() {
    var s = scenarioById($('scnId').value);
    if (!s) return;
    var lines = s.orders.reduce(function (n, o) { return n + o.lines.length; }, 0);
    setText($('scnInfo'), s.note + '. 주문 라인 ' + lines + '개, 주문이 들어가는 시간 ' + Math.round(s.lengthSec / 60) + '분, 그 뒤 최대 ' + Math.round(s.timeLimitSec / 60) + '분 기다립니다. 서버에 로봇 AMR-01~AMR-' + String(s.robots).padStart(2, '0') + ' 와 시작 재고(scenario-seed.csv)가 먼저 들어 있어야 합니다.');
  }
  $('scnId').addEventListener('change', describeScenario);
  describeScenario();
  function scnLog(text) {
    var box = $('scnLog');
    box.appendChild(el('div', { text: text, class: /거절|못했|어긋|한도/.test(text) ? 'w' : '' }));
    box.scrollTop = box.scrollHeight;
  }
  function showNotice(text) { setText($('noticeText'), text); $('notice').hidden = false; }
  $('noticeClose').addEventListener('click', function () { $('notice').hidden = true; });

  function startScenario(mode) {
    var scenario = scenarioById($('scnId').value), speed = +$('scnSpeed').value || 1;
    if (!scenario) return;
    if (S.mode) stop();
    $('scnLog').textContent = ''; $('scnReportCard').hidden = true; $('notice').hidden = true;
    if (!start(mode, { robots: scenario.robots, speed: speed, loadUnits: mode === 'demo' ? SCN.seed : null, msg: 'scnMsg', keepTab: true })) return;
    var email = $('scnEmail').value.trim();
    var d = new Date(), two = function (n) { return (n < 10 ? '0' : '') + n; };
    var runTag = two(d.getMonth() + 1) + two(d.getDate()) + two(d.getHours()) + two(d.getMinutes()) + two(d.getSeconds());
    S.run = new Sim.ScenarioRun({ scenario: scenario, api: S.server, fleet: S.fleet, speed: speed, seed: settings.seed, runTag: runTag, operatorId: settings.operatorId,
      login: mode === 'demo' || !email ? null : { email: email, password: $('scnPassword').value },
      getFleetState: function () { return S.fleetState && Date.now() - S.stateAt < 5000 ? S.fleetState : null; }, onLog: scnLog, onNotice: showNotice,
      onChange: function () { if (S.run && S.run.report) renderReport(S.run.report); } });
    // 로봇이 브로커에 붙고 서버가 첫 state 를 받을 시간을 준 뒤 시작한다
    var run = S.run;
    setTimeout(function () { if (S.run === run && run.phase === 'idle') run.start(); }, mode === 'demo' ? 1500 : 3000);
  }
  $('scnStart').addEventListener('click', function () { startScenario('robots'); });
  $('scnDemo').addEventListener('click', function () { startScenario('demo'); });
  $('scnStop').addEventListener('click', function () { if (S.run) S.run.stop(); });

  function renderReport(r) {
    var m = r.server || {}, co = m.customerOrders || {}, to = m.transportOrders || {}, sim = r.simulator;
    var show = function (v) { return v == null ? '-' : String(v); };
    var rows = [
      ['시나리오', r.name + ' · 시드 ' + r.seed + (r.speed !== 1 ? ' · ' + r.speed + '배속' : '')],
      ['걸린 시간', Math.round(r.durationSec) + '초' + (r.timeLimitHit ? ' (시간 한도에 닿음)' : '')],
      ['Scheduler', show(m.scheduler)],
      ['주문 (넣음 / 결제 완료)', sim.orders + ' / ' + sim.paymentsAccepted],
      ['서버: 결제 완료 / 피킹 완료', show(co.paid) + ' / ' + show(co.picked)],
      ['완료율', show(m.completionRate)],
      ['확정한 라인', show(m.linesConfirmed) + ' (보낸 확정 ' + sim.confirmsAccepted + '건)'],
      ['LPH', show(m.lph)], ['가동률', show(m.utilization)], ['평균 대기(초)', show(m.avgWaitSec)],
      ['교착 횟수', show(m.deadlockCount)], ['복구 시간(초)', show(m.recoveryTimeSec)],
      ['운반 오더 (생성 / 완료 / 실패 / 취소)', [to.created, to.completed, to.failed, to.cancelled].map(show).join(' / ')],
      ['다시 보낸 요청', sim.retries],
    ];
    var table = $('scnReport');
    table.textContent = '';
    rows.forEach(function (row) { table.appendChild(el('tr', {}, [el('td', { text: row[0] }), el('td', { text: row[1] })])); });
    var box = $('scnMismatch');
    box.textContent = '';
    r.mismatches.forEach(function (x) { box.appendChild(el('div', { text: '어긋난 값: ' + x })); });
    $('scnReportCard').hidden = false;
  }
  $('scnDownload').addEventListener('click', function () {
    if (!S.run || !S.run.report) return;
    var a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(S.run.report, null, 2) + '\n'], { type: 'application/json' })), download: Sim.ScenarioRun.fileName(S.run.report) });
    document.body.appendChild(a); a.click(); a.remove();
  });
  function refreshScenario() {
    var run = S.run, busy = !!run && (run.phase === 'idle' || run.phase === 'preparing' || run.phase === 'running' || run.phase === 'finishing');
    $('scnStart').disabled = busy; $('scnDemo').disabled = busy; $('scnStop').hidden = !busy;
    if (!run) { setText($('scnPhase'), ''); return; }
    var p = run.progress(), names = { idle: '', preparing: '준비 중', running: '실행 중', finishing: '지표 읽는 중', done: '끝', failed: '멈춤' };
    setText($('scnPhase'), names[p.phase] + (p.error ? ' · ' + p.error : ''));
    var tiles = [[p.time, '지난 시간 (한도 ' + p.limit + ')'], [p.ordersDone + '/' + p.orders, '결제까지 끝난 주문'], [p.confirms, '확정'], [p.retries, '다시 보낸 요청']];
    syncList($('scnProgress'), tiles, function (t) { return t[1]; }, function () {
      var b = el('b'), s = el('span'); return { node: el('div', {}, [b, s]), b: b, s: s };
    }, function (e, t) { setText(e.b, t[0]); setText(e.s, t[1]); }, ' ');
  }

  /* ---------- 화면 갱신 ---------- */
  function legend(node, items) {
    items.forEach(function (it) { var i = el('i'); i.style.background = it[1]; node.appendChild(el('span', {}, [i, document.createTextNode(it[0])])); });
  }
  var C = Sim.STATE_COLOR;
  legend($('robotLegend'), [['대기', C.IDLE], ['수행 중', C.EXECUTING], ['충전', C.CHARGING], ['정지', C.PAUSED], ['오류', C.ERROR], ['허가받은 길', '#4ade80'], ['예고만 받은 길', '#64748b']]);
  legend($('controlLegend'), [['IDLE', C.IDLE], ['EXECUTING', C.EXECUTING], ['CHARGING', C.CHARGING], ['PAUSED', C.PAUSED], ['ERROR', C.ERROR], ['OFFLINE', C.OFFLINE], ['POSITION_UNKNOWN', C.POSITION_UNKNOWN], ['UNAVAILABLE', C.UNAVAILABLE]]);

  function chips() {
    var list = [];
    if (S.mode === 'demo') list.push(['데모', 'warn']);
    if (S.fleet && S.mode !== 'demo') {
      var online = S.fleet.robots.filter(function (r) { return S.fleet.links[r.serialNumber].status === 'online'; }).length;
      list.push(['브로커 ' + online + '/' + S.fleet.robots.length, online === S.fleet.robots.length ? 'ok' : online ? 'warn' : 'bad']);
    }
    if (S.server && S.mode !== 'demo') {
      var st = S.server.status;
      list.push([st === 'ws' ? '서버 WebSocket' : st === 'poll' ? '서버 폴링(WebSocket 끊김)' : '서버 연결 안 됨', st === 'ws' ? 'ok' : st === 'poll' ? 'warn' : 'bad']);
    }
    var fs = S.fleetState;
    if (fs && fs.recovering) list.push(['복구 중', 'warn']);
    if (fs && fs.fleetPaused) list.push(['전체 정지 중', 'warn']);
    if (S.run && S.run.phase === 'running') list.push([S.run.scenario.id + ' ' + S.run.progress().time, 'ok']);
    if (fs && fs.blockedRobots) list.push(['대기 중 로봇 ' + fs.blockedRobots, 'warn']);
    if (deadlockSuspected()) list.push(['교착 의심', 'bad']);
    syncList($('chips'), list, function (c) { return c[0]; }, function () { var n = el('span'); return { node: n }; },
      function (e, c) { setText(e.node, c[0]); setClass(e.node, 'chip ' + c[1]); }, ' ');
  }
  /* 둘 이상의 로봇이 10초 넘게 함께 대기 중이면 교착을 의심한다(표시만 한다) */
  function deadlockSuspected() {
    var fs = S.fleetState, now = Date.now(), long = 0, alive = {};
    if (!fs) return false;
    (fs.robots || []).forEach(function (r) {
      if (!r.blocked) return;
      alive[r.serialNumber] = true;
      S.blockedSince[r.serialNumber] = S.blockedSince[r.serialNumber] || now;
      if (now - S.blockedSince[r.serialNumber] >= 10000) long++;
    });
    Object.keys(S.blockedSince).forEach(function (k) { if (!alive[k]) delete S.blockedSince[k]; });
    return long >= 2;
  }

  function refresh() {
    if (S.demo) onFleetState(S.demo.fleetState());
    chips();
    refreshScenario();
    if (S.fleet) {
      var busy = S.fleet.robots.filter(function (r) { return r.hasActiveOrder(); }).length;
      setText($('robotSummary'), S.fleet.robots.length + '대 · 오더 수행 ' + busy + ' · 보냄 ' + S.fleet.count.sent + ' · 받음 ' + S.fleet.count.received);
      syncList($('robotCards'), S.fleet.robots, function (r) { return r.serialNumber; }, createRobotCard, updateRobotCard);
    } else {
      setText($('robotSummary'), '');
      syncList($('robotCards'), [], function () {}, null, null, S.mode === 'view' ? '로봇 없이 관제 화면만 연 상태입니다' : '설정에서 로봇을 시작하세요');
    }
    var fs = S.fleetState || {}, robots = fs.robots || [], orders = fs.orders || [], alarms = fs.alarms || [], stations = fs.stations || [];
    var tiles = [[robots.length, '로봇', ''], [fs.blockedRobots || 0, '대기 중', fs.blockedRobots ? 'alert' : ''], [alarms.length, '확인 안 한 알람', alarms.length ? 'alert' : '']];
    syncList($('fleetSummary'), tiles, function (t) { return t[1]; }, function () {
      var b = el('b'), s = el('span'); return { node: el('div', {}, [b, s]), b: b, s: s };
    }, function (e, t) { setText(e.b, t[0]); setText(e.s, t[2] === 'alert' ? t[1] : t[1]); setClass(e.node, t[2]); }, ' ');
    var age = S.fleetState ? Math.round((Date.now() - S.stateAt) / 1000) : null;
    setText($('fleetAge'), !S.server ? '' : age == null ? (S.server.error || '아직 받은 상태가 없습니다') : age > 3 ? age + '초 전 상태 ' + (S.server.error || '') : '');
    syncList($('ctlRobots'), robots, function (r) { return r.serialNumber; }, createCtlRobot, updateCtlRobot);
    syncList($('ctlOrders'), orders, function (o) { return o.id; }, createOrder, updateOrder);
    syncList($('ctlAlarms'), alarms, function (a) { return a.id; }, createAlarm, updateAlarm);
    syncList($('ctlStations'), stations, function (s) { return s.code; }, createStation, updateStation);
    syncList($('stations'), stations, function (s) { return s.code; }, createWorkerStation, updateWorkerStation, '서버에서 스테이션 대기열을 아직 받지 못했습니다');
  }
  setInterval(refresh, 250);

  var lastFrame = performance.now();
  function frame(now) {
    var dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;
    if (currentTab === 'robots') {
      var fleet = S.fleet;
      robotMap.robots = !fleet ? [] : fleet.robots.map(function (r) {
        var p = r.position(), sum = r.summary();
        return { id: r.serialNumber, x: p.x, y: p.y, exact: true, state: fleet.links[r.serialNumber].status === 'offline' ? 'OFFLINE' : sum === 'BLOCKED' ? 'EXECUTING' : sum,
          blocked: !!r.blockedBy, load: r.loads.length > 0 };
      });
      robotMap.paths = [];
      if (fleet) fleet.robots.forEach(function (r) {
        if (!r.hasActiveOrder()) return;
        var rest = r.orderNodes.slice(r.orderIndex), rel = rest.filter(function (n) { return n.released; });
        var dim = S.selected && S.selected !== r.serialNumber;
        robotMap.paths.push({ nodes: rest.slice(Math.max(0, rel.length - 1)).map(function (n) { return n.nodeId; }), color: '#64748b', dim: dim });
        robotMap.paths.push({ nodes: rel.map(function (n) { return n.nodeId; }), color: '#4ade80', dim: dim });
      });
      robotMap.draw(dt);
    } else if (currentTab === 'control') {
      var fs = S.fleetState || {}, at = {};
      controlMap.robots = (fs.robots || []).filter(function (r) { return controlMap.nodes[r.lastNodeId]; }).map(function (r) {
        var p = controlMap.nodes[r.lastNodeId];
        at[r.serialNumber] = r.lastNodeId;
        return { id: r.serialNumber, x: p.x, y: p.y, state: r.displayState, blocked: !!r.blocked, load: !!r.loadUnitId };
      });
      controlMap.paths = (fs.orders || []).filter(function (o) { return o.path && o.path.length > 1 && o.robot; }).map(function (o) {
        var i = o.path.lastIndexOf(at[o.robot]);
        return { nodes: i >= 0 ? o.path.slice(i) : o.path, color: '#60a5fa', dim: !!S.selected && S.selected !== o.robot };
      });
      controlMap.draw(dt);
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  if (query.get('demo') === '1' && HAS_DEMO) start('demo');
  else if (query.get('view') === '1') start('view');
})();
