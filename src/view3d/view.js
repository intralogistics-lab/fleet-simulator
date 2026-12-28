import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

(function () {
  window.__rcsStarted = true;
  const $ = (id) => document.getElementById(id);
  const root = $('sim'),
    canvas = $('gl');
  const Q = new URLSearchParams(window.__VIEW_OPTIONS || (location.search || '').slice(1) + '&' + (location.hash || '').slice(1));
  const embed = Q.get('embed') === '1';
  if (embed) document.documentElement.classList.add('embed'); // 시뮬레이터 안에 넣어 쓸 때: 지도와 상태를 바깥 창에서 메시지로 받는다
  const trim = (s) => s.replace(/\/+$/, '');
  let full = Q.get('ui') === 'full'; // 지표·로봇 카드·운반 오더·알람·조작 버튼을 함께 보인다
  if (Q.get('bg') === 'none') document.documentElement.classList.add('framed');
  const lite = Q.get('lite') === '1'; // 작은 영역에 넣을 때: 후처리 끔, 해상도·그림자 낮춤      // iframe 으로 넣을 때 배경 투명

  /* ===== 화면–서버 명세 (요약) =====
   * 주소 파라미터 없이 열면 데모(내장 엔진). ?api=<서버 주소> 를 주면 실시간 모드로 서버의 JSON 만 그린다.
   *   ?api=http://localhost:8080        같은 서버의 static 폴더에 이 파일을 두면 ?api=.
   *   ?poll=1000                        HTTP 폴링 주기(ms). 개인과제 3 방식
   *   ?ws=ws://localhost:8080/ws&topic=/topic/fleet   STOMP 구독(SockJS 없이). 프로젝트 3부터
   *   ?sim=http://localhost:8090        시뮬레이터 제어 API 주소(고장 주입). 없으면 api 와 같다
   *   ?ui=full  패널 표시   ?bg=none  배경 투명(랜딩 iframe 용)   ?lite=1  가벼운 모드(작은 영역)   ?tier=high|mid|low  화질 등급 고정   ?q=1  그리는 해상도 배율   ?fx=0  후처리 끔
   *
   * GET  /api/map           { mapId, zones:[{type:'ROBOT_ZONE',x0,y0,x1,y1}], nodes:[{nodeId,x,y}], edges:[{edgeId,startNodeId,endNodeId}],
   *                           locations:[{code,type,nodeId,x?,y?,capacity?}] }   type: STORAGE | PICK_STATION | CHARGING_STATION | INBOUND_DOCK
   *                           STORAGE 의 x,y 는 랙이 놓인 칸, nodeId 는 그 앞 통로 노드
   * GET  /api/fleet/state   (WebSocket 메시지 본문도 같은 형식)
   *   { vehicles:[{ serialNumber, loadUnitType:'TOTE'|'PALLET', state, subState, x?, y?, theta?, lastNodeId, batteryCharge, charging, paused,
   *                 transportOrderId, loadUnitId, nodeStates:[{nodeId,released}], errors:[{errorType,errorLevel}] }],
   *     customerOrders:[{ id, status, lines:[{ sku, skuName, qty, locationCode?, pickTaskId?, transportOrderId?, status? }] }],   고객 주문 (3층의 맨 위)
   *         status: CREATED | ALLOCATED | PICKING | PICKED | PACKING | PACKED | SHIPPED | CANCELLED | BACKORDERED
   *     transportOrders:[{ id, type:'PICK'|'REPLEN'|'CHARGE', from, to, status, vehicleId, loadUnitId, customerOrderId?, pickTaskId? }],
   *         status: CREATED | RELEASED | ASSIGNED | IN_PROGRESS | UNKNOWN(결과 미확정) | CANCELLING(취소 요청됨) | CANCELLED | FAILED | COMPLETED
   *     loadUnits:[{ id, type, sku, skuName, qty, vehicleId, transportOrderId }],                       지금 로봇에 실려 있는 적재 단위와 그 내용
   *     locations:[{ code, loadUnits, sku?, skuName?, onHand?, reserved?, allocated? }],                 로케이션별 토트 수와 재고 수량(바뀐 것만 보내도 된다)
   *     inventoryEvents:[{ seq, time, type, locationCode, sku, skuName, qty, loadUnitId?, transportOrderId?, vehicleId? }],   최근 재고 변동(오래된 것부터)
   *         type: RESERVED | ALLOCATED | TOTE_RETRIEVED | PICK_CONFIRMED | RECEIVED | REPLENISHED (그 밖의 값은 그대로 표시)
   *     alarms:[{ id, priority, message, vehicleId, status }],
   *     metrics:{ lph, utilization(0~1), avgWaitSec, deadlocks,                              정의서 7장의 지표 4종
   *               completionRate?(0~1), avgCycleTimeSec?, recoveryTimeSec?, reassignments? } }   보조 지표(있는 것만 표시). 복구 시간 = 서버 재시작 → 전 로봇 상태 일치까지
   *   state: OFFLINE | ERROR | PAUSED | CHARGING | EXECUTING | IDLE,  subState(EXECUTING 일 때): MOVING | BLOCKED | LOADING | UNLOADING
   *   x,y,theta 는 VDA 5050 agvPosition 과 같다. 없으면 lastNodeId 의 좌표로 그린다.
   * POST /api/fleet/pause · /api/fleet/resume · /api/alarms/{id}/ack · /api/transport-orders/{id}/cancel · (시뮬레이터) /sim/vehicles/{id}/fault
   */
  const apiBase = Q.has('api') ? (Q.get('api') === '' || Q.get('api') === '.' ? location.origin : trim(Q.get('api'))) : null;
  const simBase = Q.get('sim') ? trim(Q.get('sim')) : apiBase,
    wsUrl = Q.get('ws'),
    wsTopic = Q.get('topic') || '/topic/fleet',
    pollMs = Math.max(200, +(Q.get('poll') || 1000));
  const live = embed || !!apiBase;
  // 서버 경로. 정답 서버의 실제 경로와 다르면 이 표만 고친다.
  const EP = {
    map: '/api/map',
    state: '/api/fleet/state',
    pause: '/api/fleet/pause',
    resume: '/api/fleet/resume',
    ack: '/api/alarms/{id}/ack',
    cancel: '/api/transport-orders/{id}/cancel',
    fault: '/sim/vehicles/{id}/fault',
  };
  root.classList.add(full ? 'full' : 'clean', live ? 'live' : 'demo');

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  } catch (e) {
    $('fallback').style.display = 'flex';
    return;
  }
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  // 화질 등급: 시작할 때 기기를 보고 정하고, 처음 1초쯤의 프레임 시간을 재서 바로 맞춘다. 그 뒤에도 느리면 한 단계씩 낮춘다(다시 올리지는 않는다).
  //   high: 화면 픽셀의 2~3배로 그림 + 주변 차폐 + 빛 번짐 + 그림자 4096
  //   mid : 화면 픽셀의 1.25~2배로 그림 + 빛 번짐 + 그림자 2048
  //   low : 화면 픽셀의 1~1.5배로 그림 + 후처리 없음 + 그림자 1024
  //   ?tier=high|mid|low 로 고정, ?q= 로 해상도 배율만 고정, ?fx=0 으로 후처리만 끌 수 있다.
  const DPR = window.devicePixelRatio || 1;
  const TIERS = {
    high: { q: Math.min(3, Math.max(2, DPR * 1.5)), ao: true, fx: true, shadow: 4096 },
    mid: { q: Math.min(2, Math.max(1.25, DPR)), ao: false, fx: true, shadow: 2048 },
    low: { q: Math.min(1.5, Math.max(1, DPR * 0.75)), ao: false, fx: false, shadow: 1024 },
  };
  const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches; // 휴대폰·태블릿
  const weak = (navigator.hardwareConcurrency || 8) <= 4 || (navigator.deviceMemory || 8) <= 4; // 코어·메모리가 적은 기기
  const tierFixed = TIERS[Q.get('tier')] ? Q.get('tier') : null;
  let tier = tierFixed || (lite || coarse ? 'low' : weak ? 'mid' : 'high');
  let quality = Q.get('q') ? Math.max(0.5, Math.min(4, +Q.get('q'))) : TIERS[tier].q;
  renderer.setPixelRatio(quality);
  const still = Q.get('still') === '1'; // 정지 화면(대기 이미지를 찍을 때): 시뮬레이션과 카메라를 멈춘다

  // ===== 후처리 =====  주변 차폐(틈·모서리의 그늘) → 빛 번짐(상태등·화면) → 톤 매핑.  ?fx=0 으로 끌 수 있다.
  let composer = null,
    aoPass = null,
    fxOn = Q.get('fx') !== '0' && TIERS[tier].fx;
  const noAO = (m) => {
    m.userData.noAO = true;
    return m;
  }; // 반투명 표시물은 그늘 계산에서 뺀다
  function setupFx() {
    composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 }));
    composer.addPass(new RenderPass(scene, camera));
    const gtao = new GTAOPass(scene, camera, 4, 4);
    gtao.blendIntensity = 0.85;
    gtao.updateGtaoMaterial({ radius: 0.5, distanceExponent: 1.5, thickness: 1.2, scale: 1.15, samples: 12, screenSpaceRadius: false });
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, radiusExponent: 1.5, rings: 2, samples: 8 });
    if (typeof gtao._overrideVisibility === 'function' && Array.isArray(gtao._visibilityCache))
      gtao._overrideVisibility = function () {
        const cache = this._visibilityCache;
        this.scene.traverse((o) => {
          if (o.visible && (o.isPoints || o.isLine || o.isSprite || o.userData.noAO)) {
            o.visible = false;
            cache.push(o);
          }
        });
      };
    gtao.enabled = TIERS[tier].ao;
    aoPass = gtao;
    composer.addPass(gtao);
    composer.addPass(new UnrealBloomPass(new THREE.Vector2(4, 4), 0.38, 0.5, 1.5));
    composer.addPass(new OutputPass());
  }

  // ===== 외부 3D 모델(선택) =====  ?models=models/ 를 주면 그 폴더의 glb 로 바꿔 그린다. 파일이 없으면 기본 도형을 쓴다.
  //   규격: 1 단위 = 1 m, 위쪽 = +Y, 앞쪽 = +Z, 원점 = 바닥 중앙.  로봇 모델 안의 이름 있는 노드: led(상태등) · lift(승강부) · load(실린 화물)
  const modelDir = Q.get('models'),
    MODEL_FILES = { TOTE: 'amr-tote.glb', PALLET: 'amr-pallet.glb', worker: 'worker.glb', forklift: 'forklift.glb' },
    models = {};
  function loadModels() {
    if (!modelDir) return Promise.resolve();
    const ld = new GLTFLoader(),
      dir = modelDir.replace(/\/?$/, '/');
    return Promise.all(
      Object.keys(MODEL_FILES).map(
        (k) =>
          new Promise((res) =>
            ld.load(
              dir + MODEL_FILES[k],
              (g) => {
                g.scene.traverse((o) => {
                  if (o.isMesh) {
                    o.castShadow = true;
                    o.receiveShadow = true;
                  }
                });
                models[k] = g.scene;
                res();
              },
              undefined,
              () => res(),
            ),
          ),
      ),
    );
  }

  const eng = live || typeof createEngine !== 'function' ? null : createEngine({ robots: 14 });
  if (eng) for (let i = 0; i < 1800; i++) eng.step(1 / 30); // 60초 미리 돌려 첫 화면부터 창고가 일하는 중이게 한다
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const STATE = {
    MOVING: 0x2f7bff,
    BLOCKED: 0xffaa00,
    PAUSED: 0xffaa00,
    LOADING: 0x12c99b,
    UNLOADING: 0x12c99b,
    CHARGING: 0x9b7bff,
    ERROR: 0xff2d42,
    IDLE: 0xb8c0ca,
    OFFLINE: 0x59616b,
    POSITION_UNKNOWN: 0xa855f7,
    UNAVAILABLE: 0x7d8794,
  };
  const STATE_KO = {
    MOVING: '이동',
    BLOCKED: '허가 대기',
    PAUSED: '정지',
    LOADING: '적재',
    UNLOADING: '하역',
    CHARGING: '충전',
    ERROR: '오류',
    IDLE: '대기',
    OFFLINE: '연결 끊김',
    POSITION_UNKNOWN: '위치 모름',
    UNAVAILABLE: '배정 제외',
  };
  const UNK = 0xff5ca8,
    ORDER_KO = {
      CREATED: '생성',
      RELEASED: '대기',
      ASSIGNED: '배정',
      IN_PROGRESS: '수행 중',
      UNKNOWN: '미확정',
      CANCELLING: '취소 중',
      CANCELLED: '취소됨',
      FAILED: '실패',
      COMPLETED: '완료',
    };
  const rawState = (v) => (v.state === 'EXECUTING' ? v.subState || 'MOVING' : v.state);
  const keyOf = (v) => (rawState(v) in STATE ? rawState(v) : 'OFFLINE'); // 모르는 값이나 빈 값은 회색(OFFLINE 색)으로
  const L = (hex) => new THREE.Color(hex);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(24, 1, 1, 500);
  if (fxOn) {
    try {
      setupFx();
    } catch (e) {
      composer = null;
    }
  }
  const center = new THREE.Vector3();
  // 환경 조명: 실내 스튜디오 환경을 만들어 모든 재질이 주변 빛과 반사를 받게 한다 (별도 이미지 파일 없이 생성)
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.42;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x70767e, 0.45));
  const sun = new THREE.DirectionalLight(0xfff3e2, 2.3);
  sun.castShadow = true;
  sun.shadow.mapSize.set(TIERS[tier].shadow, TIERS[tier].shadow);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.02;
  sun.shadow.radius = 2.5;
  scene.add(sun);
  scene.add(sun.target);
  const fill = new THREE.DirectionalLight(0xbfd4ff, 0.3);
  scene.add(fill);

  // ----- 도우미 -----
  function tex(w, h, draw) {
    const cv = document.createElement('canvas');
    cv.width = w;
    cv.height = h;
    draw(cv.getContext('2d'), w, h);
    const t = new THREE.CanvasTexture(cv);
    t.anisotropy = renderer.capabilities.getMaxAnisotropy();
    t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }
  function rr(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }
  function flatG(w, d) {
    const g = new THREE.PlaneGeometry(w, d);
    g.rotateX(-Math.PI / 2);
    return g;
  }
  function rrShape(w, d, r) {
    const s = new THREE.Shape(),
      x = -w / 2,
      y = -d / 2;
    s.moveTo(x + r, y);
    s.lineTo(x + w - r, y);
    s.quadraticCurveTo(x + w, y, x + w, y + r);
    s.lineTo(x + w, y + d - r);
    s.quadraticCurveTo(x + w, y + d, x + w - r, y + d);
    s.lineTo(x + r, y + d);
    s.quadraticCurveTo(x, y + d, x, y + d - r);
    s.lineTo(x, y + r);
    s.quadraticCurveTo(x, y, x + r, y);
    return s;
  }
  function slabG(w, d, r, h) {
    const g = new THREE.ExtrudeGeometry(rrShape(w, d, r), { depth: h, bevelEnabled: false, curveSegments: 6 });
    g.rotateX(-Math.PI / 2);
    return g;
  }
  function seeded(s) {
    return () => {
      s = (s * 16807) % 2147483647;
      return s / 2147483647;
    };
  }
  const FONT = '"Pretendard", "Noto Sans KR", sans-serif';
  function sign(text, x, y, z, o) {
    o = o || {};
    const t = tex(512, 224, (g) => {
      g.fillStyle = o.bg || 'rgba(12,14,18,.9)';
      rr(g, 12, 28, 488, 168, 34);
      g.fill();
      g.strokeStyle = o.line || 'rgba(255,255,255,.3)';
      g.lineWidth = 6;
      g.stroke();
      g.fillStyle = o.fg || '#fff';
      g.font = '700 ' + (o.size || 100) + 'px ' + FONT;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(text, 256, 118);
    });
    const sp = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: t, transparent: true, depthTest: !o.onTop, depthWrite: false, toneMapped: false }),
    );
    const s = o.scale || 1;
    sp.scale.set(1.28 * s, 0.56 * s, 1);
    sp.position.set(x, y, z);
    if (o.onTop) sp.renderOrder = 10;
    (o.parent || scene).add(sp);
    return sp;
  }
  // 여러 부품을 한 덩어리(정점 색)로 합쳐 그리는 빌더
  function Builder() {
    const P = [],
      N = [],
      C = [],
      I = [];
    let base = 0;
    const m = new THREE.Matrix4(),
      par = new THREE.Matrix4(),
      q = new THREE.Quaternion(),
      e = new THREE.Euler(),
      s3 = new THREE.Vector3(),
      pos = new THREE.Vector3(),
      v = new THREE.Vector3(),
      c = new THREE.Color(),
      nm = new THREE.Matrix3();
    const UB = new THREE.BoxGeometry(1, 1, 1),
      UC = new THREE.CylinderGeometry(1, 1, 1, 16),
      US = new THREE.SphereGeometry(1, 16, 12),
      UH = new THREE.SphereGeometry(1, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2);
    const api = {
      at(x, y, z, ry) {
        e.set(0, ry || 0, 0);
        q.setFromEuler(e);
        par.compose(pos.set(x, y, z), q, s3.set(1, 1, 1));
        return api;
      },
      reset() {
        par.identity();
        return api;
      },
      geo(g, sx, sy, sz, x, y, z, hex, rx, ry, rz) {
        e.set(rx || 0, ry || 0, rz || 0);
        q.setFromEuler(e);
        m.compose(pos.set(x, y, z), q, s3.set(sx, sy, sz)).premultiply(par);
        nm.getNormalMatrix(m);
        c.setHex(hex);
        const p = g.attributes.position,
          n = g.attributes.normal;
        for (let i = 0; i < p.count; i++) {
          v.fromBufferAttribute(p, i).applyMatrix4(m);
          P.push(v.x, v.y, v.z);
          v.fromBufferAttribute(n, i).applyMatrix3(nm).normalize();
          N.push(v.x, v.y, v.z);
          C.push(c.r, c.g, c.b);
        }
        if (g.index) {
          const ix = g.index.array;
          for (let i = 0; i < ix.length; i++) I.push(ix[i] + base);
        } else for (let i = 0; i < p.count; i++) I.push(base + i);
        base += p.count;
        return api;
      },
      box(w, h, d, x, y, z, hex, ry) {
        return api.geo(UB, w, h, d, x, y, z, hex, 0, ry || 0, 0);
      },
      cyl(r, h, x, y, z, hex, rx, rz) {
        return api.geo(UC, r, h, r, x, y, z, hex, rx || 0, 0, rz || 0);
      },
      sph(r, x, y, z, hex) {
        return api.geo(US, r, r, r, x, y, z, hex);
      },
      dome(r, x, y, z, hex) {
        return api.geo(UH, r, r, r, x, y, z, hex);
      },
      build() {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
        g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
        g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
        g.setIndex(I);
        return g;
      },
    };
    return api;
  }
  const solidMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.05 });
  const robotMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.36, metalness: 0.3 }); // 도장한 금속 차체
  const GLOW = 2.4; // 1 보다 밝은 색은 후처리에서 빛 번짐이 된다
  const glowMat = new THREE.MeshBasicMaterial({ vertexColors: true, color: new THREE.Color(GLOW, GLOW, GLOW) });
  function addMesh(geo, mat, cast, recv) {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = cast !== false;
    m.receiveShadow = recv !== false;
    scene.add(m);
    return m;
  }
  function person(B, x, z, ry, vest, o) {
    o = o || {};
    const navy = 0x263140,
      skin = 0xd9b594,
      shirt = 0x3b4654;
    if (o.seated) {
      B.at(x, 0, z, ry)
        .cyl(0.2, 0.05, 0, 0.46, -0.02, 0x22262c)
        .cyl(0.03, 0.44, 0, 0.23, -0.02, 0x5a616b)
        .box(0.42, 0.5, 0.05, 0, 0.78, -0.24, 0x22262c)
        .box(0.13, 0.12, 0.44, -0.09, 0.55, 0.18, navy)
        .box(0.13, 0.12, 0.44, 0.09, 0.55, 0.18, navy)
        .cyl(0.06, 0.5, -0.09, 0.26, 0.4, navy)
        .cyl(0.06, 0.5, 0.09, 0.26, 0.4, navy)
        .box(0.36, 0.5, 0.2, 0, 0.83, -0.04, vest)
        .cyl(0.05, 0.4, -0.23, 0.86, 0.12, shirt, -1.0)
        .cyl(0.05, 0.4, 0.23, 0.86, 0.12, shirt, -1.0)
        .sph(0.125, 0, 1.25, -0.02, skin)
        .dome(0.132, 0, 1.27, -0.03, 0x2a2f38)
        .reset();
      return;
    }
    const reach = o.reach === undefined ? -0.95 : o.reach;
    B.at(x, 0, z, ry)
      .box(0.11, 0.06, 0.24, -0.09, 0.03, 0.04, 0x15171b)
      .box(0.11, 0.06, 0.24, 0.09, 0.03, 0.04, 0x15171b)
      .cyl(0.075, 0.78, -0.09, 0.45, 0, navy)
      .cyl(0.075, 0.78, 0.09, 0.45, 0, navy)
      .box(0.37, 0.52, 0.21, 0, 1.1, 0, vest)
      .box(0.38, 0.05, 0.22, 0, 1.02, 0, 0xdde1e4)
      .box(0.38, 0.05, 0.22, 0, 1.18, 0, 0xdde1e4)
      .cyl(0.055, 0.46, -0.235, 1.12, 0.13, shirt, reach)
      .cyl(0.055, 0.46, 0.235, 1.12, 0.13, shirt, reach)
      .sph(0.05, -0.235, 1.0, 0.32, skin)
      .sph(0.05, 0.235, 1.0, 0.32, skin)
      .cyl(0.05, 0.08, 0, 1.4, 0, skin)
      .sph(0.125, 0, 1.53, 0, skin)
      .dome(0.138, 0, 1.55, 0, o.hat || 0xf4f5f6)
      .box(0.2, 0.02, 0.1, 0, 1.56, 0.14, o.hat || 0xf4f5f6)
      .reset();
  }

  // ----- 지도에서 만든 장면 상태 -----
  let map = null,
    world = null,
    nodeBy = {},
    nodeList = [],
    built = false;
  let X0,
    X1,
    Z0,
    Z1,
    FX0,
    FX1,
    FZ0,
    FZ1,
    CVZ,
    CVX,
    cvA = 0,
    cvLen = 0;
  let tiles,
    ring,
    cvTotes,
    cvFill,
    rackTotes,
    rackSlot = {},
    rackShown = {},
    rackGoal = {},
    rackNext = {},
    deskTote = {},
    G = {};
  const movers = [],
    flashes = [],
    locBy = {};
  let selBox = null,
    selLoc = null;
  const CVN = 40,
    cvItems = [],
    cvWait = [],
    cvFrom = {},
    FILL = [0xe4e1da, 0xc9a36b, 0x3e8e5a, 0xe0b33a, 0xc7352b];
  let cvSeen = null;
  const hash = (t) => {
    let h = 0;
    for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
    return h;
  };
  const bots = {},
    M = new THREE.Matrix4(),
    col = new THREE.Color();
  const CAPV = 6,
    LV = [0.14, 0.56, 0.98];

  function build(mp) {
    map = mp;
    const rnd = seeded(7);
    const place3 = (m, x, z, ry) => {
      const c = m.clone(true);
      c.position.set(x, 0, z);
      c.rotation.y = ry;
      scene.add(c);
    };
    const human = (x, z, ry, vest, o) => {
      if (models.worker && !(o && o.seated)) place3(models.worker, x, z, ry);
      else person(S, x, z, ry, vest, o);
    };
    nodeList = mp.nodes.map((n, i) => ({ i, id: n.nodeId, x: n.x, z: n.y }));
    nodeBy = {};
    nodeList.forEach((n) => {
      nodeBy[n.id] = n;
    });
    const locs = mp.locations || [],
      of = (t) =>
        locs.filter((l) => l.type === t && nodeBy[l.nodeId]).map((l) => ({ code: l.code, x: nodeBy[l.nodeId].x, z: nodeBy[l.nodeId].z }));
    const stations = of('PICK_STATION').sort((a, b) => a.x - b.x),
      chargers = of('CHARGING_STATION'),
      parks = of('PARK_POSITION'),
      spots = of('PACK_STATION').concat(of('STAGING'), of('OUTBOUND_DOCK')), // 포장 · 출고 대기 · 출고 도크: 바닥 표시와 이름표만
      docks = of('INBOUND_DOCK').sort((a, b) => a.x - b.x);
    const storage = locs.filter((l) => l.type === 'STORAGE' && nodeBy[l.nodeId]);
    const xs = nodeList.map((n) => n.x),
      zs = nodeList.map((n) => n.z);
    const zone = (mp.zones || []).find((z) => z.type === 'ROBOT_ZONE') || {
      x0: Math.min.apply(0, xs) - 0.75,
      y0: Math.min.apply(0, zs) - 0.78,
      x1: Math.max.apply(0, xs) + 0.75,
      y1: Math.max.apply(0, zs) + 0.62,
    };
    FX0 = zone.x0;
    FX1 = zone.x1;
    FZ0 = zone.y0;
    FZ1 = zone.y1;
    X0 = FX0 - 5.65;
    X1 = FX1 + 1.85;
    Z0 = Math.min(FZ0 - 3.92, Math.min.apply(0, zs) - 2.7);
    Z1 = FZ1 + 3.78;
    CVZ = FZ1 + 1.83;
    CVX = FX0 - 1.45;
    center.set((X0 + X1) / 2, 0, (Z0 + Z1) / 2);
    sun.position.set(center.x - 13, 30, center.z + 11);
    sun.target.position.copy(center);
    fill.position.set(center.x + 16, 12, center.z - 14);
    const sc = sun.shadow.camera,
      ext = Math.max(X1 - X0, Z1 - Z0) * 0.66;
    sc.left = -ext;
    sc.right = ext;
    sc.top = ext * 0.75;
    sc.bottom = -ext * 0.75;
    sc.near = 1;
    sc.far = 95;
    sc.updateProjectionMatrix();
    const dockX = docks.filter((d) => d.z < FZ0).map((d) => d.x),
      firstDock = dockX.length ? dockX[0] : X1 - 8;
    const outZ = [FZ1 - 2.02, FZ1 + 1.13];

    // ===== 바닥 도색 =====
    const PPU = Math.min(96, Math.floor(4096 / (X1 - X0)));
    const floorTex = tex(Math.round((X1 - X0) * PPU), Math.round((Z1 - Z0) * PPU), (g, W, H) => {
      const X = (x) => (x - X0) * PPU,
        Z = (z) => (z - Z0) * PPU,
        U = PPU,
        r2 = seeded(11);
      g.fillStyle = '#979B9F';
      g.fillRect(0, 0, W, H);
      for (let i = 0; i < 9000; i++) {
        const a = r2() * 0.05;
        g.fillStyle = (r2() < 0.5 ? 'rgba(255,255,255,' : 'rgba(0,0,0,') + a.toFixed(3) + ')';
        const d = 3 + r2() * 22;
        g.fillRect(r2() * W, r2() * H, d, d * (0.3 + r2()));
      }
      g.strokeStyle = 'rgba(0,0,0,.16)';
      g.lineWidth = 2;
      for (let x = Math.ceil(X0 / 6) * 6; x < X1; x += 6) {
        g.beginPath();
        g.moveTo(X(x), 0);
        g.lineTo(X(x), H);
        g.stroke();
      }
      for (let z = Math.ceil(Z0 / 6) * 6; z < Z1; z += 6) {
        g.beginPath();
        g.moveTo(0, Z(z));
        g.lineTo(W, Z(z));
        g.stroke();
      }
      g.fillStyle = '#7D8287';
      g.fillRect(X(FX0), Z(FZ0), (FX1 - FX0) * U, (FZ1 - FZ0) * U);
      g.fillStyle = 'rgba(0,0,0,.2)';
      storage.forEach((l) => g.fillRect(X(l.x) - U * 0.5, Z(l.y) - U * 0.5, U, U));
      g.fillStyle = 'rgba(0,0,0,.055)';
      nodeList.forEach((n) => {
        g.fillRect(X(n.x) - U * 0.5, Z(n.z) - U * 0.3, U, U * 0.6);
        g.fillRect(X(n.x) - U * 0.3, Z(n.z) - U * 0.5, U * 0.6, U);
      });
      nodeList.forEach((n) => {
        const cx = X(n.x),
          cz = Z(n.z);
        g.fillStyle = '#16181C';
        g.fillRect(cx - U * 0.085, cz - U * 0.085, U * 0.17, U * 0.17);
        g.fillStyle = '#F2F3F4';
        g.fillRect(cx - U * 0.065, cz - U * 0.065, U * 0.13, U * 0.13);
        g.fillStyle = '#16181C';
        g.fillRect(cx - U * 0.045, cz - U * 0.045, U * 0.04, U * 0.04);
        g.fillRect(cx + U * 0.005, cz - U * 0.045, U * 0.04, U * 0.04);
        g.fillRect(cx - U * 0.045, cz + U * 0.005, U * 0.04, U * 0.04);
        g.fillRect(cx + U * 0.012, cz + U * 0.012, U * 0.025, U * 0.025);
      });
      g.setLineDash([U * 0.18, U * 0.14]);
      g.strokeStyle = '#E8B800';
      g.lineWidth = U * 0.07;
      chargers.forEach((c) => g.strokeRect(X(c.x) - U * 0.44, Z(c.z) - U * 0.44, U * 0.88, U * 0.88));
      docks.forEach((d) => g.strokeRect(X(d.x) - U * 0.6, Z(d.z) - U * 0.62, U * 1.2, U * 1.24));
      spots.forEach((d) => g.strokeRect(X(d.x) - U * 0.44, Z(d.z) - U * 0.44, U * 0.88, U * 0.88));
      // 파킹 포지션: 파란 점선 칸과 P
      g.strokeStyle = '#2F7BFF';
      parks.forEach((c) => g.strokeRect(X(c.x) - U * 0.4, Z(c.z) - U * 0.4, U * 0.8, U * 0.8));
      g.fillStyle = 'rgba(47,123,255,.75)';
      g.font = '700 ' + Math.round(U * 0.42) + 'px sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      parks.forEach((c) => g.fillText('P', X(c.x), Z(c.z)));
      g.setLineDash([]);
      g.strokeStyle = '#E8B800';
      g.lineWidth = U * 0.09;
      g.strokeRect(X(FX0) - U * 0.1, Z(FZ0) - U * 0.1, (FX1 - FX0 + 0.2) * U, (FZ1 - FZ0 + 0.2) * U);
      const walk = (x, z, w, d) => {
        g.fillStyle = '#256B49';
        g.fillRect(X(x), Z(z), w * U, d * U);
        g.fillStyle = 'rgba(255,255,255,.85)';
        if (w > d) {
          g.fillRect(X(x), Z(z), w * U, U * 0.05);
          g.fillRect(X(x), Z(z + d) - U * 0.05, w * U, U * 0.05);
        } else {
          g.fillRect(X(x), Z(z), U * 0.05, d * U);
          g.fillRect(X(x + w) - U * 0.05, Z(z), U * 0.05, d * U);
        }
      };
      walk(FX0 - 0.45, FZ1 + 2.58, X1 - 0.4 - (FX0 - 0.45), 0.8);
      walk(X1 - 1.25, FZ0 + 0.18, 0.8, FZ1 + 2.58 - (FZ0 + 0.18) + 0.8);
      stations.forEach((st) => {
        g.fillStyle = '#2A2D32';
        rr(g, X(st.x - 0.62), Z(FZ1 + 0.16), U * 1.24, U * 1.05, U * 0.06);
        g.fill();
        g.strokeStyle = '#E8B800';
        g.lineWidth = U * 0.045;
        g.stroke();
      });
      const hatch = (x, z, w, d) => {
        g.save();
        g.beginPath();
        g.rect(X(x), Z(z), w * U, d * U);
        g.clip();
        g.strokeStyle = '#E8B800';
        g.lineWidth = U * 0.07;
        for (let k = -d; k < w + d; k += 0.34) {
          g.beginPath();
          g.moveTo(X(x + k), Z(z));
          g.lineTo(X(x + k + d), Z(z + d));
          g.stroke();
        }
        g.restore();
        g.strokeStyle = '#E8B800';
        g.lineWidth = U * 0.07;
        g.strokeRect(X(x), Z(z), w * U, d * U);
      };
      dockX.forEach((x) => hatch(x - 1.3, Z0 + 0.35, 2.6, 1.1));
      outZ.forEach((z) => hatch(X0 + 0.35, z - 1.2, 1.25, 2.4));
      g.strokeStyle = '#E8B800';
      g.lineWidth = U * 0.05;
      [
        [X0 + 1.45, FZ1 - 3.02],
        [X0 + 2.65, FZ1 - 3.02],
        [X0 + 1.45, FZ1 - 1.62],
        [X0 + 1.45, FZ1 + 1.78],
      ].forEach((p) => g.strokeRect(X(p[0]) - U * 0.6, Z(p[1]) - U * 0.55, U * 1.2, U * 1.1));
      g.beginPath();
      g.moveTo(X(X0 + 4), Z(FZ0 - 0.27));
      g.lineTo(X(firstDock - 1.2), Z(FZ0 - 0.27));
      g.stroke();
      g.beginPath();
      g.moveTo(X(X0 + 4), Z(Z0 + 1.5));
      g.lineTo(X(firstDock - 1.2), Z(Z0 + 1.5));
      g.stroke();
      const stencil = (t, x, z, size, colr) => {
        g.fillStyle = colr || 'rgba(255,255,255,.78)';
        g.font = '800 ' + Math.round(size * U) + 'px ' + FONT;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(t, X(x), Z(z));
      };
      if (dockX.length) stencil('입고', (dockX[0] + dockX[dockX.length - 1]) / 2 + 1.5, Z0 + 1.9, 0.56);
      stencil('출고', X0 + 3.4, FZ1 - 0.32, 0.62);
      stencil('포장', X0 + 1.9, FZ0 + 2.98, 0.55);
      stencil('로봇 작업 구역 · 출입 금지', (FX0 + FX1) / 2, FZ1 + 1.33, 0.3, '#E8B800');
    });
    const dark = new THREE.MeshStandardMaterial({ color: L(0x15171b), roughness: 0.9 });
    const slab = new THREE.Mesh(new THREE.BoxGeometry(X1 - X0, 0.6, Z1 - Z0), [
      dark,
      dark,
      new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.66, metalness: 0 }),
      dark,
      new THREE.MeshStandardMaterial({ color: L(0x22252b), roughness: 0.9 }),
      dark,
    ]);
    slab.position.set(center.x, -0.3, center.z);
    slab.receiveShadow = true;
    scene.add(slab);
    const under = tex(256, 256, (g) => {
      const gr = g.createRadialGradient(128, 128, 30, 128, 128, 128);
      gr.addColorStop(0, 'rgba(0,0,0,.75)');
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr;
      g.fillRect(0, 0, 256, 256);
    });
    const sh = new THREE.Mesh(
      flatG((X1 - X0) * 1.5, (Z1 - Z0) * 1.65),
      new THREE.MeshBasicMaterial({ map: under, transparent: true, depthWrite: false, toneMapped: false }),
    );
    sh.position.set(center.x, -0.64, center.z);
    scene.add(noAO(sh));

    // ===== 건물 · 설비 =====
    const S = Builder(),
      E = Builder();
    const WALL = 0xd9dcde,
      BAND = 0x2e4a70,
      STEEL = 0x3a3f47,
      LIGHT = 0xc5cbd2,
      YEL = 0xf0c000,
      WOOD = 0xa07e50,
      CART = [0xc9a36b, 0xbe9660, 0xd4b07a, 0xe4e1da];
    S.box(X1 - X0, 3.4, 0.2, center.x, 1.7, Z0 + 0.1, WALL)
      .box(X1 - X0, 0.9, 0.24, center.x, 0.45, Z0 + 0.1, BAND)
      .box(X1 - X0, 0.08, 0.26, center.x, 3.4, Z0 + 0.1, 0x9aa1a9);
    S.box(0.2, 3.4, Z1 - Z0, X0 + 0.1, 1.7, center.z, WALL)
      .box(0.24, 0.9, Z1 - Z0, X0 + 0.1, 0.45, center.z, BAND)
      .box(0.26, 0.08, Z1 - Z0, X0 + 0.1, 3.4, center.z, 0x9aa1a9);
    for (let x = X0 + 4.2; x < X1 - 1; x += 5.6)
      if (!dockX.some((d) => Math.abs(d - x) < 1.6)) S.box(0.2, 3.4, 0.2, x, 1.7, Z0 + 0.3, 0x8a929b);
    for (let z = Z0 + 3.3; z < Z1 - 1; z += 4.6)
      if (!outZ.some((d) => Math.abs(d - z) < 1.6)) S.box(0.2, 3.4, 0.2, X0 + 0.3, 1.7, z, 0x8a929b);
    function dock(x, z, ry, open, label) {
      S.at(x, 0, z, ry)
        .box(2.9, 0.16, 0.14, 0, 3.0, 0.02, STEEL)
        .box(0.16, 3.0, 0.14, -1.37, 1.5, 0.02, STEEL)
        .box(0.16, 3.0, 0.14, 1.37, 1.5, 0.02, STEEL);
      if (open) {
        S.box(2.58, 2.2, 0.05, 0, 1.1, 0.0, 0x0c0d10).box(2.58, 0.72, 0.07, 0, 2.56, 0.03, 0xedeff1);
        for (let i = 0; i < 2; i++) S.box(2.58, 0.025, 0.08, 0, 2.4 + i * 0.26, 0.035, 0xb4bac1);
      } else {
        S.box(2.58, 2.92, 0.07, 0, 1.46, 0.03, 0xedeff1);
        for (let i = 1; i < 8; i++) S.box(2.58, 0.025, 0.08, 0, i * 0.365, 0.035, 0xb4bac1);
        S.box(0.5, 0.22, 0.09, 0, 1.75, 0.04, 0x39424d);
      }
      S.box(0.22, 0.5, 0.2, -1.05, 0.45, 0.16, 0x17191d)
        .box(0.22, 0.5, 0.2, 1.05, 0.45, 0.16, 0x17191d)
        .box(2.2, 0.035, 1.0, 0, 0.018, 0.7, 0x6f757d)
        .cyl(0.07, 0.9, -1.55, 0.45, 0.55, YEL)
        .cyl(0.07, 0.9, 1.55, 0.45, 0.55, YEL)
        .reset();
      E.at(x, 0, z, ry)
        .box(0.12, 0.12, 0.05, -1.62, 2.5, 0.1, open ? 0x2fe07a : 0xff3b30)
        .reset();
      sign(label, x + (ry ? 0.2 : 0), 3.34, z + (ry ? 0 : 0.2), { scale: 0.62, bg: '#1E5FB3', line: 'rgba(255,255,255,0)', size: 104 });
    }
    docks.filter((d) => d.z < FZ0).forEach((d, i) => dock(d.x, Z0 + 0.2, 0, i % 2 === 0, d.code));
    dock(X0 + 0.2, outZ[0], Math.PI / 2, false, 'DO-01');
    dock(X0 + 0.2, outZ[1], Math.PI / 2, true, 'DO-02');
    S.box(0.95, 2.05, 0.06, X1 - 1.0, 1.025, Z0 + 0.23, 0x35506f);
    E.box(0.5, 0.2, 0.05, X1 - 1.0, 2.3, Z0 + 0.24, 0x25c46b);

    // 관제실
    const CR = { x0: X0 + 0.2, x1: X0 + 3.5, z0: Z0 + 0.2, z1: Z0 + 2.75, h: 2.55 },
      crx = (CR.x0 + CR.x1) / 2,
      crz = (CR.z0 + CR.z1) / 2;
    S.box(CR.x1 - CR.x0 + 0.1, 0.1, 0.1, crx, CR.h, CR.z1, 0x2b303a)
      .box(0.1, 0.1, CR.z1 - CR.z0 + 0.1, CR.x1, CR.h, crz, 0x2b303a)
      .box(CR.x1 - CR.x0, 0.85, 0.08, crx, 0.425, CR.z1, 0xeceef0)
      .box(0.08, 0.85, CR.z1 - CR.z0, CR.x1, 0.425, crz, 0xeceef0);
    [
      [CR.x1, CR.z1],
      [CR.x0 + 0.05, CR.z1],
      [CR.x1, CR.z0 + 0.05],
      [crx, CR.z1],
    ].forEach((p) => S.box(0.09, CR.h, 0.09, p[0], CR.h / 2, p[1], 0x2b303a));
    S.box(2.6, 0.05, 0.7, crx - 0.1, 0.74, CR.z0 + 0.75, 0xd8dce0)
      .box(0.06, 0.72, 0.6, crx - 1.3, 0.36, CR.z0 + 0.75, STEEL)
      .box(0.06, 0.72, 0.6, crx + 1.1, 0.36, CR.z0 + 0.75, STEEL);
    [-0.85, -0.1, 0.65].forEach((d) => {
      S.box(0.05, 0.22, 0.05, crx + d, 0.87, CR.z0 + 0.62, STEEL).box(0.62, 0.38, 0.04, crx + d, 1.15, CR.z0 + 0.6, 0x16181c);
      E.box(0.56, 0.32, 0.01, crx + d, 1.15, CR.z0 + 0.623, 0x9fd4f5);
    });
    human(crx - 0.45, CR.z0 + 1.45, Math.PI, 0x35506f, { seated: true });
    human(crx + 0.5, CR.z0 + 1.5, Math.PI, 0x5b6470, { seated: true });
    const wallTex = tex(512, 256, (g, W, H) => {
      g.fillStyle = '#0B1220';
      g.fillRect(0, 0, W, H);
      g.strokeStyle = 'rgba(120,160,220,.18)';
      g.lineWidth = 1;
      for (let i = 0; i < 28; i++) {
        g.beginPath();
        g.moveTo(20 + i * 17, 28);
        g.lineTo(20 + i * 17, 228);
        g.stroke();
      }
      const r3 = seeded(5);
      g.fillStyle = '#23344F';
      for (let b = 0; b < 9; b++) g.fillRect(34 + b * 51, 58, 34, 120);
      [
        '#2F7BFF',
        '#2F7BFF',
        '#12C99B',
        '#FFAA00',
        '#2F7BFF',
        '#9B7BFF',
        '#2F7BFF',
        '#12C99B',
        '#2F7BFF',
        '#FF2D42',
        '#2F7BFF',
        '#2F7BFF',
      ].forEach((c) => {
        g.fillStyle = c;
        g.fillRect(24 + Math.floor(r3() * 27) * 17, 34 + Math.floor(r3() * 11) * 18, 9, 9);
      });
      g.fillStyle = '#7FD0FF';
      g.fillRect(20, 12, 120, 6);
      g.fillStyle = '#2FE07A';
      g.fillRect(380, 12, 40, 6);
    });
    const vw = new THREE.Mesh(new THREE.PlaneGeometry(2.7, 1.2), new THREE.MeshBasicMaterial({ map: wallTex, toneMapped: false }));
    vw.position.set(crx - 0.1, 1.75, CR.z0 + 0.03);
    scene.add(vw);
    const glass = new THREE.MeshStandardMaterial({
      color: L(0xa9d3e8),
      transparent: true,
      opacity: 0.2,
      roughness: 0.08,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const g1 = new THREE.Mesh(new THREE.PlaneGeometry(CR.x1 - CR.x0, CR.h - 0.92), glass);
    g1.position.set(crx, 0.85 + (CR.h - 0.92) / 2, CR.z1);
    scene.add(noAO(g1));
    const g2 = new THREE.Mesh(new THREE.PlaneGeometry(CR.z1 - CR.z0, CR.h - 0.92), glass);
    g2.rotation.y = Math.PI / 2;
    g2.position.set(CR.x1, 0.85 + (CR.h - 0.92) / 2, crz);
    scene.add(noAO(g2));
    sign('관제실', crx, CR.h + 0.42, CR.z1, { scale: 0.85, size: 96 });

    // 팔레트 랙(예비 재고) · 입고 대기 팔레트 · 지게차
    function pallet(B, x, y, z, ry, empty) {
      B.at(x, y, z, ry || 0)
        .box(1.1, 0.04, 0.95, 0, 0.13, 0, WOOD)
        .box(1.1, 0.04, 0.95, 0, 0.02, 0, WOOD);
      [-0.45, 0, 0.45].forEach((d) => B.box(0.12, 0.08, 0.95, d, 0.075, 0, 0x8a6b42));
      if (!empty) {
        const h = 0.62 + rnd() * 0.32,
          c = CART[Math.floor(rnd() * CART.length)];
        B.box(1.02, h, 0.88, 0, 0.15 + h / 2, 0, c);
        if (c !== 0xe4e1da) B.box(1.03, 0.012, 0.89, 0, 0.15 + h * 0.5, 0, 0xa88555).box(0.012, h, 0.89, 0, 0.15 + h / 2, 0, 0xa88555);
      }
      B.reset();
    }
    const RZ = Z0 + 0.95,
      bw = 2.72,
      rx0 = X0 + 4.05,
      bays = Math.max(0, Math.floor((firstDock - 2.0 - rx0) / bw));
    for (let b = 0; b <= bays && bays; b++) {
      const x = rx0 + b * bw;
      [-0.48, 0.48].forEach((d) => S.box(0.09, 3.15, 0.07, x, 1.575, RZ + d, 0x2b5fae));
      [0.5, 1.5, 2.5].forEach((y) => S.box(0.04, 0.04, 1.0, x, y, RZ, 0x2b5fae));
      S.box(0.13, 0.3, 0.16, x, 0.15, RZ + 0.56, YEL);
    }
    for (let b = 0; b < bays; b++) {
      const x = rx0 + b * bw + bw / 2;
      [1.22, 2.3].forEach((y) => {
        S.box(bw - 0.1, 0.11, 0.055, x, y, RZ - 0.46, 0xe8741c).box(bw - 0.1, 0.11, 0.055, x, y, RZ + 0.46, 0xe8741c);
      });
      [0, 1.28, 2.36].forEach((y) =>
        [-0.64, 0.64].forEach((d) => {
          if (rnd() > 0.16) pallet(S, x + d, y, RZ, 0);
        }),
      );
    }
    dockX.forEach((x, i) => pallet(S, x + 1.5, 0, Z0 + 2.0, 0, i === dockX.length - 1));
    if (bays && models.forklift) place3(models.forklift, rx0 + bays * bw - 2.9, Z0 + 2.55, Math.PI / 2);
    else if (bays)
      (function forklift(x, z, ry) {
        S.at(x, 0, z, ry)
          .box(0.98, 0.5, 1.3, 0, 0.5, -0.05, 0xf2b200)
          .box(1.0, 0.62, 0.42, 0, 0.52, -0.82, 0x2c3038)
          .box(0.5, 0.1, 0.46, 0, 0.82, -0.2, 0x17191d)
          .box(0.5, 0.42, 0.08, 0, 1.06, -0.42, 0x17191d)
          .cyl(0.02, 0.4, 0, 1.0, 0.28, 0x17191d, 0.5)
          .cyl(0.13, 0.025, 0, 1.17, 0.18, 0x17191d, 1.1);
        [
          [-0.44, 0.5],
          [0.44, 0.5],
          [-0.44, -0.62],
          [0.44, -0.62],
        ].forEach((p) => S.box(0.05, 1.15, 0.05, p[0], 1.33, p[1], 0x2c3038));
        S.box(0.98, 0.05, 1.22, 0, 1.92, -0.06, 0x2c3038);
        [-0.3, 0.3].forEach((d) => S.box(0.09, 2.05, 0.12, d, 1.05, 0.72, 0x3a3f47));
        S.box(0.78, 0.42, 0.06, 0, 0.5, 0.81, 0x2c3038).box(0.7, 0.05, 0.05, 0, 1.6, 0.72, 0x3a3f47);
        [-0.24, 0.24].forEach((d) => S.box(0.11, 0.045, 1.05, d, 0.2, 1.36, 0x6f757d));
        [
          [-0.5, 0.42, 0.23],
          [0.5, 0.42, 0.23],
          [-0.47, -0.66, 0.18],
          [0.47, -0.66, 0.18],
        ].forEach((p) => S.cyl(p[2], 0.2, p[0], p[2], p[1], 0x15171b, 0, Math.PI / 2));
        S.reset();
        human(x + Math.sin(ry) * -0.2, z + Math.cos(ry) * -0.2, ry, 0xf07f1e, { seated: true });
        pallet(S, x + Math.sin(ry) * 1.45, 0.2, z + Math.cos(ry) * 1.45, ry);
      })(rx0 + bays * bw - 2.9, Z0 + 2.55, Math.PI / 2);
    if (dockX.length) human(dockX[0] + 1.55, Z0 + 3.05, 2.4, 0xe8c31e, { reach: -0.5 });

    // 충전기
    chargers.forEach((c) => {
      S.box(0.56, 0.52, 0.24, c.x, 0.26, c.z - 0.6, 0x2b3038)
        .box(0.34, 0.07, 0.08, c.x, 0.2, c.z - 0.45, 0xb87333)
        .box(0.05, 1.1, 0.05, c.x + 0.3, 0.55, c.z - 0.72, STEEL);
      E.box(0.3, 0.035, 0.02, c.x, 0.42, c.z - 0.475, STATE.CHARGING).box(0.06, 0.06, 0.02, c.x - 0.18, 0.33, c.z - 0.475, 0x2fe07a);
      sign(c.code, c.x, 1.55, c.z - 0.7, { scale: 0.6, size: 104 });
    });

    parks.forEach((c) => sign(c.code, c.x, 0.95, c.z - 0.55, { scale: 0.45, size: 104 }));
    spots.forEach((c) => sign(c.code, c.x, 1.3, c.z + 0.6, { scale: 0.55, size: 104 }));

    // 안전 펜스 (입고 진입로와 피킹 창은 열어 둔다)
    const wireTex = tex(64, 64, (g) => {
      g.clearRect(0, 0, 64, 64);
      g.strokeStyle = 'rgba(30,33,38,.9)';
      g.lineWidth = 3;
      g.strokeRect(0, 0, 64, 64);
      g.beginPath();
      g.moveTo(32, 0);
      g.lineTo(32, 64);
      g.moveTo(0, 32);
      g.lineTo(64, 32);
      g.stroke();
    });
    wireTex.wrapS = wireTex.wrapT = THREE.RepeatWrapping;
    function fence(x0, z0, x1, z1) {
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.3) return;
      const along = Math.abs(x1 - x0) > Math.abs(z1 - z0),
        n = Math.max(1, Math.round(len / 1.9));
      for (let i = 0; i <= n; i++) S.box(0.06, 1.3, 0.06, x0 + ((x1 - x0) * i) / n, 0.65, z0 + ((z1 - z0) * i) / n, YEL);
      S.box(along ? len : 0.035, 0.035, along ? 0.035 : len, (x0 + x1) / 2, 1.28, (z0 + z1) / 2, 0x30343b).box(
        along ? len : 0.035,
        0.035,
        along ? 0.035 : len,
        (x0 + x1) / 2,
        0.14,
        (z0 + z1) / 2,
        0x30343b,
      );
      const t = wireTex.clone();
      t.needsUpdate = true;
      t.repeat.set(len * 5, 5.6);
      const p = new THREE.Mesh(
        new THREE.PlaneGeometry(len, 1.14),
        new THREE.MeshBasicMaterial({ map: t, transparent: true, opacity: 0.55, depthWrite: false, side: THREE.DoubleSide }),
      );
      p.position.set((x0 + x1) / 2, 0.71, (z0 + z1) / 2);
      if (!along) p.rotation.y = Math.PI / 2;
      scene.add(noAO(p));
    }
    function fenceRow(z, gaps, half) {
      let x = FX0;
      gaps
        .slice()
        .sort((a, b) => a - b)
        .forEach((gx) => {
          fence(x, z, gx - half, z);
          x = gx + half;
        });
      fence(x, z, FX1, z);
    }
    fenceRow(FZ0, dockX, 0.66);
    fence(FX0, FZ0, FX0, FZ1);
    fence(FX1, FZ0, FX1, FZ1);
    fenceRow(
      FZ1,
      stations.map((s) => s.x),
      0.66,
    );

    // 피킹 스테이션
    const TOTEC = [0x2e6db8, 0x2e6db8, 0x8a96a3, 0x2e6db8, 0xc7352b, 0x8a96a3];
    stations.forEach((st, i) => {
      const x = st.x;
      S.box(0.1, 2.1, 0.1, x - 0.66, 1.05, FZ1, YEL)
        .box(0.1, 2.1, 0.1, x + 0.66, 1.05, FZ1, YEL)
        .box(1.42, 0.1, 0.1, x, 2.1, FZ1, YEL);
      E.box(0.025, 1.5, 0.025, x - 0.6, 1.1, FZ1, 0xff3b30).box(0.025, 1.5, 0.025, x + 0.6, 1.1, FZ1, 0xff3b30);
      // 토트를 넘겨받는 롤러 받침
      S.box(0.62, 0.06, 0.5, x, 0.74, FZ1 + 0.05, STEEL)
        .box(0.05, 0.74, 0.05, x - 0.27, 0.37, FZ1 + 0.24, STEEL)
        .box(0.05, 0.74, 0.05, x + 0.27, 0.37, FZ1 + 0.24, STEEL);
      const dt = new THREE.Mesh(
        new THREE.BoxGeometry(0.52, 0.25, 0.38),
        new THREE.MeshStandardMaterial({ color: L(0x2e6db8), roughness: 0.55 }),
      );
      dt.position.set(x, 0.9, FZ1 + 0.05);
      dt.castShadow = true;
      dt.visible = false;
      scene.add(dt);
      deskTote[st.code] = dt;
      S.box(0.06, 1.5, 0.06, x - 0.95, 0.75, FZ1 + 0.38, STEEL)
        .box(0.26, 0.03, 0.26, x - 0.95, 0.015, FZ1 + 0.38, STEEL)
        .box(0.56, 0.36, 0.045, x - 0.95, 1.52, FZ1 + 0.4, 0x16181c);
      E.box(0.5, 0.3, 0.01, x - 0.95, 1.52, FZ1 + 0.426, 0xbfe6ff)
        .box(0.2, 0.05, 0.012, x - 1.06, 1.6, FZ1 + 0.428, 0x2f7bff)
        .box(0.3, 0.025, 0.012, x - 1.01, 1.5, FZ1 + 0.428, 0x5b6b7c);
      const px = x + 1.12,
        pz = FZ1 + 0.8;
      [
        [-0.46, -0.24],
        [0.46, -0.24],
        [-0.46, 0.24],
        [0.46, 0.24],
      ].forEach((p) => S.box(0.04, 1.42, 0.04, px + p[0], 0.71, pz + p[1], 0x8a929b));
      [0.32, 0.72, 1.12].forEach((y, r) => {
        S.box(0.96, 0.03, 0.52, px, y, pz, LIGHT);
        [-0.23, 0.23].forEach((d, k) => {
          S.box(0.4, 0.24, 0.44, px + d, y + 0.135, pz, TOTEC[(i + r * 2 + k) % TOTEC.length]).box(
            0.34,
            0.02,
            0.38,
            px + d,
            y + 0.2,
            pz,
            [0xe4e1da, 0xc9a36b, 0x3e8e5a, 0xe0b33a][(i + r + k) % 4],
          );
          E.box(0.12, 0.025, 0.012, px + d, y - 0.03, pz + 0.262, (i + r + k) % 3 ? 0x1c3a2a : 0x2fe07a);
        });
      });
      human(x + 0.02, FZ1 + 0.72, Math.PI, i % 2 ? 0xf07f1e : 0xe8c31e);
      sign(st.code, x, 2.62, FZ1, { scale: 0.85, size: 104 });
    });

    // 컨베이어: 스테이션 뒤 본선 → 포장 구역
    const cx0 = FX1 - 0.35,
      segB = CVZ - (FZ0 + 2.98);
    cvA = cx0 - CVX;
    cvLen = cvA + segB;
    S.box(cvA + 0.6, 0.1, 0.56, (cx0 + CVX) / 2, 0.7, CVZ, STEEL)
      .box(cvA + 0.6, 0.11, 0.04, (cx0 + CVX) / 2, 0.8, CVZ + 0.3, LIGHT)
      .box(cvA, 0.11, 0.04, (cx0 + CVX) / 2 + 0.3, 0.8, CVZ - 0.3, LIGHT);
    S.box(0.56, 0.1, segB, CVX, 0.7, CVZ - 0.28 - segB / 2, STEEL)
      .box(0.04, 0.11, segB + 0.3, CVX - 0.3, 0.8, CVZ - segB / 2, LIGHT)
      .box(0.04, 0.11, segB, CVX + 0.3, 0.8, CVZ - 0.3 - segB / 2, LIGHT);
    for (let x = CVX + 0.4; x < cx0; x += 1.8) S.box(0.06, 0.66, 0.5, x, 0.33, CVZ, STEEL);
    for (let z = CVZ - segB + 0.4; z < CVZ - 0.4; z += 1.8) S.box(0.5, 0.66, 0.06, CVX, 0.33, z, STEEL);
    S.box(0.5, 0.5, 0.3, cx0 + 0.45, 0.62, CVZ, 0x2c3038);
    E.box(0.1, 0.1, 0.02, cx0 + 0.45, 0.7, CVZ + 0.16, 0x2fe07a);
    const rollTex = tex(32, 16, (g) => {
      g.fillStyle = '#2B2F36';
      g.fillRect(0, 0, 32, 16);
      g.fillStyle = '#9CA3AD';
      g.fillRect(4, 0, 18, 16);
      g.fillStyle = '#D5D9DE';
      g.fillRect(9, 0, 5, 16);
    });
    rollTex.wrapS = rollTex.wrapT = THREE.RepeatWrapping;
    const ta = rollTex.clone();
    ta.needsUpdate = true;
    ta.repeat.set(cvA * 5, 1);
    const ra = new THREE.Mesh(flatG(cvA + 0.5, 0.52), new THREE.MeshStandardMaterial({ map: ta, roughness: 0.32, metalness: 0.7 }));
    ra.position.set((cx0 + CVX) / 2, 0.752, CVZ);
    ra.receiveShadow = true;
    scene.add(ra);
    const tb = rollTex.clone();
    tb.needsUpdate = true;
    tb.repeat.set(segB * 5, 1);
    const rb = new THREE.Mesh(flatG(segB, 0.52), new THREE.MeshStandardMaterial({ map: tb, roughness: 0.32, metalness: 0.7 }));
    rb.rotation.y = Math.PI / 2;
    rb.position.set(CVX, 0.752, CVZ - 0.28 - segB / 2);
    rb.receiveShadow = true;
    scene.add(rb);
    cvTotes = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.52, 0.25, 0.38),
      new THREE.MeshStandardMaterial({ color: L(0x2e6db8), roughness: 0.55 }),
      CVN,
    );
    cvFill = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.44, 0.06, 0.3),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8 }),
      CVN,
    );
    for (let i = 0; i < CVN; i++) {
      cvTotes.setMatrixAt(i, zeroM);
      cvFill.setMatrixAt(i, zeroM);
      cvFill.setColorAt(i, col.setHex(0xffffff));
    }
    stations.forEach((st) => {
      cvFrom[st.code] = cx0 - st.x;
    }); // 스테이션 앞 컨베이어 위치
    [cvTotes, cvFill].forEach((m) => {
      m.castShadow = true;
      m.frustumCulled = false;
      scene.add(m);
    });

    // 포장대(PK) · 롤테이너 · 출고 팔레트
    [0, 1, 2].forEach((i) => {
      const x = X0 + 2.78,
        z = FZ0 + 4.18 + i * 2.3;
      S.box(0.82, 0.05, 1.5, x, 0.9, z, 0xe9e3d3).box(0.78, 0.03, 1.4, x, 0.34, z, LIGHT);
      [
        [-0.37, -0.7],
        [0.37, -0.7],
        [-0.37, 0.7],
        [0.37, 0.7],
      ].forEach((p) => S.box(0.05, 0.9, 0.05, x + p[0], 0.45, z + p[1], 0x8a929b));
      S.box(0.6, 0.18, 0.9, x, 0.445, z, 0xb98f5e)
        .box(0.4, 0.27, 0.32, x + 0.08, 1.06, z - 0.36, CART[i % 3])
        .box(0.41, 0.02, 0.06, x + 0.08, 1.2, z - 0.36, 0xd8c9a0)
        .box(0.3, 0.2, 0.26, x + 0.1, 1.025, z + 0.42, CART[(i + 1) % 3])
        .box(0.2, 0.12, 0.16, x - 0.22, 0.985, z + 0.05, 0x2c3038)
        .box(0.04, 0.42, 0.04, x - 0.33, 1.13, z - 0.02, STEEL)
        .box(0.04, 0.3, 0.44, x - 0.33, 1.42, z - 0.02, 0x16181c);
      E.box(0.012, 0.24, 0.38, x - 0.306, 1.42, z - 0.02, 0xbfe6ff);
      human(x + 0.76, z, -Math.PI / 2, i % 2 ? 0xe8c31e : 0xf07f1e, { reach: -1.05 });
      S.box(0.62, 0.5 + i * 0.12, 0.92, X0 + 1.05, 0.25 + i * 0.06, z, 0xb98f5e);
      sign('PK-0' + (i + 1), x - 0.2, 1.95, z, { scale: 0.55, size: 104 });
    });
    function cage(x, z, ry, n) {
      S.at(x, 0, z, ry).box(0.82, 0.05, 0.7, 0, 0.16, 0, 0x8a929b);
      [
        [-0.39, -0.33],
        [0.39, -0.33],
        [-0.39, 0.33],
        [0.39, 0.33],
      ].forEach((p) => {
        S.box(0.03, 1.55, 0.03, p[0], 0.93, p[1], 0xb9c0c8).cyl(0.05, 0.04, p[0] * 0.9, 0.05, p[1] * 0.9, 0x17191d, 0, Math.PI / 2);
      });
      [0.6, 1.05, 1.5, 1.7].forEach((y) => {
        S.box(0.8, 0.02, 0.02, 0, y, -0.33, 0xb9c0c8)
          .box(0.02, 0.02, 0.68, -0.39, y, 0, 0xb9c0c8)
          .box(0.02, 0.02, 0.68, 0.39, y, 0, 0xb9c0c8);
      });
      for (let k = 0; k < n; k++)
        S.box(
          0.28 + rnd() * 0.1,
          0.2 + rnd() * 0.12,
          0.26 + rnd() * 0.08,
          -0.2 + (k % 2) * 0.38,
          0.3 + Math.floor(k / 4) * 0.3,
          -0.16 + (Math.floor(k / 2) % 2) * 0.32,
          CART[Math.floor(rnd() * 3)],
        );
      S.reset();
    }
    cage(X0 + 3.2, FZ1 - 1.42, 0.1, 8);
    cage(X0 + 2.1, FZ1 + 0.28, -0.05, 6);
    cage(X0 + 3.4, FZ1 + 0.58, 1.5, 3);
    cage(X0 + 2.0, FZ1 + 2.98, 0, 0);
    pallet(S, X0 + 1.45, 0, FZ1 - 3.02, Math.PI / 2);
    pallet(S, X0 + 2.65, 0, FZ1 - 3.02, Math.PI / 2);
    pallet(S, X0 + 1.45, 0, FZ1 - 1.62, Math.PI / 2);
    pallet(S, X0 + 1.45, 0, FZ1 + 1.78, Math.PI / 2, true);
    human(X0 + 3.8, FZ1 - 0.42, -2.2, 0xe8c31e, { reach: -0.3 });

    // ===== 보관 랙 (고정 선반 + 로케이션마다 토트) =====
    rackTotes = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.6, 0.27, 0.4),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6 }),
      Math.max(1, storage.length * CAPV),
    );
    const zero = new THREE.Matrix4().makeScale(0, 0, 0),
      TCOL = [0x2e6db8, 0x2e6db8, 0x2e6db8, 0x8a96a3, 0x2e6db8, 0x3c7fcc];
    storage.forEach((l, li) => {
      const a = nodeBy[l.nodeId],
        ry = Math.abs(a.x - l.x) > Math.abs(a.z - l.y) ? 0 : Math.PI / 2,
        H = 1.34;
      S.at(l.x, 0, l.y, ry);
      [
        [-0.45, -0.5],
        [0.45, -0.5],
        [-0.45, 0.5],
        [0.45, 0.5],
      ].forEach((p) => S.box(0.05, H, 0.05, p[0], H / 2, p[1], 0x2c66c2));
      LV.forEach((y) => {
        S.box(0.05, 0.07, 1.0, -0.45, y, 0, 0xec7a1e)
          .box(0.05, 0.07, 1.0, 0.45, y, 0, 0xec7a1e)
          .box(0.86, 0.02, 0.96, 0, y + 0.045, 0, 0x3a404c);
      });
      S.reset();
      const slots = [];
      for (let k = 0; k < CAPV; k++) {
        const dz = k % 2 ? 0.235 : -0.235,
          m = new THREE.Matrix4().makeRotationY(ry);
        m.setPosition(l.x + Math.sin(ry) * dz, LV[Math.floor(k / 2)] + 0.19, l.y + Math.cos(ry) * dz);
        slots.push(m);
        rackTotes.setMatrixAt(li * CAPV + k, zero);
        rackTotes.setColorAt(li * CAPV + k, col.setHex(TCOL[(li * 7 + k * 3) % TCOL.length]));
      }
      rackSlot[l.code] = {
        base: li * CAPV,
        slots,
        cap: Math.min(CAPV, l.capacity || CAPV),
        nodeId: l.nodeId,
        x: l.x,
        z: l.y,
        box: new THREE.Box3(new THREE.Vector3(l.x - 0.5, 0, l.y - 0.5), new THREE.Vector3(l.x + 0.5, 1.36, l.y + 0.5)),
      };
      rackShown[l.code] = -1;
      rackGoal[l.code] = -1;
      rackNext[l.code] = 0;
    });
    rackTotes.castShadow = true;
    rackTotes.receiveShadow = true;
    rackTotes.frustumCulled = false;
    scene.add(rackTotes);
    // 랙에서 로봇으로 넘어가는 토트, 재고가 바뀐 로케이션을 잠깐 밝히는 표시
    const mvGeo = new THREE.BoxGeometry(0.6, 0.27, 0.4),
      mvMat = new THREE.MeshStandardMaterial({ color: L(0x2e6db8), roughness: 0.6 }),
      flGeo = new THREE.BoxGeometry(1.02, 1.42, 1.02);
    for (let i = 0; i < 8; i++) {
      const m = new THREE.Mesh(mvGeo, mvMat);
      m.castShadow = true;
      m.visible = false;
      scene.add(m);
      movers.push({ m, t: 1, from: new THREE.Vector3(), bot: null, ry: 0 });
    }
    for (let i = 0; i < 12; i++) {
      const m = new THREE.Mesh(
        flGeo,
        new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false, toneMapped: false }),
      );
      m.visible = false;
      scene.add(noAO(m));
      flashes.push({ m, t: 1 });
    }
    // 통로 끝 표지: 로케이션 코드의 {존}-{통로}
    const heads = {};
    storage.forEach((l) => {
      const k = l.code.split('-').slice(0, 2).join('-'),
        a = nodeBy[l.nodeId];
      if (!heads[k] || a.z > heads[k].z) heads[k] = { x: a.x, z: a.z };
    });
    Object.keys(heads).forEach((k) =>
      sign(k, heads[k].x, 1.72, heads[k].z + 0.62, { bg: '#1F4FA3', line: 'rgba(255,255,255,.5)', scale: 0.5, size: 110 }),
    );

    S.reset();
    E.reset();
    addMesh(S.build(), solidMat);
    addMesh(E.build(), glowMat, false, false);

    // ===== 로봇 부품 (로봇은 상태를 받을 때 만든다) =====
    const TB = Builder(); // 토트 로봇: 승강 마스트로 선반의 토트를 꺼내는 형태
    TB.geo(slabG(0.72, 0.86, 0.13, 0.11), 1, 1, 1, 0, 0.03, 0, 0x23272e)
      .geo(slabG(0.7, 0.84, 0.14, 0.12), 1, 1, 1, 0, 0.14, 0, 0xf26a1b)
      .geo(slabG(0.6, 0.74, 0.1, 0.025), 1, 1, 1, 0, 0.26, 0, 0x2b2f36)
      .box(0.58, 0.05, 0.03, 0, 0.075, 0.425, 0x111317)
      .box(0.58, 0.05, 0.03, 0, 0.075, -0.425, 0x111317)
      .cyl(0.095, 0.05, -0.345, 0.095, 0, 0x111317, 0, Math.PI / 2)
      .cyl(0.095, 0.05, 0.345, 0.095, 0, 0x111317, 0, Math.PI / 2)
      .box(0.06, 1.42, 0.07, -0.27, 0.99, -0.31, 0x3a3f47)
      .box(0.06, 1.42, 0.07, 0.27, 0.99, -0.31, 0x3a3f47)
      .box(0.6, 0.06, 0.07, 0, 1.7, -0.31, 0x3a3f47)
      .box(0.48, 0.04, 0.03, 0, 0.9, -0.31, 0x3a3f47)
      .cyl(0.035, 0.03, 0.22, 0.3, 0.3, 0xd2222d);
    const PB = Builder(); // 팔레트 로봇: 팔레트를 등에 싣는 저상형
    PB.geo(slabG(0.96, 1.22, 0.12, 0.13), 1, 1, 1, 0, 0.03, 0, 0x23272e)
      .geo(slabG(0.94, 1.2, 0.13, 0.1), 1, 1, 1, 0, 0.16, 0, 0x2e5fa8)
      .geo(slabG(0.86, 1.1, 0.08, 0.02), 1, 1, 1, 0, 0.26, 0, 0x2b2f36)
      .box(0.8, 0.05, 0.03, 0, 0.08, 0.605, 0x111317)
      .box(0.8, 0.05, 0.03, 0, 0.08, -0.605, 0x111317)
      .box(0.012, 0.04, 0.3, -0.472, 0.21, 0.4, YEL)
      .box(0.012, 0.04, 0.3, 0.472, 0.21, 0.4, YEL)
      .box(0.012, 0.04, 0.3, -0.472, 0.21, -0.4, YEL)
      .box(0.012, 0.04, 0.3, 0.472, 0.21, -0.4, YEL)
      .cyl(0.1, 0.05, -0.465, 0.1, 0, 0x111317, 0, Math.PI / 2)
      .cyl(0.1, 0.05, 0.465, 0.1, 0, 0x111317, 0, Math.PI / 2)
      .cyl(0.035, 0.03, 0.34, 0.29, -0.48, 0xd2222d);
    const TL = Builder();
    TL.box(0.4, 0.04, 0.02, 0, 0.215, 0.424, 0xffffff)
      .box(0.4, 0.04, 0.02, 0, 0.215, -0.424, 0xffffff)
      .box(0.02, 0.035, 0.18, -0.354, 0.125, 0.27, 0xffffff)
      .box(0.02, 0.035, 0.18, 0.354, 0.125, 0.27, 0xffffff);
    const PL = Builder();
    PL.box(0.5, 0.04, 0.02, 0, 0.215, 0.604, 0xffffff).box(0.5, 0.04, 0.02, 0, 0.215, -0.604, 0xffffff);
    const TR = Builder();
    TR.box(0.56, 0.035, 0.46, 0, 0, 0.06, 0x3a3f47)
      .box(0.03, 0.09, 0.46, -0.27, 0.04, 0.06, 0x8a929b)
      .box(0.03, 0.09, 0.46, 0.27, 0.04, 0.06, 0x8a929b)
      .box(0.5, 0.12, 0.05, 0, 0.02, -0.2, 0x3a3f47);
    const TT = Builder();
    TT.box(0.5, 0.25, 0.38, 0, 0.145, 0.06, 0x2e6db8).box(0.43, 0.03, 0.31, 0, 0.255, 0.06, 0xe4e1da);
    const PT = Builder();
    PT.box(1.1, 0.04, 0.95, 0, 0.41, 0, WOOD).box(1.1, 0.04, 0.95, 0, 0.3, 0, WOOD);
    [-0.45, 0, 0.45].forEach((d) => PT.box(0.12, 0.08, 0.95, d, 0.355, 0, 0x8a6b42));
    PT.box(1.02, 0.72, 0.88, 0, 0.79, 0, 0xc9a36b)
      .box(1.03, 0.012, 0.89, 0, 0.79, 0, 0xa88555)
      .box(0.012, 0.72, 0.89, 0, 0.79, 0, 0xa88555);
    const rg = (r) => {
      const g = new THREE.RingGeometry(r, r + 0.06, 40);
      g.rotateX(-Math.PI / 2);
      return g;
    };
    G = {
      TOTE: { body: TB.build(), led: TL.build(), load: TT.build(), halo: rg(0.5), tray: TR.build(), tag: 2.1 },
      PALLET: { body: PB.build(), led: PL.build(), load: PT.build(), halo: rg(0.7), tray: null, tag: 1.6 },
    };

    // ===== 관제 오버레이: 허가 구간(칸) · 예고 구간(띠) =====
    tiles = new THREE.InstancedMesh(
      flatG(0.9, 0.9),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.3, depthWrite: false, toneMapped: false }),
      nodeList.length,
    );
    tiles.frustumCulled = false;
    nodeList.forEach((n, i) => {
      tiles.setMatrixAt(i, zero);
      tiles.setColorAt(i, col.setHex(0xffffff));
    });
    scene.add(noAO(tiles));
    const fr = new THREE.RingGeometry(0.78, 0.86, 48);
    fr.rotateX(-Math.PI / 2);
    ring = new THREE.Mesh(fr, new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }));
    ring.position.y = 0.03;
    ring.visible = false;
    scene.add(noAO(ring));

    const sg = new THREE.BoxGeometry(1.06, 1.44, 1.06);
    selBox = new THREE.Mesh(sg, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.16, depthWrite: false }));
    selBox.add(new THREE.LineSegments(new THREE.EdgesGeometry(sg), new THREE.LineBasicMaterial({ color: 0xffffff })));
    selBox.visible = false;
    scene.add(noAO(selBox));
    corners.length = 0;
    [
      [X0, Z0, 3.5],
      [X1, Z0, 3.5],
      [X0, Z1, 3.5],
      [X1, Z1, 1.9],
      [X0, Z0, -0.6],
      [X1, Z0, -0.6],
      [X0, Z1, -0.6],
      [X1, Z1, -0.6],
    ].forEach((c) => corners.push(new THREE.Vector3(c[0], c[2], c[1])));
    tgt.copy(center);
    built = true;
  }

  const MAXS = 64;
  function bot(v) {
    let o = bots[v.serialNumber];
    if (o) return o;
    const type = v.loadUnitType === 'PALLET' ? 'PALLET' : 'TOTE',
      p = G[type],
      g = new THREE.Group();
    g.userData.id = v.serialNumber;
    const halo = new THREE.Mesh(
      p.halo,
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.85, depthWrite: false }),
    );
    halo.position.y = 0.022;
    g.add(noAO(halo));
    let led = null,
      ledMats = null,
      liftNode = null,
      liftBase = 0,
      load = null;
    if (models[type]) {
      // 외부 모델: 이름으로 상태등·승강부·화물을 찾는다
      const body = models[type].clone(true);
      g.add(body);
      const ln = body.getObjectByName('led');
      if (ln) {
        ledMats = [];
        ln.traverse((c) => {
          if (c.isMesh) {
            c.material = c.material.clone();
            ledMats.push(c.material);
          }
        });
      }
      liftNode = body.getObjectByName('lift') || null;
      liftBase = liftNode ? liftNode.position.y : 0;
      load = body.getObjectByName('load') || null;
      if (!load) {
        load = new THREE.Mesh(p.load, solidMat);
        load.castShadow = true;
        if (liftNode) liftNode.add(load);
        else {
          load.position.y = type === 'TOTE' ? 0.36 : 0;
          g.add(load);
        }
      }
    } else {
      const body = new THREE.Mesh(p.body, robotMat);
      body.castShadow = true;
      body.receiveShadow = true;
      g.add(body);
      led = new THREE.Mesh(p.led, new THREE.MeshBasicMaterial({ color: 0xffffff }));
      g.add(led);
      const lift = new THREE.Group();
      g.add(lift);
      if (p.tray) {
        const tray = new THREE.Mesh(p.tray, robotMat);
        tray.castShadow = true;
        lift.add(tray);
        lift.position.y = 0.36;
        liftNode = lift;
        liftBase = 0.36;
      }
      load = new THREE.Mesh(p.load, solidMat);
      load.castShadow = true;
      lift.add(load);
    }
    load.visible = false;
    const tag = sign(v.serialNumber.replace(/^\D+/, '') || v.serialNumber, 0, p.tag, 0, { onTop: true, scale: 0.62, parent: g });
    tag.visible = full;
    const rg = new THREE.BufferGeometry();
    rg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAXS * 12), 3));
    const idx = [];
    for (let i = 0; i < MAXS; i++) {
      const k = i * 4;
      idx.push(k, k + 1, k + 2, k + 2, k + 1, k + 3);
    }
    rg.setIndex(idx);
    rg.setDrawRange(0, 0);
    const ribbon = new THREE.Mesh(
      rg,
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.45,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      }),
    );
    ribbon.frustumCulled = false;
    scene.add(noAO(ribbon));
    scene.add(g);
    o = bots[v.serialNumber] = {
      g,
      tag,
      led,
      ledMats,
      halo,
      liftNode,
      liftBase,
      load,
      ribbon,
      type,
      rot: 0,
      init: false,
      liftY: 0.36,
      seen: 0,
      hold: 0,
    };
    return o;
  }

  // ----- 카메라 -----
  const SWAY = 0.1,
    PHI0 = 0.8,
    corners = [],
    v3 = new THREE.Vector3();
  let thetaBase = 0.2,
    phi = PHI0,
    radius = 60,
    swayT = 0,
    lastTouch = -1e9,
    flat = false;
  let zoom = 1,
    followId = null;
  const tgt = new THREE.Vector3(),
    ZMIN = 0.14; // zoom: 1 = 전체 보기, 작을수록 확대
  function place(theta, r, t) {
    const c = t || center;
    camera.position.set(c.x + r * Math.sin(phi) * Math.sin(theta), r * Math.cos(phi), c.z + r * Math.sin(phi) * Math.cos(theta));
    camera.lookAt(c);
    camera.updateMatrixWorld();
  }
  function bounds() {
    let x0 = 9,
      x1 = -9,
      y0 = 9,
      y1 = -9;
    corners.forEach((c) => {
      v3.copy(c).project(camera);
      x0 = Math.min(x0, v3.x);
      x1 = Math.max(x1, v3.x);
      y0 = Math.min(y0, v3.y);
      y1 = Math.max(y1, v3.y);
    });
    return { hw: (x1 - x0) / 2, hh: (y1 - y0) / 2, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  }
  function fit() {
    const w = root.clientWidth,
      h = root.clientHeight;
    if (!w || !h || !built) return;
    renderer.setPixelRatio(quality);
    renderer.setSize(w, h, false);
    if (composer) {
      composer.setPixelRatio(quality);
      composer.setSize(w, h);
    }
    camera.aspect = w / h;
    camera.clearViewOffset();
    camera.updateProjectionMatrix();
    const wide = full && w > 980,
      mx = wide ? 0.7 : full ? 0.86 : 0.985,
      my = full ? (flat ? 0.62 : 0.74) : 0.97,
      sw = flat ? 0 : SWAY;
    let best = 0;
    [thetaBase - sw, thetaBase, thetaBase + sw].forEach((th) => {
      let r = 60;
      for (let it = 0; it < 7; it++) {
        place(th, r);
        const b = bounds();
        r *= Math.max(b.hw / mx, b.hh / my);
      }
      best = Math.max(best, r);
    });
    radius = best;
    place(thetaBase, radius);
    const b = bounds();
    camera.setViewOffset(w, h, (b.cx * w) / 2 + (wide ? 140 : 0), (-b.cy * h) / 2 + (full ? (flat ? 52 : 4) : 0), w, h);
    camera.updateProjectionMatrix();
  }
  if (window.ResizeObserver) new ResizeObserver(fit).observe(root);
  else window.addEventListener('resize', fit);

  let down = null,
    focusId = null;
  const ray = new THREE.Raycaster(),
    ptr = new THREE.Vector2(),
    floor = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0),
    touches = new Map(),
    vA = new THREE.Vector3(),
    vB = new THREE.Vector3();
  const clampTgt = () => {
    tgt.x = Math.min(X1, Math.max(X0, tgt.x));
    tgt.z = Math.min(Z1, Math.max(Z0, tgt.z));
    tgt.y = 0;
  };
  function aim(e) {
    const b = canvas.getBoundingClientRect();
    ptr.set(((e.clientX - b.left) / b.width) * 2 - 1, (-(e.clientY - b.top) / b.height) * 2 + 1);
    ray.setFromCamera(ptr, camera);
  }
  function pickBot(e) {
    aim(e);
    const hit = ray
      .intersectObjects(
        Object.keys(bots).map((k) => bots[k].g),
        true,
      )
      .filter((h) => h.object.isMesh)[0];
    if (!hit) return null;
    let o = hit.object;
    while (o && o.userData.id === undefined) o = o.parent;
    return o ? o.userData.id : null;
  }
  function zoomTo(z, e) {
    const z0 = zoom;
    zoom = Math.min(1, Math.max(ZMIN, z));
    lastTouch = performance.now();
    if (zoom > 0.985) {
      zoom = 1;
      tgt.copy(center);
      followId = null;
      return;
    }
    if (zoom < z0 && e && !followId) {
      aim(e);
      if (ray.ray.intersectPlane(floor, vA)) tgt.lerp(vA, 1 - zoom / z0);
    } // 커서가 가리키는 바닥 쪽으로 확대
    else if (zoom > z0 && !followId) tgt.lerp(center, (zoom - z0) / (1 - z0 + 1e-6));
    clampTgt();
  }
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!built || (!full && !(e.ctrlKey || e.metaKey))) return; // 랜딩(장면만)에서는 Ctrl+휠일 때만: 페이지 스크롤을 가로채지 않는다
      e.preventDefault();
      zoomTo(zoom * Math.exp(e.deltaY * 0.0014), e);
    },
    { passive: false },
  );
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('dblclick', (e) => {
    if (!built) return;
    const id = pickBot(e);
    if (id) {
      setFocus(id);
      selectLoc(null);
      followId = id;
      if (zoom > 0.36) zoom = 0.3;
      hud(true);
    } else {
      zoom = 1;
      tgt.copy(center);
      followId = null;
    }
    lastTouch = performance.now();
  });
  canvas.addEventListener('pointerdown', (e) => {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    down = { x: e.clientX, y: e.clientY, moved: 0, rotate: zoom >= 1 || e.shiftKey || e.button === 2, pinch: 0 };
    canvas.classList.add('dragging');
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch (_) {}
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!down) return;
    if (touches.has(e.pointerId)) touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touches.size === 2) {
      const p = Array.from(touches.values()),
        d = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
      if (down.pinch) zoomTo((zoom * down.pinch) / d, { clientX: (p[0].x + p[1].x) / 2, clientY: (p[0].y + p[1].y) / 2 });
      down.pinch = d;
      down.moved = 99;
      return;
    }
    const dx = e.clientX - down.x,
      dy = e.clientY - down.y;
    down.x = e.clientX;
    down.y = e.clientY;
    down.moved += Math.abs(dx) + Math.abs(dy);
    lastTouch = performance.now();
    if (down.rotate) {
      if (!flat) {
        thetaBase = Math.min(0.85, Math.max(-0.25, thetaBase - dx * 0.004));
        phi = Math.min(1.12, Math.max(0.45, phi - dy * 0.004));
      }
    } else {
      // 확대 상태: 바닥을 잡고 끄는 것처럼 이동
      const k = (2 * radius * zoom * Math.tan((camera.fov * Math.PI) / 360)) / root.clientHeight;
      vA.setFromMatrixColumn(camera.matrixWorld, 0).setY(0).normalize();
      vB.set(-vA.z, 0, vA.x);
      tgt.addScaledVector(vA, -dx * k).addScaledVector(vB, (-dy * k) / Math.max(0.3, Math.cos(phi)));
      followId = null;
      clampTgt();
    }
  });
  function release(e) {
    touches.delete(e.pointerId);
    if (full && down && down.moved < 6 && e.type === 'pointerup') {
      const id = pickBot(e);
      if (id) {
        setFocus(id);
        selectLoc(null);
      } else {
        const c = pickRack(e);
        if (c) selectLoc(c);
      }
      hud(true);
    }
    if (!touches.size) {
      down = null;
      canvas.classList.remove('dragging');
    } else if (down) down.pinch = 0;
  }
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  function setFocus(id) {
    focusId = id;
  }
  function pickRack(e) {
    aim(e);
    let best = null,
      bd = Infinity;
    Object.keys(rackSlot).forEach((c) => {
      if (ray.ray.intersectBox(rackSlot[c].box, vA)) {
        const d = vA.distanceTo(ray.ray.origin);
        if (d < bd) {
          bd = d;
          best = c;
        }
      }
    });
    return best;
  }
  function selectLoc(code) {
    selLoc = code && rackSlot[code] ? code : null;
    if (selBox) {
      selBox.visible = full && !!selLoc;
      if (selLoc) selBox.position.set(rackSlot[selLoc].x, 0.72, rackSlot[selLoc].z);
    }
  }

  // ----- 서버 호출 -----
  function getJSON(url) {
    return fetch(url, { headers: { Accept: 'application/json' } }).then((r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }
  function post(url) {
    return fetch(url, { method: 'POST' }).catch(() => {});
  }
  const connEl = $('conn'),
    waitEl = $('wait');
  let rxGap = pollMs / 1000,
    lastRx = 0;
  function setConn(ok) {
    connEl.classList.toggle('off', !ok);
    connEl.textContent = ok
      ? '실시간 · ' + (wsUrl ? 'WebSocket 구독' : 'HTTP ' + pollMs / 1000 + '초 폴링')
      : '연결 끊김 · 다시 시도하는 중';
  }
  function receive(s) {
    const now = performance.now();
    if (lastRx) rxGap += (Math.min(3, (now - lastRx) / 1000) - rxGap) * 0.3;
    lastRx = now;
    world = s;
    setConn(true);
  }
  function poll() {
    getJSON(apiBase + EP.state)
      .then(receive)
      .catch(() => setConn(false))
      .then(() => setTimeout(poll, pollMs));
  }
  // Spring 의 STOMP 엔드포인트(SockJS 없이)를 구독하는 최소 클라이언트
  function stomp() {
    let buf = '';
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => ws.send('CONNECT\naccept-version:1.2,1.1\nhost:' + location.host + '\nheart-beat:0,0\n\n\0');
    ws.onmessage = (ev) => {
      buf += typeof ev.data === 'string' ? ev.data : '';
      for (let i = buf.indexOf('\0'); i >= 0; i = buf.indexOf('\0')) {
        const f = buf.slice(0, i).replace(/^[\r\n]+/, '');
        buf = buf.slice(i + 1);
        if (!f) continue;
        const sp = f.indexOf('\n\n'),
          cmd = f.slice(0, f.indexOf('\n') < 0 ? f.length : f.indexOf('\n')).trim();
        if (cmd === 'CONNECTED') ws.send('SUBSCRIBE\nid:fleet\ndestination:' + wsTopic + '\n\n\0');
        else if (cmd === 'MESSAGE' && sp >= 0) {
          try {
            receive(JSON.parse(f.slice(sp + 2)));
          } catch (e) {}
        }
      }
    };
    ws.onclose = () => {
      setConn(false);
      setTimeout(stomp, 3000);
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch (e) {}
    };
  }

  // ----- 조작 -----
  const bStop = $('b-stop'),
    bView = $('b-view');
  let pausedUi = false;
  bStop.addEventListener('click', () => {
    pausedUi = !pausedUi;
    if (eng) eng.setPaused(pausedUi);
    else post(apiBase + (pausedUi ? EP.pause : EP.resume));
    bStop.setAttribute('aria-pressed', String(pausedUi));
    bStop.textContent = pausedUi ? '운행 재개' : '전체 정지';
    hud(true);
  });
  $('b-fault').addEventListener('click', () => {
    if (eng) {
      const id = eng.fault(null);
      if (id) setFocus(id);
    } else if (focusId) post(simBase + EP.fault.replace('{id}', encodeURIComponent(focusId)));
    hud(true);
  });
  bView.addEventListener('click', () => {
    flat = !flat;
    bView.setAttribute('aria-pressed', String(flat));
    bView.textContent = flat ? '입체 보기' : '평면 보기';
    phi = flat ? 0.02 : PHI0;
    thetaBase = flat ? 0 : 0.2;
    fit();
  });
  $('b-cancel').addEventListener('click', () => {
    if (!cardOrder) return;
    if (eng) eng.cancel(cardOrder);
    else post(apiBase + EP.cancel.replace('{id}', encodeURIComponent(cardOrder)));
    hud(true);
  });
  $('alarms').addEventListener('click', (e) => {
    const id = e.target && e.target.dataset && e.target.dataset.ack;
    if (!id) return;
    if (eng) eng.ack(+id);
    else post(apiBase + EP.ack.replace('{id}', id));
    hud(true);
  });

  // 패널 켜기/끄기: 주소에 ?ui=full 을 붙이지 않아도 화면에서 바꿀 수 있다
  function setFull(v) {
    full = v;
    root.classList.toggle('full', v);
    root.classList.toggle('clean', !v);
    Object.keys(bots).forEach((k) => {
      bots[k].tag.visible = v;
    });
    if (selBox) selBox.visible = v && !!selLoc;
    fit();
    hud(true);
  }
  $('b-ui-on').addEventListener('click', () => setFull(true));
  $('b-ui-off').addEventListener('click', () => setFull(false));
  const tCo = $('t-co'),
    tInv = $('t-inv');
  function tab(co) {
    tCo.setAttribute('aria-selected', String(co));
    tInv.setAttribute('aria-selected', String(!co));
    $('cust').hidden = !co;
    $('inv').hidden = co;
    $('log-sub').textContent = co ? '행을 누르면 그 주문을 나르는 로봇을 봅니다' : '행을 누르면 그 로케이션을 봅니다';
  }
  tCo.addEventListener('click', () => tab(true));
  tInv.addEventListener('click', () => tab(false));
  $('cust').addEventListener('click', (e) => {
    // 주문 → 그 주문의 운반 오더를 수행 중인 로봇, 없으면 첫 라인의 로케이션
    const li = e.target.closest && e.target.closest('li');
    if (!li || !li.dataset.co || !world) return;
    const c = (world.customerOrders || []).find((c) => c.id === li.dataset.co);
    if (!c) return;
    const tos = (world.transportOrders || []).filter((o) => o.customerOrderId === c.id && o.vehicleId),
      ln = (c.lines || [])[0];
    if (tos.length) {
      setFocus(tos[0].vehicleId);
      selectLoc(null);
    } else if (ln && rackSlot[ln.locationCode]) selectLoc(ln.locationCode);
    hud(true);
  });
  $('b-restart').addEventListener('click', () => {
    if (eng) eng.restart();
    hud(true);
  });
  $('inv').addEventListener('click', (e) => {
    const li = e.target.closest && e.target.closest('li');
    if (li && li.dataset.loc && rackSlot[li.dataset.loc]) {
      selectLoc(li.dataset.loc);
      hud(true);
    }
  });

  // ----- HUD -----
  const el = {
    lph: $('k-lph'),
    util: $('k-util'),
    wait: $('k-wait'),
    dead: $('k-dead'),
    sub: $('k-sub'),
    cust: $('cust'),
    cancel: $('b-cancel'),
    id: $('r-id'),
    chip: $('r-chip'),
    state: $('r-state'),
    bar: $('r-bar'),
    batt: $('r-batt'),
    order: $('r-order'),
    load: $('r-load'),
    pRobot: $('p-robot'),
    pLoc: $('p-loc'),
    lCode: $('l-code'),
    lSku: $('l-sku'),
    lTotes: $('l-totes'),
    lOn: $('l-onhand'),
    lResv: $('l-resv'),
    lAlloc: $('l-alloc'),
    lAtp: $('l-atp'),
    lOrders: $('l-orders'),
    inv: $('inv'),
    node: $('r-node'),
    base: $('r-base'),
    horizon: $('r-horizon'),
    orders: $('orders'),
    oc: $('o-count'),
    alarms: $('alarms'),
    ac: $('a-count'),
  };
  let hudT = 0,
    invSeen = -1,
    custSeen = null,
    cardOrder = null;
  const CO = {
    CREATED: ['접수', '#9FB4CC'],
    ALLOCATED: ['할당', '#7FB0FF'],
    PICKING: ['피킹 중', '#6FD3C6'],
    PICKED: ['피킹 완료', '#5FDB8C'],
    PACKING: ['포장 중', '#FFCB66'],
    PACKED: ['포장 완료', '#FFCB66'],
    SHIPPED: ['출고', '#B8C0CA'],
    CANCELLED: ['취소', '#FF8C97'],
    BACKORDERED: ['재고 부족', '#FF8C97'],
  };
  const hms = (t) => {
    if (!t) return '';
    const d = new Date(t);
    if (isNaN(d)) return '';
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  };
  const EV = {
    RESERVED: ['예약', '#9FB4CC'],
    ALLOCATED: ['할당', '#7FB0FF'],
    TOTE_RETRIEVED: ['토트 반출', '#6FD3C6'],
    PICK_CONFIRMED: ['피킹 확정', '#5FDB8C'],
    RECEIVED: ['입고', '#C3AEFF'],
    REPLENISHED: ['보충 입고', '#FFCB66'],
    ALLOCATION_RELEASED: ['할당 해제', '#B8C0CA'],
  };
  const hex = (n) => '#' + ('000000' + n.toString(16)).slice(-6);
  function row(cells, cls) {
    const li = document.createElement('li');
    if (cls) li.className = cls;
    cells.forEach((c) => {
      const s = document.createElement('span');
      s.className = c[0];
      s.textContent = c[1];
      li.appendChild(s);
    });
    return li;
  }
  function hud(force) {
    if (!full || !world) return;
    const m = world.metrics || {};
    el.lph.textContent = Math.round(m.lph || 0).toLocaleString('ko-KR');
    el.util.textContent = Math.round((m.utilization || 0) * 100);
    el.wait.textContent = (m.avgWaitSec || 0).toFixed(1);
    el.dead.textContent = m.deadlocks || 0;
    const sub = [];
    if (m.completionRate != null) sub.push(['완료율', (m.completionRate * 100).toFixed(m.completionRate < 0.995 ? 1 : 0) + '%']);
    if (m.avgCycleTimeSec != null) sub.push(['사이클 타임', Math.round(m.avgCycleTimeSec) + '초']);
    sub.push(['복구 시간', m.recovering ? '복구 중' : m.recoveryTimeSec != null ? m.recoveryTimeSec.toFixed(1) + '초' : '-']);
    if (m.reassignments != null) sub.push(['재배정', m.reassignments + '회']);
    el.sub.textContent = '';
    sub.forEach((p, i) => {
      if (i) el.sub.appendChild(document.createTextNode(' · '));
      el.sub.appendChild(document.createTextNode(p[0] + ' '));
      const b = document.createElement('b');
      b.textContent = p[1];
      el.sub.appendChild(b);
    });
    const vs = world.vehicles || [],
      os = world.transportOrders || [],
      as = world.alarms || [];
    const v = vs.find((v) => v.serialNumber === focusId) || vs[0];
    if (v) {
      const k = keyOf(v),
        ns = v.nodeStates || [],
        rel = ns.filter((n) => n.released),
        o = os.find((o) => o.id === v.transportOrderId);
      el.id.textContent = v.serialNumber;
      el.chip.textContent = STATE_KO[rawState(v)] || rawState(v) || '알 수 없음';
      el.chip.style.setProperty('--c', hex(STATE[k]));
      el.state.textContent = (v.state || '받은 값 없음') + (v.subState ? ' / ' + v.subState : '');
      const hasB = v.batteryCharge != null,
        b = Math.round(v.batteryCharge || 0);
      el.batt.textContent = hasB ? b + '%' : '-';
      el.bar.firstChild.style.width = (hasB ? b : 0) + '%';
      el.bar.className = 'bar' + (hasB && b < 20 ? ' low' : '');
      el.order.textContent = o
        ? o.id +
          ' ' +
          o.type +
          ' (' +
          o.from +
          ' → ' +
          o.to +
          ') · ' +
          (ORDER_KO[o.status] || o.status) +
          (o.customerOrderId ? ' · ' + o.customerOrderId : '')
        : v.transportOrderId || '없음';
      el.order.className = o ? 'st-' + o.status : '';
      cardOrder = o && o.type !== 'CHARGE' && ['RELEASED', 'ASSIGNED', 'IN_PROGRESS', 'UNKNOWN'].indexOf(o.status) >= 0 ? o.id : null;
      el.cancel.disabled = !cardOrder;
      const lu = v.loadUnitId && (world.loadUnits || []).find((u) => u.id === v.loadUnitId);
      el.load.textContent =
        lu && lu.skuName
          ? lu.id + ' · ' + lu.skuName + ' × ' + lu.qty
          : v.loadUnitId || '없음 · ' + (v.loadUnitType === 'PALLET' ? '팔레트' : '토트') + ' 로봇';
      el.node.textContent = v.lastNodeId || '-';
      el.base.textContent = rel.length
        ? rel.length > 2
          ? rel[0].nodeId + ' ~ ' + rel[rel.length - 1].nodeId
          : rel.map((n) => n.nodeId).join(', ')
        : '없음';
      el.horizon.textContent = ns.length - rel.length ? ns.length - rel.length + '칸 남음' : '없음';
    }
    el.pRobot.hidden = !!selLoc;
    el.pLoc.hidden = !selLoc;
    if (selLoc) {
      const l = locBy[selLoc] || {},
        rk = rackSlot[selLoc],
        num = (x) => (x == null ? '-' : Number(x).toLocaleString('ko-KR') + '개'),
        rel = os.filter((o) => (o.from === selLoc || o.to === selLoc) && o.status !== 'COMPLETED' && o.status !== 'CANCELLED');
      el.lCode.textContent = selLoc;
      el.lSku.textContent = l.skuName ? l.skuName + ' (' + l.sku + ')' : l.sku || '-';
      el.lTotes.textContent = (l.loadUnits == null ? '-' : l.loadUnits) + ' / ' + rk.cap;
      el.lOn.textContent = num(l.onHand);
      el.lResv.textContent = num(l.reserved);
      el.lAlloc.textContent = num(l.allocated);
      el.lAtp.textContent = l.onHand == null ? '-' : num(l.onHand - (l.reserved || 0) - (l.allocated || 0));
      el.lOrders.textContent = rel.length
        ? rel
            .slice(0, 3)
            .map((o) => o.id + ' ' + o.type + (o.vehicleId ? ' · ' + o.vehicleId : ''))
            .join(', ') + (rel.length > 3 ? ' 외 ' + (rel.length - 3) + '건' : '')
        : '없음';
    }
    const cos = world.customerOrders || [],
      coKey = cos.map((c) => c.id + c.status).join('|');
    if (force || coKey !== custSeen) {
      custSeen = coKey;
      el.cust.textContent = '';
      cos.slice(-6).forEach((c) => {
        const ln = (c.lines || [])[0] || {},
          t = CO[c.status] || [c.status, '#DCE2E9'],
          li = row([
            ['i', c.id],
            [
              'tx',
              (ln.skuName || ln.sku || '') +
                (ln.qty != null ? ' × ' + ln.qty : '') +
                ((c.lines || []).length > 1 ? ' 외 ' + (c.lines.length - 1) + '건' : ''),
            ],
            ['s', t[0]],
          ]);
        li.style.setProperty('--c', t[1]);
        li.dataset.co = c.id;
        el.cust.appendChild(li);
      });
      if (!cos.length)
        el.cust.appendChild(row([['empty', live ? '서버가 customerOrders 를 보내면 여기에 나옵니다.' : '고객 주문이 없습니다.']], 'empty'));
    }
    const evs = world.inventoryEvents || [],
      lastEv = evs.length ? evs[evs.length - 1].seq || evs.length : 0;
    if (force || lastEv !== invSeen) {
      invSeen = lastEv;
      el.inv.textContent = '';
      evs.slice(-6).forEach((v) => {
        const t = EV[v.type] || [v.type, '#DCE2E9'],
          li = row([
            ['tm', hms(v.time)],
            ['ty', t[0]],
            ['lc', v.locationCode || ''],
            ['tx', (v.skuName || v.sku || '') + (v.qty != null ? ' × ' + v.qty : '')],
            ['rf', v.loadUnitId || v.transportOrderId || v.orderId || ''],
          ]);
        li.style.setProperty('--c', t[1]);
        if (v.locationCode) li.dataset.loc = v.locationCode;
        el.inv.appendChild(li);
      });
      if (!evs.length)
        el.inv.appendChild(row([['empty', live ? '서버가 inventoryEvents 를 보내면 여기에 나옵니다.' : '재고 변동이 없습니다.']], 'empty'));
    }
    const rank = { UNKNOWN: 0, CANCELLING: 1, IN_PROGRESS: 2, ASSIGNED: 3, RELEASED: 4, CREATED: 5, FAILED: 6, COMPLETED: 7, CANCELLED: 8 };
    const list = os
      .slice()
      .sort((a, b) => (rank[a.status] || 0) - (rank[b.status] || 0))
      .slice(0, 7);
    el.orders.textContent = '';
    const nUnk = os.filter((o) => o.status === 'UNKNOWN').length;
    el.oc.textContent =
      os.filter((o) => o.status === 'IN_PROGRESS').length +
      '건 수행 중 · ' +
      os.filter((o) => o.status === 'RELEASED').length +
      '건 대기' +
      (nUnk ? ' · 미확정 ' + nUnk + '건' : '');
    list.forEach((o) =>
      el.orders.appendChild(
        row(
          [
            ['i', o.id],
            ['t', o.type],
            ['r', o.from + ' → ' + o.to],
            ['v', o.vehicleId || '-'],
            ['s st-' + o.status, ORDER_KO[o.status] || o.status],
          ],
          o.status === 'COMPLETED' || o.status === 'CANCELLED' ? 'done' : '',
        ),
      ),
    );
    if (!list.length) el.orders.appendChild(row([['empty', '운반 오더가 없습니다.']]));
    el.alarms.textContent = '';
    el.ac.textContent = as.length ? as.length + '건' : '';
    as.slice(0, 4).forEach((a) => {
      const li = row([
        [a.priority, a.priority],
        ['r', (a.vehicleId ? a.vehicleId + ' ' : '') + a.message],
      ]);
      if (a.status === 'UNACKNOWLEDGED') {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = '확인';
        b.dataset.ack = a.id;
        li.appendChild(b);
      } else {
        const s = document.createElement('span');
        s.className = 'ok';
        s.textContent = a.status === 'CLEARED' ? '해소됨' : '확인함';
        li.appendChild(s);
      }
      el.alarms.appendChild(li);
    });
    if (!as.length) el.alarms.appendChild(row([['empty', '활성 알람이 없습니다.']]));
  }

  // 랙의 토트 하나가 그 앞에 선 로봇의 받침으로 넘어가는 움직임
  function slideOut(r, slot, now) {
    const v = ((world && world.vehicles) || []).find((v) => v.lastNodeId === r.nodeId && v.loadUnitId && v.loadUnitType !== 'PALLET'),
      b = v && bots[v.serialNumber],
      mv = movers.find((m) => m.t >= 1);
    if (!b || !mv) return;
    mv.from.setFromMatrixPosition(r.slots[slot]);
    mv.ry = Math.abs(nodeBy[r.nodeId].x - r.x) > 0.5 ? 0 : Math.PI / 2;
    mv.bot = b;
    mv.t = 0;
    mv.m.position.copy(mv.from);
    mv.m.rotation.y = mv.ry;
    mv.m.visible = true;
    b.hold = now + 500;
  }
  function flash(r, color) {
    const f = flashes.find((f) => f.t >= 1);
    if (!f) return;
    f.t = 0;
    f.m.position.set(r.x, 0.71, r.z);
    f.m.material.color.copy(L(color));
    f.m.material.opacity = 0.34;
    f.m.visible = true;
  }

  // 화면에 보이지 않는 동안에는 계산도 그리기도 쉰다 (페이지 아래쪽에 넣은 경우)
  let onScreen = true;
  if ('IntersectionObserver' in window)
    new IntersectionObserver(
      (es) => {
        onScreen = es[es.length - 1].isIntersecting;
      },
      { threshold: 0.01 },
    ).observe(root);
  // 랜딩에 iframe 으로 넣었을 때: 로봇이 오더를 받고, 싣고, 내려놓는 순간을 한 줄씩 바깥 페이지에 알린다
  const tickerOn = Q.get('bg') === 'none' && !lite && window.parent && window.parent !== window,
    tkPrev = {},
    tkQ = [];
  let tkLast = 0,
    tkHello = false;
  function tickerScan(vs, ordBy) {
    if (!tkHello && vs.length) {
      tkHello = true;
      tkQ.push({ dir: 'up', who: '창고 → 관제', text: '로봇 ' + vs.length + '대 연결됨 · 운영 중' });
    }
    vs.forEach((v) => {
      const p = tkPrev[v.serialNumber],
        o = ordBy[v.transportOrderId];
      if (p) {
        if (o && v.transportOrderId !== p.o) {
          const nm = (locBy[o.type === 'REPLEN' ? o.to : o.from] || {}).skuName || '';
          tkQ.push({
            dir: 'down',
            who: '관제 → ' + v.serialNumber,
            text:
              'order ' +
              o.id +
              ' · ' +
              (o.type === 'PICK'
                ? o.from + '에서 ' + (nm ? nm + ' ' : '') + '토트 집어 ' + o.to + '로'
                : o.type === 'REPLEN'
                  ? o.from + '의 ' + (nm ? nm + ' ' : '') + '팔레트를 ' + o.to + '에 보충'
                  : o.to + '에서 충전'),
          });
        }
        if (v.loadUnitId && !p.l && o)
          tkQ.push({ dir: 'up', who: v.serialNumber + ' → 관제', text: 'state pick FINISHED · ' + o.from + ' · ' + o.to + '로 이동' });
        if (!v.loadUnitId && p.l)
          tkQ.push({ dir: 'up', who: v.serialNumber + ' → 관제', text: 'state 도착 ' + (p.to || '') + ' · drop FINISHED' });
      }
      tkPrev[v.serialNumber] = { o: v.transportOrderId, l: v.loadUnitId, to: o ? o.to : p ? p.to : null };
    });
    if (tkQ.length > 5) tkQ.splice(0, tkQ.length - 5);
  }

  // ----- 프레임 -----
  let last = performance.now(),
    frames = 0,
    stamp = 0,
    shown = false;
  const ft = [];
  let stillN = 0,
    ftSum = 0;
  const cp = { x: 0, z: 0, r: 0 },
    zeroM = new THREE.Matrix4().makeScale(0, 0, 0);
  function frame(now) {
    if (!onScreen) {
      last = now;
      requestAnimationFrame(frame);
      return;
    }
    const dt = Math.min(0.25, (now - last) / 1000);
    last = now;
    if (eng) {
      if (!still) for (let rem = dt; rem > 1e-4; rem -= 0.05) eng.step(Math.min(0.05, rem));
      world = eng.snapshot();
    }
    // 화질 등급 맞추기: 처음 4프레임(준비 시간)은 버리고, 1초 또는 30프레임이 모이면 중간값으로 판단한다
    if (!tierFixed && !still && tier !== 'low' && ++frames > 4) {
      ft.push(dt);
      ftSum += dt;
      if ((ftSum >= 1 && ft.length >= 4) || ft.length >= 30) {
        const med = ft.sort((a, b) => a - b)[ft.length >> 1];
        ft.length = 0;
        ftSum = 0;
        if (med > 0.038) setTier('low');
        else if (med > 0.024) setTier(tier === 'high' ? 'mid' : 'low');
      }
    }

    if (world) {
      stamp++;
      const ordBy = {};
      (world.transportOrders || []).forEach((o) => {
        ordBy[o.id] = o;
      });
      const vs = world.vehicles || [],
        blink = Math.sin(now * 0.012) > 0,
        e = 1 - Math.exp(-dt * (live ? Math.min(16, 3.2 / Math.max(0.05, rxGap)) : 16));
      if (!focusId && vs.length) setFocus(vs[0].serialNumber);
      if (tickerOn) {
        tickerScan(vs, ordBy);
        if (tkQ.length && now - tkLast > 900) {
          tkLast = now;
          try {
            window.parent.postMessage({ rcsTicker: tkQ.shift() }, '*');
          } catch (e) {}
        }
      }
      nodeList.forEach((n, i) => tiles.setMatrixAt(i, zeroM));
      let anyPaused = false;
      vs.forEach((v) => {
        const o = bot(v),
          k = keyOf(v),
          n0 = nodeBy[v.lastNodeId],
          tx = v.x != null ? v.x : n0 ? n0.x : o.g.position.x,
          tz = v.y != null ? v.y : n0 ? n0.z : o.g.position.z;
        if (v.x == null && !n0 && !o.init) return; // 좌표도 없고 아는 노드도 아니면 위치를 알 때까지 그리지 않는다
        o.seen = stamp;
        o.g.visible = true;
        o.ribbon.visible = true;
        if (v.paused) anyPaused = true;
        const px = o.g.position.x,
          pz = o.g.position.z;
        if (!o.init) {
          o.g.position.set(tx, 0, tz);
          o.init = true;
        } else {
          o.g.position.x += (tx - px) * e;
          o.g.position.z += (tz - pz) * e;
        }
        let target = o.rot;
        if (v.theta != null) target = Math.PI / 2 - v.theta;
        else if (Math.hypot(tx - px, tz - pz) > 0.02) target = Math.atan2(tx - px, tz - pz);
        let d = target - o.rot;
        d = Math.atan2(Math.sin(d), Math.cos(d));
        o.rot += d * Math.min(1, dt * 9);
        o.g.rotation.y = o.rot;
        col.setHex(k === 'ERROR' && !blink ? 0x3a0a10 : STATE[k]);
        if (o.led) o.led.material.color.copy(col).multiplyScalar(GLOW);
        if (o.ledMats)
          o.ledMats.forEach((m) => {
            m.color.copy(col);
            if (m.emissive) {
              m.emissive.copy(col);
              m.emissiveIntensity = GLOW;
            }
          });
        o.halo.material.color.copy(col);
        o.halo.material.opacity = k === 'IDLE' ? 0.35 : 0.85;
        const os = (ordBy[v.transportOrderId] || {}).status,
          odd = os === 'UNKNOWN' || os === 'CANCELLING';
        if (odd) {
          o.halo.material.color.setHex(os === 'UNKNOWN' ? UNK : 0xffffff);
          o.halo.material.opacity = 1;
        }
        o.halo.scale.setScalar(odd ? 1.25 + 0.2 * Math.sin(now * 0.009) : 1);
        if (o.type === 'TOTE') {
          let ty = 0.36;
          if (k === 'LOADING') {
            const od = ordBy[v.transportOrderId],
              rk = od && rackSlot[od.from],
              n = rk ? rackShown[od.from] : 0;
            ty = rk && n > 0 ? LV[Math.floor((n - 1) / 2)] + 0.05 : v.loadUnitId ? o.liftY : 0.98;
          } else if (k === 'UNLOADING') ty = 0.74;
          o.liftY += (ty - o.liftY) * Math.min(1, dt * 4.5);
          if (o.liftNode) o.liftNode.position.y = o.liftBase + o.liftY - 0.36;
        }
        o.load.visible = !!v.loadUnitId && now > o.hold;
        // 허가 구간(칸)과 예고 구간(띠)
        const ns = v.nodeStates || [],
          P = o.ribbon.geometry.attributes.position.array;
        let prev = n0,
          cnt = 0;
        if (n0) {
          M.makeTranslation(n0.x, 0.014, n0.z);
          tiles.setMatrixAt(n0.i, M);
          tiles.setColorAt(n0.i, col);
        }
        for (let j = 0; j < ns.length; j++) {
          const B = nodeBy[ns[j].nodeId];
          if (!B) continue;
          if (ns[j].released) {
            M.makeTranslation(B.x, 0.014, B.z);
            tiles.setMatrixAt(B.i, M);
            tiles.setColorAt(B.i, col);
          } else if (prev && cnt < MAXS) {
            const dx = B.x - prev.x,
              dz = B.z - prev.z,
              w = 0.035,
              x0 = prev.x - dx * w,
              z0 = prev.z - dz * w,
              x1 = B.x + dx * w,
              z1 = B.z + dz * w,
              qx = -dz * w,
              qz = dx * w,
              b = cnt * 12;
            P[b] = x0 + qx;
            P[b + 1] = 0.016;
            P[b + 2] = z0 + qz;
            P[b + 3] = x0 - qx;
            P[b + 4] = 0.016;
            P[b + 5] = z0 - qz;
            P[b + 6] = x1 + qx;
            P[b + 7] = 0.016;
            P[b + 8] = z1 + qz;
            P[b + 9] = x1 - qx;
            P[b + 10] = 0.016;
            P[b + 11] = z1 - qz;
            cnt++;
          }
          prev = B;
        }
        o.ribbon.geometry.setDrawRange(0, cnt * 6);
        o.ribbon.geometry.attributes.position.needsUpdate = true;
        o.ribbon.material.color.copy(col);
        o.ribbon.material.opacity = full && v.serialNumber === focusId ? 0.9 : 0.42;
      });
      Object.keys(bots).forEach((id) => {
        const o = bots[id];
        if (o.seen !== stamp) {
          o.g.visible = false;
          o.ribbon.visible = false;
        }
      });
      tiles.instanceMatrix.needsUpdate = true;
      tiles.instanceColor.needsUpdate = true;
      const f = bots[focusId];
      ring.visible = full && !!f && f.g.visible;
      if (ring.visible) {
        ring.position.x = f.g.position.x;
        ring.position.z = f.g.position.z;
      }
      if (live && anyPaused !== pausedUi) {
        pausedUi = anyPaused;
        bStop.setAttribute('aria-pressed', String(pausedUi));
        bStop.textContent = pausedUi ? '운행 재개' : '전체 정지';
      }

      // 로케이션별 적재 단위 수 → 랙의 토트, 스테이션 받침의 토트
      let dirty = false;
      (world.locations || []).forEach((l) => {
        locBy[l.code] = Object.assign(locBy[l.code] || {}, l);
        const r = rackSlot[l.code];
        if (!r) {
          if (deskTote[l.code]) deskTote[l.code].visible = l.loadUnits > 0;
          return;
        }
        const n = Math.max(0, Math.min(r.cap, l.loadUnits | 0)),
          cur = rackShown[l.code];
        if (cur < 0) {
          for (let k = 0; k < r.cap; k++) rackTotes.setMatrixAt(r.base + k, k < n ? r.slots[k] : zeroM);
          rackShown[l.code] = rackGoal[l.code] = n;
          dirty = true;
          return;
        }
        if (n < cur) {
          // 집어 감: 맨 위 토트부터 빠진다
          for (let k = n; k < cur; k++) rackTotes.setMatrixAt(r.base + k, zeroM);
          if (cur - n === 1) slideOut(r, cur - 1, now);
          rackShown[l.code] = rackGoal[l.code] = n;
          dirty = true;
          flash(r, STATE.LOADING);
        } else if (n > rackGoal[l.code]) {
          rackGoal[l.code] = n;
          rackNext[l.code] = now;
          flash(r, 0xbfe0ff);
        } // 보충: 아래 단부터 하나씩
        else if (n < rackGoal[l.code]) rackGoal[l.code] = n;
        if (rackShown[l.code] < rackGoal[l.code] && now >= rackNext[l.code]) {
          const k = rackShown[l.code];
          rackTotes.setMatrixAt(r.base + k, r.slots[k]);
          rackShown[l.code] = k + 1;
          rackNext[l.code] = now + 130;
          dirty = true;
        }
      });
      if (dirty) rackTotes.instanceMatrix.needsUpdate = true;
      movers.forEach((mv) => {
        if (mv.t >= 1) return;
        mv.t = Math.min(1, mv.t + dt / 0.5);
        const u = mv.t * mv.t * (3 - 2 * mv.t),
          b = mv.bot;
        if (b) {
          const c = Math.cos(b.rot),
            sn = Math.sin(b.rot);
          v3.set(b.g.position.x + sn * 0.06, b.liftY + 0.145, b.g.position.z + c * 0.06);
          mv.m.position.lerpVectors(mv.from, v3, u);
          mv.m.rotation.y = mv.ry + (b.rot - mv.ry) * u;
        }
        if (mv.t >= 1) mv.m.visible = false;
      });
      flashes.forEach((f) => {
        if (f.t >= 1) return;
        f.t = Math.min(1, f.t + dt / 1.3);
        f.m.material.opacity = 0.34 * (1 - f.t);
        if (f.t >= 1) f.m.visible = false;
      });
      // 컨베이어: 피킹 확정(PICK_CONFIRMED)이 온 스테이션에서 토트가 실려 포장 구역까지 흘러간다
      const evs = world.inventoryEvents || [],
        evKey = (v) => (v.seq != null ? v.seq : Date.parse(v.time) || 0);
      if (cvSeen === null) cvSeen = evs.length ? evKey(evs[evs.length - 1]) : 0;
      else
        evs.forEach((v) => {
          const k = evKey(v);
          if (k > cvSeen) {
            cvSeen = k;
            if (v.type === 'PICK_CONFIRMED' && cvFrom[v.locationCode] != null)
              cvWait.push({ at: now + 2800, u: cvFrom[v.locationCode], c: FILL[Math.abs(hash(v.sku || '')) % FILL.length] });
          }
        });
      for (let i = cvWait.length - 1; i >= 0; i--) {
        const w = cvWait[i];
        if (now < w.at) continue;
        if (cvItems.length >= CVN || cvItems.some((t) => Math.abs(t.u - w.u) < 0.62)) {
          w.at = now + 350;
          continue;
        }
        cvItems.push({ u: w.u, c: w.c });
        cvWait.splice(i, 1);
      }
      if (!pausedUi)
        cvItems.forEach((t) => {
          t.u += dt * 0.6;
        });
      for (let i = cvItems.length - 1; i >= 0; i--) if (cvItems[i].u > cvLen) cvItems.splice(i, 1);
    }
    for (let i = 0; i < CVN; i++) {
      const t = cvItems[i];
      if (!t) {
        cvTotes.setMatrixAt(i, zeroM);
        cvFill.setMatrixAt(i, zeroM);
        continue;
      }
      if (t.u < cvA) {
        cp.x = FX1 - 0.35 - t.u;
        cp.z = CVZ;
        cp.r = 0;
      } else {
        cp.x = CVX;
        cp.z = CVZ - (t.u - cvA);
        cp.r = Math.PI / 2;
      }
      M.makeRotationY(cp.r);
      M.setPosition(cp.x, 0.88, cp.z);
      cvTotes.setMatrixAt(i, M);
      M.setPosition(cp.x, 0.99, cp.z);
      cvFill.setMatrixAt(i, M);
      cvFill.setColorAt(i, col.setHex(t.c));
    }
    cvTotes.instanceMatrix.needsUpdate = true;
    cvFill.instanceMatrix.needsUpdate = true;
    if (cvFill.instanceColor) cvFill.instanceColor.needsUpdate = true;

    if (!reduced && !flat && !down && !still && now - lastTouch > 4000) swayT += dt;
    if (followId && bots[followId]) {
      const p = bots[followId].g.position;
      tgt.x += (p.x - tgt.x) * Math.min(1, dt * 4);
      tgt.z += (p.z - tgt.z) * Math.min(1, dt * 4);
    }
    place(thetaBase + (flat ? 0 : SWAY * zoom * Math.sin(swayT * 0.1)), radius * zoom, tgt);
    if (composer && fxOn) composer.render(dt);
    else renderer.render(scene, camera);
    if (!shown) {
      shown = true;
      root.classList.add('ready'); // 첫 화면이 그려졌다: 대기 이미지를 걷는다
    }
    hudT += dt;
    if (hudT > 0.2) {
      hudT = 0;
      hud(false);
    }
    if (still && ++stillN > 3) return; // 정지 화면: 몇 장만 그리고 멈춘다
    requestAnimationFrame(frame);
  }

  // 화질 등급 바꾸기 (낮추는 방향으로만 쓴다)
  function setTier(t) {
    tier = t;
    const T = TIERS[t];
    if (!Q.get('q')) quality = T.q;
    fxOn = fxOn && T.fx;
    if (aoPass) aoPass.enabled = T.ao;
    if (sun.shadow.mapSize.x !== T.shadow) {
      sun.shadow.mapSize.set(T.shadow, T.shadow);
      if (sun.shadow.map) {
        sun.shadow.map.dispose();
        sun.shadow.map = null;
      }
    }
    fit();
  }

  function boot(mp) {
    loadModels().then(() => {
      build(mp);
      fit();
      requestAnimationFrame(frame);
    });
  }
  function startLive() {
    waitEl.hidden = false;
    waitEl.textContent = '서버에서 창고 지도를 받는 중입니다. ' + apiBase + EP.map;
    connEl.classList.add('off');
    connEl.textContent = '서버 연결 중';
    getJSON(apiBase + EP.map)
      .then((mp) => {
        waitEl.hidden = true;
        boot(mp);
        getJSON(apiBase + EP.state)
          .then(receive)
          .catch(() => {});
        if (wsUrl) stomp();
        else poll();
      })
      .catch((err) => {
        waitEl.textContent = '서버에 연결하지 못했습니다(' + err.message + '). 3초 뒤 다시 시도합니다. ' + apiBase + EP.map;
        setTimeout(startLive, 3000);
      });
  }
  // 시뮬레이터 안에서: 바깥 창이 { type: 'map' } 과 { type: 'world' } 를 보낸다. 조작은 바깥 화면이 맡는다.
  function startEmbedded() {
    let booted = false;
    window.addEventListener('message', (ev) => {
      const m = ev.data || {};
      if (m.type === 'map' && !booted) {
        booted = true;
        boot(m.map);
      } else if (m.type === 'world') receive(m.world);
    });
    window.parent.postMessage({ type: 'view3d-ready' }, '*');
  }
  if (eng) window.RCS = { map: () => eng.map(), snapshot: () => eng.snapshot() }; // 콘솔에서 JSON.stringify(RCS.snapshot()) 로 명세 예시를 뽑을 수 있다
  let started = false;
  const go = () => {
    if (started) return;
    started = true;
    if (embed) startEmbedded();
    else if (live) startLive();
    else if (eng) {
      world = eng.snapshot();
      boot(eng.map());
      hud(true);
    }
  };
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(go);
    setTimeout(go, 1200);
  } else go();
})();
