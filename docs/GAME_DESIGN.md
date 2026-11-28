# 게임 디자인 — Idle Ops

## R4 Eternal Core

One shared server world contains four facilities around the Eternal Core.
Development, Web Gate, Power/Cooling and Data Storage use the original
racks and sprites. The room evolves at levels 1, 5, 10, 20 and 40
(Outpost, Research Lab, Cyber Core, Quantum Nexus and Eternal Core).
The public HUD shows aggregate commit, uptime and traffic activity without
project navigation. Registry and per-repository diagnostics remain in the
admin console.

Normal Slimes and Packet Drones depict simulated routine processing.
Verified service health enables that presentation even at zero observed
traffic. Higher fresh traffic can increase ordinary spawn frequency.
Unknown or stale health leaves neutral patrol. Real GitHub and service
incidents have stable identities and remain active until the same source
confirms resolution or a GitHub classification is dismissed. The
separately labeled demo illustrates battles and feedback independently
of the live world.

### Earlier design

The sections below describe versions before R4.

## R3 · Development Digital Twin

- Each allowlisted repository becomes one logical rack. The level increases with
  Commit XP. Automatic rack tiers unlock at levels 1, 5, 10, 20 and 40.
- An open GitHub issue labeled `bug`, `regression`, `critical` or `P0`, or a
  verified CI failure, appears as a tracked bug. General tasks and enhancements
  stay in development status. Removing the final qualifying label dismisses the
  bug. Reopening or adding a qualifying label restores the same entity.
- A completed bug issue or a matching CI success triggers defeat. An active CI
  rerun retains the unresolved bug until a corresponding success arrives.
- Agent status reflects explicit observations. Repair appears only when a current
  observation explicitly names an active GitHub issue for the same project.
  GitHub confirms the resolution separately.
- The public dashboard shows approved public projects, development counts, last
  observation times and an event feed. Rack and entity caps preserve the full
  project/bug totals in the dashboard. The mobile drawer and fullscreen mode
  share the same live data.
- World XP is the sum of visible project XP. The main HUD shows the shared level
  and progress to the next one across project filters.
- Reboot is the manual progression action. Repository sync is an administrative
  integration action with no reward of its own. Fictional room visuals and
  synthetic demo activity are labeled.

The sections below describe the archived Phase 2 economy and viewer. See
[R3 economy](ECONOMY_SPEC.md) and [R3 API](R3_API.md) for current rules.

HD2Lab Server-HQ의 **공유 월드 방치형 게임**. 관리자(운영자)들이 하나의 서버실을 함께
키우고, 공개 화면에서는 누구나 같은 월드를 관전합니다.

## 1. 핵심 루프

```text
요청 생산 → 서버·업그레이드 구매 → 처리량 증가 (발열 관리) → 레벨/업적
      ↑                                                        │
      └──────────── Reboot(가동 토큰 획득, 런 초기화) ←─────────┘
```

- **생산**: 보유 서버의 RPS가 시간에 비례해 요청을 생산합니다. 앱을 닫아도 서버가 경과분을
  정산하므로 돌아왔을 때 그만큼 쌓여 있습니다.
- **확장**: 요청을 소비해 상위 티어 서버와 업그레이드를 구매합니다.
- **관리**: 발열이 냉각 용량을 넘으면 효율이 떨어집니다. 냉각 업그레이드로 대응합니다.
- **환생**: 런 누적 생산량이 100만 이상이면 Reboot로 가동 토큰을 얻고 런을 리셋합니다.
  토큰은 영구 RPS 보너스(+2%/개)를 줍니다.

## 2. 플레이어 행동

| 행동 | 효과 | 제약 |
| --- | --- | --- |
| 서버 설치 | 티어별 비용 지불, 보유 수 +1/10/최대 | 요청 부족 시 거부 |
| 업그레이드 | 네트워크·냉각·밸런서·오버클럭 레벨 +1 | 각 최대 레벨 |
| Reboot | 가동 토큰 지급, 서버·업그레이드·런 초기화 | `run_lifetime ≥ 1,000,000` |
| Reset | 런만 초기화(토큰·레벨·업적·누적 유지) | admiral |
| Hard Reset | 월드 전체 초기화(백업 후) | admiral + `confirm: "HARD RESET"` |

모든 액션은 `opId` 기반 멱등 처리되며, 클라이언트는 **의도만** 보내고 비용·보상은 서버가
계산합니다. 공개 화면은 읽기 전용입니다.

## 3. 성장 축

### 서버 티어

