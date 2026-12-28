# fleet-simulator

브라우저에서 도는 가상 로봇과 관제 화면입니다. 파일 하나(`simulator.html`)를 열면 됩니다.

- **로봇** : 가상 로봇 여러 대가 브로커에 붙어 VDA 5050 `state`를 보내고 `order`를 받습니다. 서버에서는 진짜 로봇과 똑같이 보입니다.
- **관제 화면** : 서버가 보내는 `FleetState`를 지도 위에 그립니다. 정지·재개, 알람 확인, 오더 취소를 보냅니다.
- **작업자 패널** : 스테이션에 도착한 상자를 보여 주고 피킹 확정을 보냅니다.

지도는 [warehouse-map](https://github.com/intralogistics-lab/warehouse-map)의 `sparta-fc-v1`이 파일 안에 들어 있습니다.

## 열기

1. `simulator.html`을 내려받아 크롬이나 엣지에서 엽니다.
2. 연결 설정을 채우고 **로봇 시작**을 누릅니다.

먼저 준비할 것:

- 브로커가 WebSocket 포트(9001)를 열고 있어야 합니다.
- 서버에 로봇이 **같은 ID로 먼저 등록**돼 있어야 합니다. 로봇 ID는 `AMR-01`부터 차례로 붙습니다.
- 서버가 CORS를 허용해야 합니다. 화면이 다른 출처에서 서버를 부릅니다.

서버 없이 화면만 보고 싶으면 **서버 없이 데모 보기**를 누릅니다. 브로커와 서버 없이 페이지 안에서만 돕니다.

## 연결 설정

| 항목 | 기본값 | 설명 |
| --- | --- | --- |
| 브로커 WebSocket 주소 | `ws://localhost:9001` | 로봇이 붙는 주소 |
| 팀 계정 · 비밀번호 | `t01` | 브로커 계정. 토픽의 팀 자리(`uagv/v3/{team}/…`)에도 이 이름을 씁니다 |
| 로봇 수 | 3 | 1 ~ 12 |
| 시드 | 1 | 같은 시드면 시작 배터리가 같습니다 |
| 서버 주소 | `http://localhost:8080` | 관제 화면과 작업자 패널이 부르는 주소 |
| WebSocket 주소 | `ws://localhost:8080/ws` | STOMP 엔드포인트. `/topic/fleet`을 구독합니다 |
| OPERATOR JWT | 없음 | 로그인 응답의 토큰. 모든 요청에 `Authorization: Bearer …`로 붙습니다 |
| 오더 취소 경로 | `/api/transport-orders/{id}/cancel` | 팀이 정한 경로로 바꿉니다. `{id}` 자리에 오더 ID가 들어갑니다 |

시작하는 방법은 세 가지입니다.

| 버튼 | 하는 일 |
| --- | --- |
| 로봇 시작 | 로봇을 브로커에 붙이고, 관제 화면과 작업자 패널을 서버에 붙입니다 |
| 로봇 없이 관제 화면만 | 로봇은 띄우지 않습니다. 다른 곳에서 띄운 로봇을 서버를 통해 봅니다 |
| 서버 없이 데모 보기 | 브로커와 서버 없이 페이지 안에서 돕니다 |

주소 뒤에 값을 붙여 미리 채울 수도 있습니다. 예: `simulator.html?broker=ws://localhost:9001&team=t01&robots=4&seed=7&api=http://localhost:8080&ws=ws://localhost:8080/ws`. `?view=1`은 관제 화면만, `?demo=1`은 데모를 바로 엽니다.

## 로봇이 지키는 규칙

메시지는 VDA 5050 3.0.0 축소 프로파일입니다.

| 항목 | 동작 |
| --- | --- |
| 시작 | `PP-01`부터 차례로 섭니다. 시작 배터리는 시드로 정해진 60 ~ 100% |
| 구독 | `uagv/v3/{team}/{serial}/order`, `…/instantActions` |
| 발행 | `…/state` 1초마다 + 변화가 있을 때(QoS 0). `…/connection` retain(QoS 1) + 유언 `CONNECTION_BROKEN` |
| 이동 | `released: true`인 노드까지만 갑니다. 허가 끝에서 멈춥니다. 속도는 2노드/초 |
| 안전 정지 | 다음 노드에 다른 로봇이 있으면 들어가지 않고 기다립니다(`driving: false`) |
| order 수락 | 첫 노드가 현재 `lastNodeId`여야 합니다. 아니면 `START_NODE_OUT_OF_RANGE` |
| order 갱신 | 작은 `orderUpdateId`는 무시. 같은 번호·같은 내용은 무시. 같은 번호·다른 내용은 `SAME_ORDER_UPDATE_ID` |
| 다른 오더 | 진행 중에 다른 `orderId`가 오면 `OTHER_ORDER_ACTIVE`. 먼저 `cancelOrder`를 보내야 합니다 |
| 지도에 없는 길 | 지도에 없는 노드나 엣지가 든 order는 받지 않습니다(`VALIDATION_ERROR`) |
| 액션 | `pick`(2초, `loads[]`에 추가) · `drop`(2초, `loads[]`에서 제거) · `startCharging` · `stopCharging`. `WAITING → RUNNING → FINISHED` |
| 즉시 액션 | `startPause`(정지) · `stopPause`(재개) · `cancelOrder` · `stateRequest`. 같은 `actionId`는 한 번만 처리 |
| cancelOrder | 하던 액션과 가던 한 칸을 끝낸 뒤 멈추고 `orderId`를 비웁니다. 갖고 있지 않은 오더여도 `FINISHED` |
| 배터리 | 노드 하나에 −0.1%. 충전소에서 `startCharging` 뒤 초당 +2%. 새 오더로 충전소를 떠나면 충전이 끝납니다 |
| 오더가 끝난 뒤 | `orderId`는 다음 오더를 받을 때까지 남습니다. 비는 것은 `cancelOrder`와 재부팅 때뿐입니다 |

오더를 받지 않을 때 올리는 오류 네 가지는 모두 등급이 `WARNING`이고, 다음 오더를 받으면 사라집니다.

### 고장 주입

로봇 탭의 버튼입니다. VDA 메시지가 아니라 시뮬레이터 쪽 조작입니다.

| 버튼 | 일어나는 일 |
| --- | --- |
| 오프라인 | 인사 없이 연결을 끊습니다. 브로커가 유언 `CONNECTION_BROKEN`을 대신 발행합니다. 로봇은 받은 오더를 계속 수행합니다 |
| FATAL 오류 | `errors[]`에 `FATAL`을 올리고 멈춥니다. 실행 중이던 액션은 `FAILED`. 복구를 누르면 오류가 사라집니다 |
| 일시 멈춤 | `paused`가 아닌 채로 `driving: false`를 유지합니다 |
| 재부팅 | 오더를 잃고 `orderId`가 빕니다. 실린 상자와 위치는 남습니다. `headerId`는 0부터, `connection` `ONLINE`을 다시 보냅니다 |

## 관제 화면과 작업자 패널이 서버에 기대하는 것

| 용도 | 요청 |
| --- | --- |
| 상태 받기 | STOMP `/topic/fleet` 구독. 처음 열 때와 WebSocket이 끊겼을 때는 `GET /api/fleet/state`를 1초마다 |
| 전체 정지 · 재개 | `POST /api/fleet/pause` · `POST /api/fleet/resume` |
| 개별 정지 · 재개 | `POST /api/robots/{serial}/pause` · `POST /api/robots/{serial}/resume` |
| 알람 확인 | `POST /api/alarms/{id}/ack` |
| 오더 취소 | 설정의 오더 취소 경로로 `POST` |
| 피킹 확정 | `POST /api/pick-tasks/{id}/confirm` |

피킹 확정의 본문:

```json
{ "loadUnitId": "TOTE-0001", "sku": "SKU-0001", "qty": 2, "scanId": "scan-…", "operatorId": "op-01" }
```

- 화면은 `FleetState`의 필드 이름 그대로 읽습니다. 이름이 다르면 빈 칸으로 나옵니다.
- 로봇은 `lastNodeId`의 자리에 그립니다. `orders[].path`가 있으면 길을 선으로 그립니다.
- 둘 이상의 로봇이 10초 넘게 함께 `blocked`이면 위쪽에 "교착 의심"이 뜹니다. 표시만 합니다.
- 작업자 패널의 "같은 스캔 두 번"은 같은 `scanId`로 확정을 두 번 보냅니다.

### 2D와 3D

관제 화면 지도 왼쪽 위의 **2D / 3D** 버튼으로 바꿉니다. 기본은 2D입니다.

- 3D는 같은 `FleetState`를 창고 모습으로 그립니다. 조작(정지, 알람 확인, 오더 취소)은 오른쪽 목록에서 그대로 합니다.
- 3D는 그래픽 카드를 많이 씁니다. 느리면 2D로 돌아가세요. 3D를 끄면 그리기도 멈춥니다.
- `FleetState`에는 재고와 허가 여부가 없어서, 선반의 상자는 장식이고 남은 길은 예고 구간(띠)으로만 그립니다.

## 안 될 때

1. 위쪽 표시가 "브로커 0/3"이면 브로커의 9001 포트와 계정을 확인합니다.
2. 로봇 탭의 "보냄" 숫자는 오르는데 서버가 조용하면 로봇이 서버에 등록돼 있는지 확인합니다.
3. order를 보냈는데 로봇이 가지 않으면 로봇 탭의 로그를 봅니다. 받지 않은 이유가 적힙니다.
4. 관제 화면이 비어 있으면 브라우저에서 `GET /api/fleet/state`를 직접 열어 필드 이름, CORS, 토큰을 확인합니다.

탭을 닫으면 로봇이 사라집니다. 서버 재시작을 시험할 때는 탭을 켜 둔 채 서버만 다시 띄우세요.

## 데모

데모는 페이지 안의 작은 서버(`src/demo-server.js`)가 주문을 만들고 로봇에게 일을 줍니다. 화면이 어떻게 움직이는지 보기 위한 것이라 저장소, 인증, 동시성 처리, 복구가 없습니다. 교착 처리도 없어서 양방향 통로(03 · 08)를 한 방향으로만 씁니다.

## 고쳐서 다시 묶기

Node.js 20 이상이 필요합니다.

```bash
npm install
npm test         # 로봇 규칙 시험
npm run build    # simulator.html 다시 만들기
```

| 경로 | 내용 |
| --- | --- |
| `src/robot.js` | 로봇 한 대의 규칙. 화면과 MQTT 없이 돕니다 |
| `src/fleet.js` | 로봇 N대와 브로커 연결, 고장 주입 |
| `src/mapview.js` | 2D 지도와 로봇 그리기 |
| `src/view3d/` | 3D 관제 화면(three.js). 지도와 상태를 메시지로 받아 그리는 별도 문서 |
| `src/view3d-host.js` | 3D 화면을 관제 탭에 띄우고 `FleetState`를 넘겨 주는 쪽 |
| `src/app.js` | 탭, 설정, 서버 연결 |
| `src/demo-server.js` | 데모용 서버 |
| `map/warehouse-map-v1.json` | 지도 사본. 원본은 warehouse-map 레포 |

브로커 연결에는 [MQTT.js](https://github.com/mqttjs/MQTT.js), 3D 화면에는 [three.js](https://github.com/mrdoob/three.js)를 씁니다(둘 다 MIT 라이선스). `simulator.html` 안에 함께 묶여 있고, 라이선스 전문은 `THIRD-PARTY-LICENSES.md`에 있습니다.
