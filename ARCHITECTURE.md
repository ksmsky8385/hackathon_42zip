# Pingoose v3 — 순수 GJS 기반 클린 아키텍처 설계서

이 문서는 불안정한 WebKitGTK 브라우저 창을 완전히 퇴출하고, **순수 GJS (Gnome JavaScript)와 `libsoup`만을 사용하여 구축하는 모듈형 아키텍처**를 설명합니다.

---

## 1. 전체 시스템 개념도 (High-Level Architecture)

```
[ 사용자 환경 (Ubuntu 22.04 / GNOME Shell 42) ]

     ┌──────────────────────────────────────────────────────────────────┐
     │  GNOME Shell Process (extension.js)                              │
     │  - 상단 패널 인디케이터 (아이콘, 알림 건수)                       │
     │  - 팝오버 메뉴: 프로필 사진(아바타), My Projects, 평가 카드       │
     │  - 모니터 테두리 민트색 점멸 효과 (Clutter Actor)                │
     └───────────────────────────────▲──────────────────────────────────┘
                                     │ 내부 IPC (GObject Signals / Events)
     ┌───────────────────────────────▼──────────────────────────────────┐
     │  순수 백그라운드 엔진 (GJS Daemon / No WebKit!)                  │
     │                                                                  │
     │  ┌────────────────────────┐       ┌───────────────────────────┐  │
     │  │  1. Auth Server        │       │  2. Token Manager         │  │
     │  │  (Soup.Server @ 4242)  │──────▶│  - OIDC PKCE 교환         │  │
     │  │  - 브라우저 콜백 수신   │       │  - Refresh Token 자동 연장│  │
     │  └────────────────────────┘       └─────────────┬─────────────┘  │
     │                                                 │ Bearer JWT     │
     │  ┌──────────────────────────────────────────────▼─────────────┐  │
     │  │  3. API Client & Polling Engine (Soup.Session)             │  │
     │  │  - 10s: GET /api/v1/users/me/scale_teams   (평가 감시)     │  │
     │  │  - 20s: GET /api/v1/users/me/projects/ongoing (과제 목록)  │  │
     │  │  - 30s: GET /api/v1/users/me (프로필 / 아바타 사진 다운)   │  │
     │  └────────────────────────────────────────────────────────────┘  │
     └──────────────────────────────────────────────────────────────────┘
```

---

## 2. 핵심 동작 흐름 (Sequence Diagrams)

### ① 로컬 루프백 브라우저 인증 흐름 (Local Loopback OAuth Flow)

사용자가 [로그인] 버튼을 누르면 무거운 내장 창 대신, **평소 사용하던 크롬/파이어폭스 브라우저**를 열어 안전하게 0.5초 만에 인증합니다.

```
[User]          [GNOME Extension]        [Default Browser]        [Soup.Server (4242)]        [Keycloak SSO]
  │                     │                        │                          │                        │
  │── 1. [Login] 클릭 ─▶│                        │                          │                        │
  │                     │── 2. 임시 서버 시작 ───┼─────────────────────────▶│ (포트 4242 바인딩)    │
  │                     │                        │                          │                        │
  │                     │── 3. 브라우저 열기 ───▶│                          │                        │
  │                     │      (auth URL 전송)   │── 4. 로그인 페이지 요청 ─┼───────────────────────▶│
  │                     │                        │◀── 5. 로그인 폼 응답 ────┼────────────────────────│
  │                     │                        │                          │                        │
  │── 6. 자격 증명 제출 ────────────────────────▶│── 7. 인증 승인 ──────────┼───────────────────────▶│
  │   (이미 로그인되어 있으면 0.1초 만에 통과)    │◀── 8. 302 리다이렉트 ────┼────────────────────────│
  │                     │                        │   (http://127.0.0.1:4242/callback?code=AUTH_CODE) │
  │                     │                        │                          │                        │
  │                     │                        │── 9. GET /callback ─────▶│                        │
  │                     │                        │                          │── 10. Code 추출 완료   │
  │                     │                        │◀── 11. "로그인 완료!" ───│                        │
  │                     │                        │    (브라우저 창 자동 닫힘)│                        │
  │                     │                        │                          │── 12. 서버 즉시 종료   │
  │                     │◀── 13. AUTH_CODE 전달 ─┼──────────────────────────│                        │
  │                     │                                                   │                        │
  │                     │── 14. POST /protocol/openid-connect/token ────────────────────────────────▶│
  │                     │◀── 15. Access Token (5분) + Refresh Token (30일) 수신 ─────────────────────│
  │                     │                                                                            │
  │                     │── 16. [인증 완료] 10초/20초 백그라운드 API 폴링 시작!                      │
```

---

### ② 무중단 백그라운드 데이터 수집 흐름 (Polling Engine)

WebKit 창이 없으므로 절전 모드(Throttling)나 GtkIMContext 크래시 없이 **100% 독립적인 네트워크 요청**을 수행합니다.

```
[Scheduler Timer]                   [Soup.Session]                 [intrapy.intra.42.fr]         [GNOME Shell UI]
       │                                   │                                   │                        │
       │── [10초 주기] scale_teams 조회 ──▶│── GET /api/v1/users/me/scale_teams│                        │
       │                                   │◀── 200 OK (새 평가 데이터 감지)───│                        │
       │                                   │                                   │── 새 평가 알림 이벤트 ─▶│
       │                                   │                                   │   (배너 + 테두리 점멸) │
       │                                   │                                   │                        │
       │── [20초 주기] ongoing 과제 조회 ──▶│── GET .../projects/ongoing?cid=21│                        │
       │                                   │◀── 200 OK (과제 목록 JSON)────────│                        │
       │                                   │                                   │── My Projects 갱신 ───▶│
       │                                   │                                   │   (Python Module 등)   │
       │                                   │                                   │                        │
       │── [30초 주기] 프로필/아바타 갱신 ──▶│── GET /api/v1/users/me ───────────│                        │
       │                                   │◀── 200 OK (이름, 포인트, 아바타URL)│                        │
       │                                   │── GET cdn.intra.42.fr/users/..jpg │                        │
       │                                   │◀── 200 OK (70KB 고화질 아바타)────│                        │
       │                                   │                                   │── 아바타 사진 갱신 ───▶│
```

