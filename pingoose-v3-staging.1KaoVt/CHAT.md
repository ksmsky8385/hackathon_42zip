# Pingoose Chat — 설계

42 경산 클러스터 자리끼리 Pingoose 메뉴 안에서 대화하는 기능의 최종 설계입니다.
1단계(좌석 기반 채팅, `chat.js`)는 구현되어 있고, 이 문서는 그 위에 올라갈 ①–③ 단계를 정의합니다.

> **이 기능이 보장하는 것은 "본인 인증"이 아니라 "좌석 일치 확인"입니다.**
> 메시지는 평문으로 오가므로 같은 네트워크에서 볼 수 있습니다. 민감한 대화용이 아닙니다.

---

## 0. 목표와 범위

막아야 하는 것(이번 범위):

| 위험 | 예 |
|---|---|
| **Shell 크래시** | 개행 없는 수 MB 입력 → GNOME Shell 메모리 폭증 → 데스크톱 전체 영향 |
| **오배송** | 어제 B가 앉았던 좌석에 오늘 C가 앉아 있음 → B에게 쓴 메시지가 C에게 감 |
| **사칭 / 기록 오염** | C가 `login:"b"`라고 주장 → B와의 저장된 대화에 섞이고 B의 이름·얼굴이 뜸 |
| **API 고갈** | 채팅 조회가 평가 알림과 같은 토큰·레이트 리밋을 씀 → 스팸으로 평가 알림까지 멈춤 |

나중으로 미룸: 평가 우선순위 큐, 전체 저장량 상한, 손상된 기록 파일 복구 정교화, TLS.

배포 전 확인(코드 밖):
- 상시 수신 포트 개방, 인트라 토큰을 채팅 조회에 쓰는 것이 캠퍼스 정책에 맞는지 보칼에 문의.
- API `location` 형식이 정말 `c\d+r\d+s\d+`인지, 로그아웃 후 언제 `null`이 되는지 실측.
- 다른 구역 좌석의 FCrDNS 확인. (c2r3s4·c2r3s5에서는 PTR이 `cXrYsZ.42gyeongsan.kr.`로 돌아오고 정방향 A가 일치함을 확인함)
- 수신 측에서 관측한 출발 IP가 좌석 IP와 같은지(중간 NAT 없음) 확인. NAT가 있으면 받은 연결은 모두 미확인이 됩니다.
- 클러스터 PC에 원격 접속(SSH 등)이 가능한지 보칼에 문의(§11).

---

## 1. 구성

```
┌──────────── gnome-shell 프로세스 ─────────────┐        ┌──── webview.js (helper) ────┐
│ extension.js  ── UI, 알림, 상태 표시           │ stdin  │ chat-lookup:<login>         │
│     │                                         │ ─────► │  → intrapy /users/<login>   │
│ chat.js  ChatService                          │ stdout │  → {type:'chat-user', ...}  │
│   · TCP 9000 수신/발신 (Gio async)            │ ◄───── │ 아바타: chat-avatar-<login> │
│   · 프레이밍, 상한, hello, 검증, 기록, ACK    │        └─────────────────────────────┘
└───────────────────────────────────────────────┘
          ▲ 줄 단위 TCP ▼
   다른 자리의 Pingoose / 터미널 chat.py
```

- 네트워크는 Shell 프로세스 안에서 Gio 비동기 API로만 처리합니다(메인 루프를 막지 않음).
- 인트라 API는 기존처럼 helper만 호출합니다. 토큰은 helper 밖으로 나오지 않습니다.

---

## 2. 와이어 프로토콜

한 줄 = `\n`으로 끝나는 UTF-8 바이트열.

| 줄 | 의미 | 누가 |
|---|---|---|
| `<text>` | 평문 메시지 | 모두 (chat.py 호환) |
| `\x1ePINGOOSE/1 {"login":"b","name":"…"}` | hello (신원 **주장**) | Pingoose |
| `\x1eMSG <id> <text>` | id 달린 메시지 | hello를 주고받은 Pingoose끼리 |
| `\x1eACK <id>` | 수신 확인 | 〃 |

