/*
 * 시나리오 실행: 정해진 시각표대로 주문을 넣고, 도착한 상자를 확정하고, 고장을 넣고, 끝나면 리포트를 만든다.
 * 같은 시나리오 파일이면 주문·고장의 시각과 내용이 언제나 같다(여기서 난수를 쓰지 않는다).
 *
 * 서버에는 프로젝트 문서의 외부 계약 API 만 부른다.
 *   POST /api/auth/login · POST /api/orders · POST /api/payments/callback
 *   POST /api/pick-tasks/{id}/confirm · GET /api/fleet/state · GET /api/metrics
 */
(function (root) {
  'use strict';
  var Sim = root.Sim = root.Sim || {};

  var RETRY_SEC = 2;        // 서버가 응답하지 않을 때 다시 보내는 간격
  var SETTLE_SEC = 20;      // 남은 오더가 없는 상태가 실제 시간으로 이만큼 이어지면 끝난 것으로 본다
  var METRICS_TRIES = 30;   // 끝에서 지표를 읽지 못하면 2초마다 이만큼 다시 읽는다

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function clock(sec) { sec = Math.max(0, Math.floor(sec)); return Math.floor(sec / 60) + ':' + pad(sec % 60); }
  function retryable(status) { return status === 0 || status >= 500; }
  /* 2027-05-20T10:00:00+09:00 꼴(그 PC 의 시간대). 문서의 예시와 같은 모양으로 보낸다 */
  function isoLocal(d) {
    var off = -d.getTimezoneOffset(), sign = off < 0 ? '-' : '+', a = Math.abs(off);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
      sign + pad(Math.floor(a / 60)) + ':' + pad(a % 60);
  }

  /*
   * opts
   *   scenario   시나리오 객체(scenarios/*.json)
   *   api        { request(method, path, body) → Promise<{status, body}>, token }
   *   fleet      Sim.Fleet (고장을 넣는 데 쓴다)
   *   getFleetState()  화면이 마지막으로 받은 FleetState
   *   speed      배속(1 또는 2). 시각표의 간격을 그만큼 줄인다
   *   login      { email, password } (없으면 api.token 을 그대로 쓴다)
   *   seed       리포트에 적을 시드
   *   runTag     주문 번호 뒤에 붙는 꼬리표. 같은 서버에 다시 돌려도 주문 번호가 겹치지 않게 한다
   *   operatorId 확정 요청에 적을 작업자 ID
   *   now()      현재 시각(Date). 시험에서 바꿔 끼운다
   *   onLog(text) · onNotice(text) · onChange()
   */
  function ScenarioRun(opts) {
    this.scenario = opts.scenario;
    this.api = opts.api;
    this.fleet = opts.fleet || null;
    this.getFleetState = opts.getFleetState || function () { return null; };
    this.speed = opts.speed || 1;
    this.login = opts.login || null;
    this.seed = opts.seed;
    this.operatorId = opts.operatorId || 'scenario';
    this.runTag = opts.runTag || '';
    var tag = this.runTag ? '-' + this.runTag : '';
    this.now = opts.now || function () { return new Date(); };
    this.onLog = opts.onLog || function () {};
    this.onNotice = opts.onNotice || function () {};
    this.onChange = opts.onChange || function () {};

    this.phase = 'idle';     // idle → preparing → running → finishing → done | failed
    this.t = 0;              // 시나리오 시각(초). 배속을 곱한 값이다
    this.error = '';
    this.report = null;
    this.startedAt = null;
    this.endedAt = null;
    this.sinceScan = 0;
    this.emptyFor = 0;
    this.timeLimitHit = false;

    var s = this.scenario;
    this.orders = s.orders.map(function (o) { return { at: o.at, orderNo: o.orderNo + tag, lines: o.lines, step: 'wait', retryAt: 0 }; });
    this.logged = {};
    this.faults = (s.faults || []).map(function (f) { return { at: f.at, robot: f.robot, type: f.type, durationSec: f.durationSec || 0, step: 'wait' }; });
    this.notices = (s.notices || []).map(function (n) { return { at: n.at, text: n.text, done: false }; });
    this.confirms = {};      // pickTaskId → { item, dueAt, step, retryAt }
    this.count = { ordersSent: 0, ordersAccepted: 0, ordersRejected: 0, paymentsAccepted: 0, paymentsRejected: 0,
      confirmsSent: 0, confirmsAccepted: 0, confirmsRejected: 0, retries: 0, faultsInjected: 0 };
    this.lines = s.orders.reduce(function (sum, o) { return sum + o.lines.length; }, 0);
    this.lastOrderAt = s.orders.reduce(function (m, o) { return Math.max(m, o.at); }, 0);
    this.timeLimitSec = this.lastOrderAt + (s.timeLimitSec || 900);
  }
  var P = ScenarioRun.prototype;

  P.log = function (text) { this.onLog('[' + clock(this.t) + '] ' + text); };
  P.fail = function (text) { this.phase = 'failed'; this.error = text; this.log('시작하지 못했습니다: ' + text); this.onChange(); };

  /* 로그인 → 로봇 등록 확인 → 시작 */
  P.start = function () {
    var self = this;
    this.phase = 'preparing';
    this.onChange();
    var loggedIn = !this.login || !this.login.email ? Promise.resolve(true)
      : this.api.request('POST', '/api/auth/login', { email: this.login.email, password: this.login.password }, { auth: false }).then(function (r) {
        if (self.phase !== 'preparing') return false;
        if (r.status < 200 || r.status >= 300 || !r.body || !r.body.token) { self.fail('로그인 실패 (POST /api/auth/login → ' + (r.status || '응답 없음') + '). 경로·본문·계정을 확인하세요'); return false; }
        self.api.token = r.body.token;
        self.log('로그인 완료');
        return true;
      });
    return loggedIn.then(function (ok) {
      if (!ok) return false;
      return self.api.request('GET', '/api/fleet/state').then(function (r) {
        if (self.phase !== 'preparing') return false; // 기다리는 사이에 중지했다
        if (r.status !== 200 || !r.body) { self.fail('GET /api/fleet/state → ' + (r.status || '응답 없음') + (r.body && r.body.message ? ' ' + r.body.message : '')); return false; }
        var known = {};
        (r.body.robots || []).forEach(function (x) { known[x.serialNumber] = true; });
        var missing = self.robotSerials().filter(function (s) { return !known[s]; });
        if (missing.length) { self.fail('서버에 등록되지 않은 로봇: ' + missing.join(', ') + '. 먼저 등록하세요'); return false; }
        self.startedAt = self.now();
        self.phase = 'running';
        self.log(self.scenario.id + ' 시작 · 로봇 ' + self.scenario.robots + '대 · 주문 ' + self.orders.length + '건' + (self.speed !== 1 ? ' · ' + self.speed + '배속' : ''));
        self.onChange();
        return true;
      });
    });
  };

  P.robotSerials = function () {
    var list = [];
    for (var i = 1; i <= this.scenario.robots; i++) list.push('AMR-' + pad(i));
    return list;
  };

  P.stop = function () {
    if (this.phase === 'done' || this.phase === 'failed') return;
    this.phase = 'failed'; this.error = '중지했습니다'; this.log('중지');
    this.clearFaults();
    this.onChange();
  };
  /* 넣어 둔 고장을 되돌린다(중지하거나 끝날 때 로봇이 끊긴 채로 남지 않게) */
  P.clearFaults = function () {
    var fleet = this.fleet;
    this.faults.forEach(function (f) {
      if (f.step !== 'active' || !fleet || !fleet.robot(f.robot)) return;
      if (f.type === 'offline') fleet.setOffline(f.robot, false); else if (f.type === 'fatal') fleet.recover(f.robot);
      f.step = 'done';
    });
  };
  /* 같은 종류의 실패는 처음 한 번과 그 뒤 열 번마다 적는다 */
  P.retryLog = function (what, r) {
    var n = this.logged[what] = (this.logged[what] || 0) + 1;
    this.count.retries++;
    if (n === 1 || n % 10 === 0) this.log(what + ' → ' + (r.status || '응답 없음') + this.detail(r) + '. 2초 뒤 다시 보냅니다' + (n > 1 ? ' (' + n + '번째)' : ''));
  };

  /* dt 는 실제로 흐른 시간(초). 시각표는 배속만큼 빨리 간다 */
  P.tick = function (dt) {
    if (this.phase !== 'running') return;
    this.t += dt * this.speed;
    this.runOrders();
    this.runFaults();
    this.runNotices();
    var allSent = this.orders.every(function (o) { return o.step === 'done' || o.step === 'rejected'; });
    this.sinceScan += dt;
    if (this.sinceScan >= 1) {
      // 주문을 다 넣기 전에는 세지 않는다. 받은 상태가 없거나 오래됐으면(서버가 죽었으면) 비어 있다고 보지 않는다
      this.emptyFor = this.scanFleet() && allSent ? this.emptyFor + this.sinceScan : 0;
      this.sinceScan = 0;
    }
    this.runConfirms();
    if (allSent && this.emptyFor >= SETTLE_SEC && this.count.confirmsAccepted >= this.expectedConfirms()) this.finish();
    else if (this.t >= this.timeLimitSec) { this.timeLimitHit = true; this.log('시간 한도에 닿았습니다. 끝나지 않은 오더가 남아 있습니다'); this.finish(); }
  };

  /* 결제까지 받아들여진 주문의 라인 수. 라인마다 확정이 적어도 한 번은 있어야 끝난 것이다 */
  P.expectedConfirms = function () {
    return this.orders.reduce(function (n, o) { return n + (o.step === 'done' ? o.lines.length : 0); }, 0);
  };

  /* 주문 등록 → 결제 완료 콜백. 서버가 죽어 있으면 살아날 때까지 다시 보낸다 */
  P.runOrders = function () {
    var self = this;
    this.orders.forEach(function (o) {
      if (o.at > self.t || o.busy || self.t < o.retryAt) return;
      if (o.step === 'wait') {
        o.busy = true; self.count.ordersSent++;
        self.api.request('POST', '/api/orders', { orderNo: o.orderNo, lines: o.lines }).then(function (r) {
          o.busy = false;
          // 다시 보낸 주문을 서버가 이미 받았다면 "이미 있는 주문 번호"라고 거절할 수 있다(409 등). 받은 것으로 보고 결제로 넘어간다
          if ((r.status >= 200 && r.status < 300) || (o.resent && r.status >= 400 && r.status < 500)) { self.count.ordersAccepted++; o.step = 'pay'; }
          else if (retryable(r.status)) { o.resent = true; o.retryAt = self.t + RETRY_SEC * self.speed; self.retryLog('POST /api/orders', r); }
          else { o.step = 'rejected'; self.count.ordersRejected++; self.log('주문 ' + o.orderNo + ' 거절 → ' + r.status + self.detail(r)); }
        });
      } else if (o.step === 'pay') {
        o.busy = true;
        self.api.request('POST', '/api/payments/callback',
          { orderNo: o.orderNo, paymentId: 'PAY-' + o.orderNo, eventId: 'EVT-' + o.orderNo + '-PAID', result: 'PAID' }, { auth: false }).then(function (r) {
          o.busy = false;
          if (r.status >= 200 && r.status < 300) { self.count.paymentsAccepted++; o.step = 'done'; self.onChange(); }
          else if (retryable(r.status)) { o.retryAt = self.t + RETRY_SEC * self.speed; self.retryLog('POST /api/payments/callback', r); }
          else { o.step = 'rejected'; self.count.paymentsRejected++; self.log('결제 콜백 ' + o.orderNo + ' 거절 → ' + r.status + self.detail(r)); }
        });
      }
    });
  };
  P.detail = function (r) { return r.body && (r.body.message || r.body.error) ? ' ' + (r.body.message || r.body.error) : ''; };

  P.runFaults = function () {
    var self = this, fleet = this.fleet;
    this.faults.forEach(function (f) {
      if (f.step === 'done' || f.at > self.t) return;
      if (!fleet || !fleet.robot(f.robot)) { f.step = 'done'; self.log('고장을 넣을 로봇이 없습니다: ' + f.robot); return; }
      if (f.step === 'wait') {
        self.count.faultsInjected++;
        if (f.type === 'offline') { fleet.setOffline(f.robot, true); self.log(f.robot + ' 오프라인 (' + f.durationSec + '초)'); }
        else if (f.type === 'fatal') { fleet.injectFatal(f.robot); self.log(f.robot + ' FATAL 오류 (' + f.durationSec + '초 뒤 복구)'); }
        else if (f.type === 'reboot') { fleet.reboot(f.robot); self.log(f.robot + ' 재부팅'); }
        f.step = f.durationSec > 0 && f.type !== 'reboot' ? 'active' : 'done';
      } else if (f.step === 'active' && self.t >= f.at + f.durationSec) {
        if (f.type === 'offline') { fleet.setOffline(f.robot, false); self.log(f.robot + ' 다시 연결'); }
        else if (f.type === 'fatal') { fleet.recover(f.robot); self.log(f.robot + ' 오류 복구'); }
        f.step = 'done';
      }
    });
  };

  P.runNotices = function () {
    var self = this;
    this.notices.forEach(function (n) {
      if (n.done || n.at > self.t) return;
      n.done = true; self.log(n.text); self.onNotice(n.text);
    });
  };

  /* FleetState 를 읽어 새로 도착한 상자의 확정을 예약한다. 남은 일이 없으면 true */
  P.scanFleet = function () {
    var self = this, fs = this.getFleetState();
    if (!fs) return false;
    var ready = 0;
    (fs.stations || []).forEach(function (st) {
      (st.ready || []).forEach(function (item) {
        ready++;
        if (self.confirms[item.pickTaskId]) return;
        self.confirms[item.pickTaskId] = { item: item, dueAt: self.t + (self.scenario.confirmDelaySec || 5), step: 'wait', retryAt: 0 };
      });
    });
    return ready === 0 && !(fs.orders || []).length;
  };

  /* 작업자 흉내: 도착하고 5초 뒤 확정한다. scanId 는 피킹 작업마다 하나라서 다시 보내도 같은 값이다 */
  P.runConfirms = function () {
    var self = this;
    Object.keys(this.confirms).forEach(function (id) {
      var c = self.confirms[id];
      if (c.step !== 'wait' || c.busy || self.t < c.dueAt || self.t < c.retryAt) return;
      c.busy = true; self.count.confirmsSent++;
      self.api.request('POST', '/api/pick-tasks/' + encodeURIComponent(id) + '/confirm',
        { loadUnitId: c.item.loadUnitId, sku: c.item.sku, qty: c.item.qty, scanId: 'scan-' + self.scenario.id + (self.runTag ? '-' + self.runTag : '') + '-' + id, operatorId: self.operatorId }).then(function (r) {
        c.busy = false;
        if (r.status >= 200 && r.status < 300) { c.step = 'done'; self.count.confirmsAccepted++; self.onChange(); }
        else if (retryable(r.status)) { c.retryAt = self.t + RETRY_SEC * self.speed; self.retryLog('POST /api/pick-tasks/…/confirm', r); }
        else { c.step = 'rejected'; self.count.confirmsRejected++; self.log('피킹 확정 ' + id + ' 거절 → ' + r.status + self.detail(r)); }
      });
    });
  };

  /* 끝: 서버의 지표를 읽어 직접 센 값과 나란히 적는다 */
  P.finish = function () {
    var self = this;
    this.phase = 'finishing';
    this.endedAt = this.now();
    this.clearFaults();
    this.onChange();
    // 초 단위로 맞춘다. 끝 시각은 올려서 마지막 확정이 구간 밖으로 밀리지 않게 한다
    this.startedAt = new Date(Math.floor(this.startedAt.getTime() / 1000) * 1000);
    this.endedAt = new Date(Math.ceil(this.endedAt.getTime() / 1000) * 1000);
    var from = isoLocal(this.startedAt), to = isoLocal(this.endedAt);
    var tries = 0;
    var read = function () {
      return self.api.request('GET', '/api/metrics?from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to)).then(function (r) {
        if (r.status === 200 || !retryable(r.status) || ++tries >= METRICS_TRIES || self.phase !== 'finishing') return r;
        if (tries === 1) self.log('GET /api/metrics → ' + (r.status || '응답 없음') + '. 2초마다 다시 읽습니다');
        return new Promise(function (resolve) { self.wait(RETRY_SEC * 1000, resolve); }).then(read);
      });
    };
    return read().then(function (r) {
      if (self.phase !== 'finishing') return null;
      var metrics = r.status === 200 ? r.body : null;
      self.report = self.buildReport(metrics, r.status === 200 ? '' : 'GET /api/metrics → ' + (r.status || '응답 없음'));
      self.phase = 'done';
      self.log('끝 · 결제 ' + self.count.paymentsAccepted + '/' + self.orders.length + ' · 확정 ' + self.count.confirmsAccepted + (self.report.mismatches.length ? ' · 어긋난 값 ' + self.report.mismatches.length + '개' : ''));
      self.onChange();
      return self.report;
    });
  };

  P.wait = function (ms, fn) { setTimeout(fn, ms); };

  P.buildReport = function (m, metricsError) {
    var c = this.count, durationSec = Math.round((this.endedAt - this.startedAt) / 100) / 10;
    var mismatches = [];
    var differ = function (a, b) { return Math.abs(a - b) > Math.max(0.02, Math.abs(b) * 0.02); };
    if (metricsError) mismatches.push(metricsError);
    if (m) {
      var co = m.customerOrders || {};
      if (co.paid == null || m.linesConfirmed == null) mismatches.push('지표 응답에 customerOrders.paid 또는 linesConfirmed 가 없습니다');
      if (co.paid != null && co.paid !== c.paymentsAccepted) mismatches.push('customerOrders.paid ' + co.paid + ' ≠ 결제 완료로 받아들여진 주문 ' + c.paymentsAccepted);
      if (co.picked != null && co.paid != null && co.picked > co.paid) mismatches.push('customerOrders.picked ' + co.picked + ' 가 paid ' + co.paid + ' 보다 큽니다');
      if (m.linesConfirmed != null && m.linesConfirmed > this.lines) mismatches.push('linesConfirmed ' + m.linesConfirmed + ' 가 넣은 주문 라인 ' + this.lines + ' 보다 큽니다');
      if (m.linesConfirmed > 0 && c.confirmsAccepted === 0) mismatches.push('확정을 한 건도 보내지 않았는데 linesConfirmed 가 ' + m.linesConfirmed + ' 입니다');
      if (co.paid > 0 && m.completionRate != null && differ(m.completionRate, co.picked / co.paid)) mismatches.push('completionRate ' + m.completionRate + ' ≠ picked ÷ paid ' + Math.round(co.picked / co.paid * 100) / 100);
      if (m.lph != null && m.linesConfirmed != null && durationSec > 0 && differ(m.lph, m.linesConfirmed / (durationSec / 3600))) {
        mismatches.push('lph ' + m.lph + ' ≠ linesConfirmed ÷ 구간 시간 ' + Math.round(m.linesConfirmed / (durationSec / 3600) * 100) / 100);
      }
    }
    return {
      scenario: this.scenario.id, name: this.scenario.name, seed: this.seed, speed: this.speed,
      startedAt: isoLocal(this.startedAt), endedAt: isoLocal(this.endedAt), durationSec: durationSec,
      runTag: this.runTag, timeLimitHit: this.timeLimitHit,
      simulator: { orders: this.orders.length, lines: this.lines, ordersAccepted: c.ordersAccepted, ordersRejected: c.ordersRejected,
        paymentsAccepted: c.paymentsAccepted, paymentsRejected: c.paymentsRejected,
        confirmsAccepted: c.confirmsAccepted, confirmsRejected: c.confirmsRejected, retries: c.retries, faultsInjected: c.faultsInjected },
      server: m,
      mismatches: mismatches,
    };
  };

  P.progress = function () {
    var sent = this.orders.filter(function (o) { return o.step === 'done'; }).length;
    return { phase: this.phase, time: clock(this.t), limit: clock(this.timeLimitSec), ordersDone: sent, orders: this.orders.length,
      confirms: this.count.confirmsAccepted, retries: this.count.retries, error: this.error };
  };

  ScenarioRun.fileName = function (report) {
    var scheduler = report.server && report.server.scheduler ? String(report.server.scheduler).replace(/[^\w-]/g, '') : 'run';
    return 'report-' + String(report.scenario).toLowerCase() + '-' + scheduler + '.json';
  };

  Sim.ScenarioRun = ScenarioRun;
  if (typeof module !== 'undefined' && module.exports) module.exports = { ScenarioRun: ScenarioRun };
})(typeof globalThis !== 'undefined' ? globalThis : this);
