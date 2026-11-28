# R4 공개 관전과 관리자 브라우저 QA

macOS Chrome headless에서 실제 R4 HTTP 핸들러, 임시 SQLite DB, 테스트 소스 샘플과 모사 SSO 게이트웨이로 실행했다. 저장소·에이전트·장애·인프라 수치는 픽스처다.

| 확인 | 결과 |
| --- | --- |
| 공개 1440 × 900 | 코어 레벨·XP·KST 커밋·누적 정상 가동·호스트 가동·다음 보상·웹 활동·자원·실제 장애 표시 및 전체 화면 진입·종료 통과 |
| 공개 390 × 844, 320 × 740 | 가로 넘침 없음, 중앙 코어와 네 시설 표시, 모션 감소 시 정적 렌더와 rAF 중단, DPR 3 조건에서 Canvas DPR 2 상한 적용 |
| 저수준 관측과 전투 | CPU·웹 요청 0 표시, 웹 관측 없음은 대시, 지연 관측은 마지막 값과 지연 상태 표시. 정상·요청 0에서 일반 몬스터 출현, 관측 미확인 시 제거 |
| 실제 장애와 V3.1 | 열린 과열 장애는 공격 전 상태 유지, 검증된 해결과 일치하는 이벤트로 피격 및 Repair 재생. Idle·Run·Repair·Attack·Install·LevelUp 여섯 아틀라스 사용 확인 |
| 공개 범위 | 비공개 저장소·작업 ID·비공개 커밋 이벤트 미노출. 공개 범위 해제 후 후속 폴링에서 XP와 관련 활동 제외. 공개 POST 405, 데모 조회 후 라이브 XP 유지 |
| 관리자 | 월드 보상·마이그레이션·관측 소스·에이전트 직접 보고 진척률 표시, 기존 저장소 동기화 202, 프로젝트 선택 없이 단일 월드 Reboot. 관리자 셸 64px 모사 주입과 390px·320px 가로 넘침 검사 통과 |
| Reboot 복구 | 모사 SSO의 만료 CSRF 토큰을 갱신. 실행 성공 뒤 연결이 끊기고 새로고침 후 동일 opId로 복구, 1회 처리 및 커밋 배율 ×1.1 → ×1.2 확인 |
| 브라우저 오류 | 공개 페이지 예외·콘솔 오류·HTTP 4xx/5xx, 관리자 페이지 예외 0건. 관리자 게이트의 의도된 CSRF 403 및 연결 종료는 테스트 입력 |

Playwright 설치 후 작업 트리에서 실행한다. `CHROME_BIN`으로 로컬 Chrome을 지정할 수 있다. 기본 로컬 포트는 8124이며 `QA_PORT`로 바꿀 수 있다.

```sh
node tools/qa_r4_browser.mjs /tmp/idle-ops-r4-screenshots
```

- [공개 1440px](screenshots/r4/public-desktop.jpg)
- [공개 390px](screenshots/r4/public-mobile.jpg)
- [관리자 1440px](screenshots/r4/admin-desktop.jpg)
- [관리자 390px](screenshots/r4/admin-mobile.jpg)

실서비스 로그인과 운영 트래픽 관측은 미실행이다. Raspberry Pi 격리 런타임 결과는 통합 QA에서 별도로 기록한다.