- `\x1e`로 시작하는 줄은 제어 줄이며 화면에 절대 표시하지 않습니다.
- 송신 측은 평문에서 제어문자를 제거하지만, 이는 **보안 장치가 아닙니다**(nc로 얼마든지 보낼 수 있음). 수신 측은 hello를 항상 "주장"으로만 취급합니다.
- 여러 줄 입력은 공백으로 합쳐 한 줄로 보냅니다.

**인사 순서**
- 연결을 **건** 쪽이 즉시 hello를 보냅니다.
- 받은 쪽은 hello를 **받았을 때만** 답례 hello를 보냅니다.
- 그래서 chat.py가 연결해 오면 Pingoose는 아무 제어 줄도 보내지 않습니다(터미널이 깨끗함).
- hello는 연결당 1회만 받습니다. 두 번째가 오면 연결을 끊습니다.

---

## 3. 전송 계층 안전장치 (①)

| 항목 | 값 |
|---|---|
| 프레이밍 | `read_bytes_async(4096)` → 연결별 바이트 버퍼. **`\n`을 찾은 뒤에** 그 줄만 `TextDecoder('utf-8',{fatal:true})`로 디코드. 실패한 줄은 **속도 제한에 센 뒤** 버림 |
| 줄 길이 | `\n` 전에 버퍼가 **4096바이트 초과 → 즉시 연결 종료** (자르지 않음). 송신은 1000 UTF-16 단위(최대 3000바이트)라 MSG 줄도 이 안에 들어감 |
| 연결 수 | 전역 8개 = **수신 최대 6 + 송신 예약 2**. IP당 2개(정규화한 IP 기준, §4.5). 송신 슬롯이 없으면 그 상대의 기존 좌석 일치 연결을 쓰고, 없으면 메시지를 `sending`으로 두었다가 슬롯이 나면 연결 |
| 유휴 | 첫 줄이 10초 안에 안 오면 종료. 이후 무통신 기준: **미확인**(레거시/chat.py, claimed, checking) 60초, **좌석 일치·local** 10분. hello가 없다는 이유로는 끊지 않음 (보낼 때 자동 재연결) |
| connect 타임아웃 | 3초 |
| 수신 속도 | 연결당 초당 5줄(평문·MSG·디코드 실패 줄). **HELLO는 세지 않음**(연결당 1회). **ACK는 따로 초당 20개**. 초과하면 종료 |
| 프로토콜 위반 | hello 교환 전에 온 `\x1eMSG`/`\x1eACK`, 두 번째 hello → 종료 |

숫자(20/s, 60s, 6+2, 24h 등)는 `chat.js`의 `LIMITS`에 모여 있고 테스트에서 바꿀 수 있습니다.

---

## 4. 좌석과 검증 (②-a)

### 4.1 `seatOf(host)`

```
h = lowercase(host), 끝의 '.' 제거
허용: ^(c\d+r\d+s\d+)\.42gyeongsan\.kr$   또는   ^c\d+r\d+s\d+$
그 외: null
```

API `location`도 같은 함수로 정규화한 뒤 비교합니다.

### 4.2 연결의 좌석 `conn.seat`

| 연결 | conn.seat |
|---|---|
| 내가 건 연결 | 접속한 대상 좌석 |
| 받은 연결 | IP → 역DNS → `seatOf` → **그 호스트명의 정방향 조회 결과에 원래 IP가 있어야 인정**(FCrDNS). 하나라도 실패하면 `null` |
| localhost | `'local'` (내 로그인 이외의 대화와 절대 병합하지 않음) |

`conn.seat == null`인 연결은 **영원히 미확인**입니다.

### 4.3 검증 정의

```
verified(conn) ⇔ conn.seat != null
              && conn.claimedLogin != null
              && seatOf(api(conn.claimedLogin).location) == conn.seat   // 조회 결과 ≤ 60초
              && 그 판정이 지금 살아 있는 이 conn에 대한 것
```