---

### ③ 토큰 무중단 자동 갱신 흐름 (Refresh Token Silent Rotation)

5분이 지나 Access Token이 만료(401)되면 브라우저 창을 띄우지 않고 **백그라운드에서 0.1초 만에 토큰을 회전(Rotate)**합니다.

```
[API Polling]                  [Soup.Session]               [Keycloak /token]            [Storage]
      │                               │                             │                        │
      │── 1. API 호출 ───────────────▶│                             │                        │
      │◀── 2. 401 Unauthorized 수신 ──│                             │                        │
      │                               │                             │                        │
      │── 3. 토큰 갱신 요청 ──────────▶│── 4. POST grant_type=refresh──────▶│                        │
      │                               │◀── 5. 새 Access + Refresh Token ────│                        │
      │                               │                                                      │
      │                               │── 6. 갱신된 토큰 세션 저장 ─────────────────────────▶│
      │                               │                                                      │
      │── 7. 기존 API 즉시 재시도 ───▶│── 8. GET /api/v1/... (새 Bearer 헤더 적용) ────────▶│
      │◀── 9. 200 OK 정상 수신! ──────│                                                      │
```

---

## 3. 디렉토리 및 모듈 구성 (Clean Module Separation)

스파게티 코드를 방지하기 위해 파일 역할을 명확히 쪼갭니다:

```
pingoose/
├── metadata.json           # 익스텐션 메타데이터 (UUID, 버전, GNOME 42)
├── stylesheet.css          # 패널, 아바타, My Projects, 점멸 테두리 CSS
├── schemas/                # GSettings (점멸 횟수, 테마 설정)
│
├── extension.js            # [Tier 1: UI View]
│                           # - 패널 버튼, 팝오버 메뉴 렌더링
│                           # - Clutter 화면 테두리 점멸 (Flash Effect)
│                           # - 사용자 클릭 이벤트 처리
│
├── auth_server.js          # [Tier 2: Auth Module]
│                           # - Soup.Server 기반 포트 4242 루프백 리스너
│                           # - PKCE (code_verifier / challenge S256) 생성
│                           # - 브라우저 콜백에서 auth_code 수신 후 자동 종료
│                           # - Refresh Token 기반 무중단 갱신
│
├── api_client.js           # [Tier 3: Network Service]
│                           # - Soup.Session 기반 순수 HTTP 통신 (No GUI!)
│                           # - /scale_teams, /projects/ongoing, /users/me 호출
│                           # - 아바타 이미지 CDN 다운로드 & 로컬 캐싱
│
└── scheduler.js            # [Tier 4: Engine Controller]
                            # - 10초 / 20초 / 30초 비동기 타이머 관리
                            # - 에러 발생 시 지수 백오프 (20s -> 40s -> 300s)
```

---

## 4. 모듈별 핵심 책임 명세 (Specification)

| 모듈 파일 | 담당 라이브러리 | 핵심 책임 | 크래시 위험도 |
| :--- | :--- | :--- | :---: |
| **`extension.js`** | `St`, `Clutter`, `PopupMenu` | • 팝업 메뉴에 아바타, My Projects, 평가 카드 그리기<br>• 모니터 테두리 민트색 플래시 애니메이션 | **0%** (순수 UI) |
| **`auth_server.js`** | `Soup.Server` (2.4), `GLib` | • 4242 포트 열고 브라우저 콜백 수신<br>• 인증 코드 수신 즉시 서버 포트 닫기<br>• OIDC PKCE 토큰 교환 및 만료 시 리프레시 | **0%** (단기 소켓) |
| **`api_client.js`** | `Soup.Session`, `Gio` | • Origin/Referer 헤더 실어서 API 호출<br>• JSON 파싱 및 데이터 정제<br>• CDN 아바타 파일 영구 저장 | **0%** (네트워크 I/O) |
| **`scheduler.js`** | `GLib.timeout_add_seconds` | • 10초(평가), 20초(과제), 30초(프로필) 스케줄 관리<br>• 401 발생 시 auth_server 호출 후 재시도 | **0%** (순수 타이머) |

---

## 5. WebKitGTK 제거 전후 비교 요약

| 비교 항목 | 기존 WebKit 방식 (`webview.js`) | 새 순수 GJS 모듈형 방식 |
| :--- | :--- | :--- |
| **프로세스 안정성** | GtkIMContext / WebKit2 충돌로 **크래시 빈번** | 순수 libsoup 통신으로 **크래시 0%** |
| **메모리 점유율** | 150MB ~ 250MB (브라우저 엔진 통째 적재) | **5MB ~ 10MB** (경량 소켓만 사용) |
| **백그라운드 동작** | 창이 숨겨지면 JS 타이머 **자동 정지 (Throttling)** | 창이 없으므로 **24시간 10초/20초 칼같이 갱신** |
| **로그인 경험** | 별도 창 띄워서 ID/PW 수동 입력 | 평소 쓰는 브라우저 열려 **원클릭 로그인** |
| **코드 구조** | 600줄 단일 파일에 UI+웹뷰+스케줄러 혼재 | UI / 인증 / API / 타이머 **완전 모듈 분리** |
