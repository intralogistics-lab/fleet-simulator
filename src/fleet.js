/*
 * 가상 로봇 N대를 만들고 브로커에 붙인다.
 * 로봇 한 대가 MQTT 연결 하나를 쓴다(connection 토픽의 유언이 로봇마다 따로 있어야 하므로).
 */
(function (root) {
  'use strict';
  var Sim = root.Sim || (typeof require !== 'undefined' ? require('./robot.js') : {});

  /* 같은 시드면 같은 수열 */
  function random(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function topicMatches(filter, topic) {
    var f = filter.split('/'), t = topic.split('/');
    for (var i = 0; i < f.length; i++) {
      if (f[i] === '#') return true;
      if (i >= t.length) return false;
      if (f[i] !== '+' && f[i] !== t[i]) return false;
    }
    return f.length === t.length;
  }

  /* 브로커 없이 한 페이지 안에서 주고받는 통로(데모·테스트용). retain 을 흉내 낸다 */
  function LoopBroker() {
    this.subs = [];
    this.retained = {};
  }
  LoopBroker.prototype.publish = function (topic, payload, opts) {
    var text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (opts && opts.retain) this.retained[topic] = text;
    this.subs.slice().forEach(function (s) {
      if (topicMatches(s.filter, topic)) s.deliver(topic, text);
    });
  };
  LoopBroker.prototype.subscribe = function (filter, cb) {
    var self = this;
    var sub = { filter: filter, deliver: function (topic, text) { Promise.resolve().then(function () { cb(topic, text); }); } };
    this.subs.push(sub);
    Object.keys(this.retained).forEach(function (topic) {
      if (topicMatches(filter, topic)) sub.deliver(topic, self.retained[topic]);
    });
    return function () { self.subs = self.subs.filter(function (s) { return s !== sub; }); };
  };

  /* ---------- 로봇 한 대의 연결 ---------- */
  function Link(fleet, robot) {
    this.fleet = fleet;
    this.robot = robot;
    this.base = 'uagv/v3/' + fleet.team + '/' + robot.serialNumber;
    this.status = 'offline'; // offline · connecting · online
    this.forcedOffline = false;
    this.client = null;
    this.unsubscribe = [];
    var self = this;
    robot.onState = function (state) { self.send('state', state, { qos: 0 }); };
  }

  Link.prototype.send = function (name, body, opts) {
    if (this.status !== 'online') return;
    var t = this.fleet.transport;
    var text = JSON.stringify(body);
    if (t.type === 'loop') t.broker.publish(this.base + '/' + name, text, opts);
    else this.client.publish(this.base + '/' + name, text, opts);
    this.fleet.count.sent++;
  };

  Link.prototype.receive = function (topic, text) {
    if (this.status !== 'online') return;
    var msg;
    try { msg = JSON.parse(text); } catch (e) {
      this.fleet.log(this.robot.serialNumber, 'JSON 으로 읽을 수 없는 메시지 (' + topic + ')');
      return;
    }
    this.fleet.count.received++;
    if (topic === this.base + '/order') this.robot.handleOrder(msg);
    else if (topic === this.base + '/instantActions') this.robot.handleInstantActions(msg);
  };

  Link.prototype.online = function () {
    this.status = 'online';
    this.send('connection', this.robot.buildConnection('ONLINE'), { qos: 1, retain: true });
    this.robot.dirty = true;
    this.fleet.log(this.robot.serialNumber, '브로커 연결됨 → connection ONLINE');
    this.fleet.changed();
  };

  Link.prototype.connect = function () {
    var self = this, t = this.fleet.transport;
    this.forcedOffline = false;
    if (t.type === 'loop') {
      this.unsubscribe = [
        t.broker.subscribe(this.base + '/order', function (topic, text) { self.receive(topic, text); }),
        t.broker.subscribe(this.base + '/instantActions', function (topic, text) { self.receive(topic, text); }),
      ];
      this.online();
      return;
    }
    this.status = 'connecting';
    var will = JSON.stringify(this.robot.buildConnection('CONNECTION_BROKEN'));
    var client = t.mqtt.connect(t.url, {
      clientId: 'sim-' + this.fleet.team + '-' + this.robot.serialNumber + '-' + Math.random().toString(16).slice(2, 8),
      username: t.username || undefined,
      password: t.password || undefined,
      clean: true,
      keepalive: 10,
      reconnectPeriod: 2000,
      connectTimeout: 5000,
      will: { topic: this.base + '/connection', payload: will, qos: 1, retain: true },
    });
    this.client = client;
    client.on('connect', function () {
      if (self.client !== client) return;
      client.subscribe([self.base + '/order', self.base + '/instantActions'], { qos: 1 }, function (err, granted) {
        if (err || (granted || []).some(function (g) { return g.qos === 128; })) {
          self.fleet.log(self.robot.serialNumber, '구독 거부됨. 계정의 ACL 을 확인하세요');
        }
      });
      self.online();
    });
    client.on('message', function (topic, payload) { self.receive(topic, payload.toString()); });
    client.on('close', function () {
      if (self.client !== client || self.status === 'offline') return;
      self.status = 'connecting';
      self.fleet.changed();
    });
    client.on('error', function (err) {
      self.fleet.log(self.robot.serialNumber, '브로커 오류: ' + (err && err.message ? err.message : err));
      self.fleet.lastError = err && err.message ? err.message : String(err);
      self.fleet.changed();
    });
  };

  /* 고장 주입: 인사 없이 끊는다 → 브로커가 유언(CONNECTION_BROKEN)을 대신 발행한다 */
  Link.prototype.dropConnection = function () {
    var t = this.fleet.transport;
    if (this.status === 'offline') return;
    this.forcedOffline = true;
    if (t.type === 'loop') {
      t.broker.publish(this.base + '/connection', this.robot.buildConnection('CONNECTION_BROKEN'), { retain: true });
      this.unsubscribe.forEach(function (u) { u(); });
    } else if (this.client) {
      var c = this.client;
      this.client = null;
      c.end(true);
    }
    this.status = 'offline';
    this.fleet.log(this.robot.serialNumber, '연결을 끊음(오프라인)');
    this.fleet.changed();
  };

  /* 정상 종료: OFFLINE 을 남기고 끊는다 */
  Link.prototype.close = function () {
    var t = this.fleet.transport;
    if (this.status === 'online') this.send('connection', this.robot.buildConnection('OFFLINE'), { qos: 1, retain: true });
    this.status = 'offline';
    if (t.type === 'loop') this.unsubscribe.forEach(function (u) { u(); });
    else if (this.client) { var c = this.client; this.client = null; c.end(false); }
  };

  /* ---------- 플릿 ---------- */
  function Fleet(map, opts) {
    this.map = map;
    this.world = new Sim.World(map);
    this.team = opts.team;
    this.transport = opts.transport;
    this.config = opts.config || {};
    this.count = { sent: 0, received: 0 };
    this.logs = [];
    this.links = {};
    this.robots = [];
    this.onChange = opts.onChange || function () {};
    this.onLog = opts.onLog || function () {};
    this.lastError = '';

    var parks = map.locations.filter(function (l) { return l.type === 'PARK_POSITION'; })
      .sort(function (a, b) { return a.code < b.code ? -1 : 1; });
    var n = Math.max(1, Math.min(opts.robots || 3, parks.length));
    var rand = random(opts.seed == null ? 1 : opts.seed);
    var self = this;
    for (var i = 0; i < n; i++) {
      var serial = 'AMR-' + String(i + 1).padStart(2, '0');
      var robot = new Sim.Robot(this.world, {
        serialNumber: serial,
        manufacturer: this.team,
        startNodeId: parks[i].nodeId,
        stateOfCharge: 60 + Math.floor(rand() * 41), // 60~100%
        config: this.config,
        now: opts.now,
        onLog: function (s, text) { self.log(s, text); },
      });
      this.robots.push(robot);
      this.links[serial] = new Link(this, robot);
    }
  }

  Fleet.prototype.log = function (serial, text) {
    var entry = { time: new Date(), serial: serial, text: text };
    this.logs.push(entry);
    if (this.logs.length > 400) this.logs.shift();
    this.onLog(entry);
  };
  Fleet.prototype.changed = function () { this.onChange(); };
  Fleet.prototype.robot = function (serial) {
    for (var i = 0; i < this.robots.length; i++) if (this.robots[i].serialNumber === serial) return this.robots[i];
    return null;
  };

  Fleet.prototype.start = function () {
    var self = this;
    this.robots.forEach(function (r) { self.links[r.serialNumber].connect(); });
  };
  Fleet.prototype.stop = function () {
    var self = this;
    this.robots.forEach(function (r) { self.links[r.serialNumber].close(); });
  };
  /* 연결이 끊겨도 로봇은 받은 오더를 계속 수행한다 */
  Fleet.prototype.tick = function (dt) {
    for (var i = 0; i < this.robots.length; i++) this.robots[i].tick(dt);
  };

  /* 고장 주입 4종 + 복구 */
  Fleet.prototype.setOffline = function (serial, on) {
    var link = this.links[serial];
    if (on) link.dropConnection(); else if (link.status === 'offline') link.connect();
  };
  Fleet.prototype.injectFatal = function (serial) { this.robot(serial).injectFatal(); };
  Fleet.prototype.recover = function (serial) { this.robot(serial).recover(); };
  Fleet.prototype.setStalled = function (serial, on) { this.robot(serial).setStalled(on); };
  Fleet.prototype.reboot = function (serial) {
    var link = this.links[serial];
    this.robot(serial).reboot();
    if (link.status === 'online') link.send('connection', this.robot(serial).buildConnection('ONLINE'), { qos: 1, retain: true });
  };

  var api = { Fleet: Fleet, LoopBroker: LoopBroker, random: random, topicMatches: topicMatches };
  root.Sim = Object.assign(root.Sim || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