- 판정은 **연결 단위**이고, 연결이 끊기면 사라집니다. 로그인에 "검증됨"을 영구 저장하지 않습니다.
- 표시는 "검증됨"이 아니라 **"✓ 좌석 일치"**입니다.
- 상대가 보낸 `name`은 쓰지 않습니다. 검증되면 API의 displayname과 아바타만 씁니다.

### 4.4 로그인으로 보낼 때 — 송신 게이트

전송 조건은 **verified 하나뿐**입니다. "login이 기대값과 같음"은 필요조건일 뿐입니다.

```
1. lookup(login)        좌석 없음 → "지금 클러스터에 없어요" (메시지는 대기열)
2. connect(seat, 3s)    실패 → "자리에 없거나 Pingoose가 꺼져 있어요"
3. hello 보내고 3s 대기  응답 없음 → 끊기 (로그인 대화에서 chat.py는 의도적으로 탈락)
4. hello.login ≠ login  끊기 + 그 login 캐시 무효화 + 강제 재조회 1회
                        좌석이 바뀌었으면 2로, 같으면 실패
5. hello.login = login  조회 ≤ 60s → verified → 대기열 전송
                        조회가 오래됨 → 재조회(5s) 후 판정
                        조회 제한/실패 → "확인 대기", 전송하지 않음
```

- 재조회는 메시지마다가 아니라 **로그인 대화에서 연결을 새로 맺을 때 한 번**입니다.
- 한 피어에 연결이 여러 개일 수 있으므로 **송신은 verified 연결 중에서만** 고릅니다("마지막 연결" 금지).
- 게이트가 판정 중인 연결에서 온 평문·MSG는 로그인 대화에 기록하지 않고 ACK도 보내지 않습니다(그 자리에 앉은 누군가가 @b로 말하는 것 방지).
- `open-failed`는 `open()`이 시작한 시도에만, `open()`이 반환된 뒤에 냅니다. 송신·재전송·대기 재시도의 실패로는 내지 않습니다.
- `login-needed`·`rate-limited`로 막힌 메시지는 30초 뒤 다시 시도합니다.

### 4.5 상대가 나에게 연결했을 때

```
1. accept → FCrDNS로 conn.seat 계산 (비동기)
2. hello 수신 → 형식 검증 (JSON, login ^[a-z0-9_-]{1,64}$ 소문자, name ≤ 128) → claimedLogin
3. lookup(claimedLogin) → 판정
   ✓ 좌석 일치  로그인 대화에 연결 + 이 연결(connId)에서 온 항목만 이동 + 배너
   ✗ 불일치/좌석 모름  좌석(또는 IP) 키 유지, "⚠ 자칭 @x", 배너 없이 목록 배지만
4. 검증 전에 온 메시지는 좌석 키 대화에 쌓아 두고, 검증되면 순서대로 이동
```

**좌석 대화를 통째로 옮기지 않습니다.** 그 좌석에 어제 앉았던 다른 사람의 기록이 섞이기 때문입니다. 항목마다 `connId`를 달고, 이번 연결에서 온 항목만 옮깁니다.

**IP 정규화.** 받은 연결의 원격 주소는 받자마자 정규화합니다. IPv4-mapped IPv6(`::ffff:a.b.c.d`)는 IPv4로, IPv6는 정규 표기(소문자, 0 생략)로 바꿉니다. 메모리 키, IP당 연결 제한, 출처별 조회 제한, IP 차단, FCrDNS 정방향 비교는 모두 이 값을 씁니다(`::ffff:127.0.0.1`도 local). 파일 이름에서만 `:`를 `-`로 바꿉니다(§6).

**예약 login.** `seatOf` 형식에 맞는 login(`c2r3s4` 등)과 `local`로 hello가 오면, 연결을 끊지 않고 좌석/IP 키에 둡니다. trust는 `claimed`이고, 조회하지 않으며 login 키로 승격하지 않습니다.

**`claimedLogin`은 표시용입니다.** 예약 login이 아니어도 login 차단, 기록 병합, 검증의 근거로 쓰지 않습니다. 검증은 오직 "그 login의 API 위치 == 이 연결의 좌석(FCrDNS 또는 내가 건 좌석)"입니다.