| 티어 | 이름 | 기본 비용 | 기본 RPS | 발열 | 감각 |
| --- | --- | --- | --- | --- | --- |
| `cache` | Cache Node | 15 | 0.5 | 0.4 | 시작 티어, 싸고 느림 |
| `app` | App Server | 150 | 5 | 1.5 | 첫 배수 구간 |
| `db` | Database Node | 2,000 | 45 | 5 | 처리량의 척추 |
| `gpu` | GPU Node | 25,000 | 400 | 14 | 고비용·고효율 |
| `quantum` | Quantum Rack | 400,000 | 4,000 | 40 | 최종 티어, 냉각 필수 |

비용은 보유 수에 따라 `ceil(기본 × 1.15^보유)`로 증가합니다. 정확한 수치는
[`ECONOMY_SPEC.md`](ECONOMY_SPEC.md)와 `server/economy.py`가 정본입니다.

### 업그레이드

| 업그레이드 | 효과 | 최대 |
| --- | --- | --- |
| Network Fabric | 전체 RPS +12%/Lv | 15 |
| Cooling Loop | 냉각 용량 +6/Lv | 15 |
| Load Balancer | 전체 RPS +8%/Lv | 10 |
| Overclock | RPS +30%/Lv, 발열 +25%/Lv | 5 |

### 레벨과 업적

- 레벨: `floor(sqrt(total_lifetime / 10000)) + 1`, 레벨당 전체 RPS +1%.
- 업적 8종: 서버 수·기본 RPS·누적 생산·레벨·Reboot·토큰 조건. 업적당 RPS 보너스
  2~5%, 전부 달성 시 +27%.

## 4. 발열과 냉각

- 발열 = `Σ(서버 수 × 티어 발열) × (1 + 0.25 × 오버클럭 레벨)`
- 냉각 = `10 + 6 × 냉각 레벨`
- 발열 ≤ 냉각이면 효율 100%, 초과 시 `냉각/발열`(최저 25%)로 RPS가 감소합니다.
- 공개 화면은 발열 70% 초과부터 화면 가장자리에 로즈색 비네트를 표시합니다.

## 5. 서버실 시각화 규칙

룸은 **실제 보유 수**를 반영합니다.

- 화면 폭에 따라 랙 슬롯 3~9개(320px 3개, 760px 5개, 1080px 7개, 그 이상 9개).
- 상위 티어 우선 배치, 티어별 최대 슬롯(캐시 3·앱 3·DB 2·GPU 2·양자 1).
- 같은 티어가 여러 슬롯이면 보유 수를 나눠 표시하고, 슬롯 라벨에는 그룹 수,
  랙 아래에는 전체 수를 표시합니다(예: `캐시 ×2` + `전체 5`).
- 슬롯이 남으면 점선 `빈 슬롯 / 증설 대기`를 표시합니다.
- 티어 색은 `engine/config.js`의 `TIERS`가 정본입니다.

## 6. 버그 몬스터

- 생산 중(RPS > 0)일 때 화면에 최대 3마리 등장해 배회합니다.
- 향단이가 쫓아가 공격하면 피격 이펙트·데미지 숫자가 뜨고 사라집니다.
- **순수 연출**입니다. 요청·RPS·상태에 영향을 주지 않습니다.

## 7. 공유 월드와 관전

- 상태는 `world` 1행(id=1)이며 모든 방문자가 같은 월드를 봅니다.
- 관리자 콘솔(`/admin/idle-ops/`, SSO)만 액션을 보낼 수 있습니다.
- 공개 화면(`/idle-ops/`)은 8초 폴링으로 상태·이벤트를 받아 연출하고, 액터 이름·opId·
  메시지·백업 정보는 노출하지 않습니다.

## 8. 콘텐츠 확장 인터페이스

- **보상은 서버 계산**: 클라이언트는 금액을 제출하지 않습니다. 신규 보상도
  `server/economy.py`(또는 이를 호출하는 `server/content.py`)에서 계산합니다.
- **피처 플래그**: 신규 콘텐츠는 기본 **off**이며 `IDLE_OPS_FEATURE_<NAME>` 환경변수로만
  켭니다. 현재 등록된 플래그는 `achievement_rewards`, `daily_bonus`(둘 다 미구현·기본 off).
- **밸런스 지문**: `GET /admin/idle-ops/api/v1/content`가 밸런스 버전·SHA 지문·플래그·
  임계값을 반환합니다. 지문 변경은 곧 밸런스 변경이므로 승인 절차가 필요합니다.
- 공개 API에는 콘텐츠 메타데이터를 노출하지 않습니다.

## 9. 변경 절차

1. 새 콘텐츠·보상 설계는 이 문서와 `ECONOMY_SPEC.md`를 먼저 갱신합니다.
2. 밸런스 수치 변경은 PO 승인 + `BALANCE_VERSION` 증가 + 지문 테스트 갱신이 필요합니다.
3. 신규 기능은 플래그 off로 배포하고, 검증 후 별도 승인으로 켭니다.