### 4.6 좌석으로 연 대화

사용자가 `c2r3s4`를 직접 입력한 대화는 게이트 없이 지금처럼 동작합니다(chat.py 호환, 혼자 테스트용).
그 연결에서 hello가 오고 검증까지 통과하면 **그 연결의 항목만** 로그인 대화로 옮깁니다.

### 4.7 비동기 결과 처리

모든 DNS·API·저장 콜백의 첫 줄:

```js
if (this._destroyed || conn.closed || !peer.connections.includes(conn)) return;
```

조회 도중 연결이 바뀌면, 새 연결이 이전 결과로 검증되지 않습니다.

---

## 5. 로그인 조회 계층

helper 명령 `chat-lookup:<login>` → `{type:'chat-user', login, seat, name, avatar}` 또는 `error: 'not-found' | 'login-needed' | 'rate-limited'`.
`lookupSeatViaAPI`(webview.js) 패턴을 재사용합니다. 아바타는 `chat-avatar-<login>`으로 저장합니다(`counterpart-`를 쓰면 `cleanupCounterpartImages`가 지움).

| 규칙 | 값 |
|---|---|
| 같은 login의 진행 중 요청 | 합침 (콜백 공유) |
| 성공 캐시 | 60초 |
| 실패(not-found) 캐시 | 30초 |
| 강제 재조회 | 해당 login 캐시만 무효화 |
| 전역 상한 | 분당 10회, 그중 **받은 연결 때문에 생긴 조회는 5회** |
| 받은 연결 출처별 | **좌석/IP당 분당 1회** |
| 429 | helper `notBefore` 존중. 그동안 상태는 "확인 대기" |
| 늦은 응답 | 5초 시간 초과 뒤에 온 응답도 캐시에 넣음(대기 콜백만 시간 초과로 끝남) |

내가 연 대화는 받은 연결 쪽 스팸이 조회를 다 써도 영향을 받지 않습니다(5회 칸막이).
출처별 상한 때문에 스패머 한 명이 그 5회를 독점하지도 못합니다.

---

## 6. 기록과 차단 (②-b)

- 위치: `~/.local/state/pingoose/chat/`(0700), 파일 0600.
- 파일 이름에만 종류 접두사를 붙입니다: `login-<login>.json`, `seat-<seat>.json`, `ip-<ip>.json`, `local.json`. 메모리 키는 §12 그대로(`'b' | 'c2r3s4' | 'local' | IP`)이고, 파일 이름에서 키를 거꾸로 만들지 않습니다(파일 안의 `key`·`kind`로 이름을 다시 계산해 일치할 때만 읽음). `blocked.json`과는 겹치지 않습니다.
- 접두사 없는 이전 형식(`<key>.json`)은 **무시**합니다(읽지도 지우지도 않음). 이 형식은 개발 브랜치에만 있었고 배포된 적이 없습니다.
- 항목: `{id, connId, dir: 'in'|'out'|'sys', text, ts, state}`. `ts`는 **내가 받거나 보낸 시각**입니다(상대 시계를 쓰지 않음).
- 대화당 최근 200개만 보관합니다.
- 저장: 1초 디바운스, `replace_contents_async`(임시 파일 → rename, 원자적 교체). `destroy()`에서는 **변경된 대화만** 동기 flush합니다.
- 삭제: 디바운스 취소 + `deleted` 플래그 → 진행 중이던 저장의 완료 콜백이 파일을 되살리지 못하게 합니다.
- 차단: `chat/blocked.json`.
  - 미확인 상대 → **좌석/IP** 기준
  - 좌석 일치 상대(또는 내가 login으로 연 대화) → **login** 기준
  - 미확인 login은 절대 차단 목록에 넣지 않습니다(위조 login으로 남을 차단시키는 장난 방지).
  - 항목: `{kind: 'login'|'seat'|'ip', value, expiresAt}`. `expiresAt`(ms)은 좌석/IP 차단이면 **생성 후 24시간**(그 자리는 내일 다른 사람의 자리), login 차단이면 `null`(영구)입니다. 재시작해도 원래 `expiresAt`을 유지합니다.
  - `label`(§12의 `{id, label}`)은 `expiresAt`으로 만든 표시용 문자열입니다. 저장하지 않고, 로직은 읽지 않습니다.
  - 만료된 항목은 로드할 때와 차단 여부를 확인할 때 정리하고 파일에 반영합니다. 해당 대화는 다시 보입니다.
  - 차단된 대화는 `conversations`, `conversation(key)`, `unread`에서 숨기고, 연결·송신하지 않습니다. `unblock()`하면 기록과 함께 돌아옵니다.
  - 검증 도중 차단된 login으로 밝혀진 연결은 끊습니다. 그 전에 좌석 대화에 들어온 줄은 이미 화면에 있으므로 지우지 않고 읽음 처리만 합니다.
- 존재하지 않는 login(not-found)으로 연 대화는 주고받은 메시지가 없으면 지웁니다(`open-failed` 다음 `conversation-removed`).
- 42 홈이 네트워크 마운트라면 기록이 서버에도 남을 수 있습니다. UI에 보관 개수와 "× = 삭제"를 표시합니다.

---

## 7. 전달 확인 (③)

- hello를 주고받은 연결만 `MSG <id>` / `ACK <id>`를 씁니다. id는 랜덤 12자입니다.
- **ACK 시점 = 수신 측이 메모리 기록에 반영했을 때.** 상대 화면에 떴다는 뜻은 아닙니다.
- 재전송할 때는 **같은 id를 유지**합니다. 수신 측은 대화별 최근 id 500개로 중복을 제거합니다. 중복이어도 ACK는 다시 보냅니다.

| 상태 | 조건 |
|---|---|
| 보내는 중 | 대기열 / 확인 대기 |
| 전송됨 | ACK 수신 |
| 전달 확인 안 됨 ↻ | 연결 실패 또는 5초 안에 ACK 없음 → 재전송 가능 |
| 보냄 (확인 불가) | 상대가 chat.py (hello 없음) — 실패로 표시하지 않음 |

---

## 8. UI

화면 설계는 [CHAT_UI.md](CHAT_UI.md)에 따로 정리했습니다. 요약하면:

- 채팅은 메뉴 안의 **별도 페이지**입니다(설정 화면의 페이지 전환 재사용). 홈 툴바에 💬 버튼과 배지를 둡니다.
- 목록 ↔ 대화 두 화면, 높이 480px 고정입니다. 떠 있는 창은 만들지 않습니다.
- 미확인 상대는 "메시지 요청"으로 접고, 배너와 플래시를 띄우지 않습니다. 미확인 대화에는 경고 띠를 둡니다.
- "검증됨"이 아니라 **"✓ 좌석 일치" / "⚠ 자칭 @x"**로 표시합니다.

---

## 9. 구현 순서

로직과 UI는 §12 계약을 기준으로 **병렬**로 진행합니다(§13).

| 트랙 | 순서 | 파일 |
|---|---|---|
| **A. 로직** | ① 전송 계층 → ②-a 조회·검증·게이트 → ②-b 기록·차단 → ③ ACK | `chat.js`, `webview.js` |
| **B. UI** | 채팅 페이지 → 목록 → 대화 → 상태·전달 표시 (가짜 ChatService로 개발) | `extension.js`, `stylesheet.css` |
| **통합** | A·B 병합 → 실제 Shell 테스트 | — |

---

## 10. 테스트

gjs 단위 테스트(테스트 포트, 임시 stateDir, 조회·DNS는 주입 가능한 가짜).

실행: `gjs tests/chat_test.js [이름 일부]`. 받은 연결의 FCrDNS는 LAN 주소에서 접속해 실제 경로로 시험합니다. 시간 상수는 `LIMITS`를 낮춰 시험합니다.

**① 전송 계층**
- 개행 없이 5KB → 연결 종료
- 한글을 1바이트씩 쪼개서 전송 → 깨지지 않고 한 줄로 수신
- 같은 IP에서 연결 3개 → 3번째 거절 / 무입력 10초 → 종료
- HELLO와 한도 안의 ACK는 텍스트로 세지 않음, 텍스트 폭주는 종료
- 회귀: A↔B, chat.py 양방향, 포트 사용 중
- 송신 길이: 경계에 이모지가 걸리는 입력 / 이모지로 채운 1000단위 / 한글 1000자 → 모두 4096바이트 이하, 깨진 글자 없음
- ACK 폭주(초당 20 초과) → 종료 / 잘못된 UTF-8 줄 폭주 → 종료 / hello 전 MSG·ACK → 종료
- 슬롯: 수신 6개가 찬 상태에서 새 송신 연결 성공 / 수신 상한 초과 거절 / 송신 슬롯이 없으면 기존 연결 재사용, 새 상대는 `sending`으로 대기하다 슬롯이 나면 전송
- 유휴: 미확인 연결 60초 무통신 → 종료 / 좌석 일치 연결은 60초 뒤에도 유지 / 계속 말하는 chat.py 연결은 유지

**②-a 검증 (가장 먼저 작성 — 1번이 통과하면 핵심 위험 해결)**
1. C가 B의 옛 좌석에서 `login:"b"`로 응답 → 대기 메시지가 **C에게 나가지 않음**
2. C가 `login:"c"`로 응답 → 끊고 재조회, 미전송
3. 받은 연결의 역DNS가 `c2r3s4.attacker.test` → 미확인, 병합 안 됨 / 정방향 조회 불일치 → 미확인
4. localhost에서 `login:"b"` → b의 기록에 병합 안 됨
5. 조회 도중 연결 교체 → 새 연결이 이전 결과로 검증되지 않음
6. 한 피어에 검증된 연결과 미확인 연결이 있음 → 검증된 연결로만 송신
7. 조회 429 → 전송하지 않고 "확인 대기"
8. 랜덤 login hello 100개 → 받은 연결발 조회 ≤ 분당 5회, 같은 좌석발 ≤ 1회 / 두 번째 hello → 끊김
9. `seatOf('C2R3S4.42gyeongsan.kr.') == 'c2r3s4'`, `seatOf('c2r3s4.attacker.test') == null`
10. 게이트가 판정 중인 연결의 평문·MSG → 로그인 대화에 기록되지 않고 ACK 없음
11. 예약 login(`c2r3s4`, `local`)의 hello → 끊기지 않고, 승격·조회 없이 claimed / login `blocked` → `blocked.json`과 파일 충돌 없음
- IP: `::ffff:10.12.3.4`와 `10.12.3.4`가 같은 키·같은 IP 제한 / 대소문자·0 생략만 다른 IPv6가 같은 키 / mapped 정방향 레코드로 FCrDNS 통과, `::ffff:127.0.0.1`은 local / IPv6 대화 저장·재시작 후 복원
- open: `open-failed`는 `open()` 안에서 나가지 않고 `open()`에만 해당 / 없는 login은 기록이 없으면 대화가 남지 않음
- 조회: 시간 초과 뒤 도착한 응답도 캐시 / `login-needed`·`rate-limited` 뒤 재시도

**②-b 기록**
- 좌석 대화에 어제 다른 사람의 기록이 있는 상태에서 검증 → **이번 연결 항목만** 이동
- 검증 전에 온 메시지의 순서와 안읽음 수 보존
- 삭제 직후 진행 중이던 저장 완료 → 파일이 되살아나지 않음
- 파일 0600 / 재시작 후 복원 / 미확인 login은 차단할 수 없음
- 파일 이름 접두사(`login-`/`seat-`/`ip-`/`local.json`), 이전 형식 파일은 무시
- 차단된 대화는 숨기고 연결하지 않음 / 차단된 login의 검증 전 줄은 지우지 않고 읽음 처리
- 차단 만료: 24시간 뒤 좌석/IP 차단 해제, login 차단 유지 / 재시작해도 원래 `expiresAt` 유지 / 만료 항목 정리가 파일에 반영

**③ ACK**
- ACK → 전송됨 / 강제 끊김 → 전달 확인 안 됨 → 재전송(같은 id) → 수신 측에 한 번만 표시
- chat.py 상대 → 보냄(확인 불가)

**실제 Shell** (`./install.sh` → `Alt+F2` `r`): chat.py 셀프 테스트, 내 로그인 조회, 상대 Pingoose와 좌석 일치 표시, 재시작 후 기록 유지, 다크/라이트 확인.

---

## 11. 남는 한계

- API의 위치 갱신 지연(캐시 최대 60초 + 인트라 반영 시간) 동안에는 좌석 일치 판정이 틀릴 수 있습니다.
- 그 컴퓨터에 원격 접속한 다른 사용자가 9000 포트를 먼저 잡고 `login:"b"`라고 하면, API상 b가 실제로 그 자리에 있으므로 "좌석 일치"로 통과합니다. → 본인 인증이 아니라 **좌석 일치 확인**입니다.
- Pingoose가 꺼져 있거나 다른 사용자가 그 PC에 원격 접속해 있으면, 같은 PC의 다른 사용자가 9000번을 먼저 잡을 수 있습니다. 9000번은 특권 포트가 아니라서 막을 방법이 없습니다. 원격 접속 가능 여부는 보칼에 문의합니다(§0).
- 평문 전송입니다.

---

## 12. ChatService ↔ UI 계약

로직(A)과 UI(B)가 동시에 개발되므로 이 절이 둘 사이의 유일한 약속입니다. 바꿔야 하면 **이 문서를 먼저 고치고** 양쪽에 알립니다.

### 12.1 생성 · 수명

```js
const chat = new Chat.ChatService({
    port: 9000,                         // 테스트에서는 다른 포트
    stateDir: '~/.local/state/pingoose/chat',
    identity: {login, name},            // login = GLib.get_user_name()
    requestLookup: login => extension._send(`chat-lookup:${login}`),
});
chat.start();
chat.setIdentity({login, name});        // 프로필 이름이 늦게 오면 갱신
chat.lookupResult(message);             // helper의 {type:'chat-user'} 메시지를 그대로 전달
chat.destroy();                         // 변경된 대화만 flush, 모든 소켓·타이머 정리, disconnectAll
```

캐시·요청 합치기·상한·FCrDNS·검증은 전부 ChatService 안에서 처리합니다. UI는 판정하지 않고 **표시만** 합니다.

### 12.2 읽기 전용 상태

```js
chat.state          // 'listening' | 'port-busy' | 'stopped'
chat.port, chat.seat  // 내 포트, 내 좌석('c1r2s3' 또는 null)
chat.unread         // 패널 배지용. 메시지 요청(request) 대화는 제외
chat.conversations  // Conversation[] — 마지막 활동 순
chat.conversation(key)
```

```ts
Conversation {
  key: string              // 'b' (로그인) | 'c2r3s4' (좌석) | 'local' | IP
  kind: 'login' | 'seat' | 'local'
  trust: 'checking' | 'waiting' | 'match' | 'claimed' | 'absent' | 'local' | 'seat'
         // checking=조회·hello 대기, waiting=조회 제한(429), match=좌석 일치,
         // claimed=미확인(자칭), absent=자리에 없음, seat=좌석 연결(chat.py)
  login: string | null     // match일 때만 채워짐
  claimedLogin: string | null  // claimed일 때 표시용 ("자칭 @x")
  name: string | null      // API displayname. match일 때만
  avatar: string | null    // 파일 경로. match일 때만
  seat: string | null
  online: boolean          // 살아 있는 연결이 있음
  request: boolean         // true면 "메시지 요청"에 접어 표시
  unread: number
  lastActivity: number     // ms
  history: Entry[]         // 최근 200개, 오래된 것부터
}

Entry {
  id: string
  dir: 'in' | 'out' | 'sys'
  text: string             // 표시용 평문. 반드시 St.Label({text})로
  ts: number               // ms, 내 시계
  state: null              // in / sys
       | 'sending' | 'waiting' | 'sent' | 'unconfirmed' | 'legacy'
         // out: 보내는 중 / 상대 확인 중 / 전송됨 / 전달 확인 안 됨(↻) / 보냄(확인 불가)
}
```

### 12.3 명령

```js
chat.open(input)          // → {key} | {error: 'invalid'}
                          //   로그인이면 즉시 {key}를 주고 trust='checking'으로 시작
chat.send(key, text)      // → boolean. 개행은 공백으로 합침, 1000자 제한
                          //   1000자 = UTF-16 코드 단위 1000개(JS string.length). 경계에 걸린
                          //   반쪽 서로게이트는 버림. UI의 글자 수 표시·입력 제한도 같은 기준을 씀
chat.resend(key, entryId) // unconfirmed 메시지를 같은 id로 재전송
chat.markRead(key)
chat.remove(key)          // 대화와 기록 파일 삭제
chat.block(key)           // match면 login 기준, 아니면 좌석/IP 기준 (규칙은 로직이 판단)
chat.unblock(blockId)
chat.blocked              // [{id, label}] 설정 화면 목록용
chat.retryListen()        // port-busy일 때 재시도
```

### 12.4 시그널

| 시그널 | 인자 | UI가 할 일 |
|---|---|---|
| `server-state` | `(state)` | 목록 헤더의 상태 칩 갱신 |
| `conversation-changed` | `(key)` | 해당 행·헤더·경고 띠 갱신 (trust, online, unread, name, avatar…) |
| `conversation-moved` | `(oldKey, newKey)` | 보고 있던 대화면 `newKey`로 전환. 항목 이동은 끝난 상태로 옴 |
| `conversation-removed` | `(key)` | 행 제거. 보고 있었으면 목록으로 |
| `entry-added` | `(key, entry)` | 보고 있는 대화면 append |
| `entry-changed` | `(key, entryId)` | 전달 상태 표시 갱신 |
| `open-failed` | `(input, reason)` | 입력칸 빨간 테두리 + 문구. reason: `'invalid' \| 'not-found' \| 'absent' \| 'login-needed' \| 'rate-limited'` |
| `notify` | `(key, entry)` | 배너 + 플래시. **배너 정책은 로직이 판단** — UI는 이 시그널에서만 배너를 띄움 |

### 12.5 helper 메시지 (webview.js → extension.js)

```
명령:  chat-lookup:<login>            (login: ^[a-z0-9_-]{1,64}$)
응답:  {type:'chat-user', login, seat: 'c2r3s4' | null, name, avatar: true|false}
       {type:'chat-user', login, error: 'not-found' | 'login-needed' | 'rate-limited'}
아바타: ~/.local/state/pingoose/chat-avatar-<login>
```

extension.js의 `_message()`는 `chat-user`를 받으면 해석하지 않고 `chat.lookupResult(message)`로 넘깁니다.

---

## 13. 병렬 작업 규칙

| | A. 로직 | B. UI |
|---|---|---|
| 브랜치 | `chat-logic` (← `deeeev-gangjeon`) | `chat-ui` (← `deeeev-gangjeon`) |
| 수정 가능 | `chat.js`, `webview.js`, 테스트 | `extension.js`, `stylesheet.css`, 가짜 서비스 |
| 수정 금지 | `extension.js`, `stylesheet.css` | `chat.js`, `webview.js` |
| 검증 | gjs 단위 테스트 (§10 ①–③) | 가짜 ChatService로 모든 trust·state 조합을 띄워 실제 Shell에서 확인 |

- A의 ①은 기존 API를 바꾸지 않으므로 먼저 `deeeev-gangjeon`에 넣어도 됩니다(배포된 버그 수정).
- ②부터 A는 §12 API로 바뀌고, 기존 extension.js(1단계 UI)는 B가 교체할 때까지 깨집니다. 그래서 **A의 ②·③은 B와 함께 병합**합니다.
- B의 가짜 서비스(`chatFake.js`)는 §12와 같은 모양으로, 개발용 메뉴에서 대화·메시지·상태 변화를 흉내 냅니다. 설치 스크립트의 `--extra-source`에는 넣지 않습니다(배포 제외).
- 계약 변경이 필요하면 이 문서의 §12를 먼저 고친 커밋을 양쪽 브랜치에 반영합니다.
