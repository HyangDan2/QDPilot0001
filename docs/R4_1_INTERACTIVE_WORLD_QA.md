# R4.1 HD2Core 브라우저 검증

기준점은 운영 R4 Main `3a8f01f5fbb1d616452ef3c20a90b2b56fe91b84`이다.
로컬 R4 서버와 일회용 DB의 데모를 사용했다. 일일 집계와 긴 이벤트 목록은
브라우저 테스트 입력으로 제공했다.

| 변경 범위 | 검증 |
| --- | --- |
| PC 및 모바일 화면 | 1440×900, 320×740, 390×844, 740×320, 844×390. 문서 가로·세로 스크롤 없음, 남은 높이를 채우는 Canvas, 방 전체 가시 범위 확인 |
| 시설과 중앙 코어 | 실제 Canvas의 렌더링 좌표를 기준으로 중심 클릭·터치와 가장자리 적중 검사. 빈 바닥에서는 모달이 열리지 않음 |
| 모달 | PC 가운데와 모바일 하단 배치. 버튼, 바깥 영역, ESC로 닫기와 키보드 초점 복귀. 작은 가로 화면에서 모달 본문만 스크롤 가능 |
| 게임 회귀 | HUD 수치, X1 배율, 정상 가동 시 일반 적 공격, 모달이 열린 동안 프레임 지속, V3.1 Idle 아틀라스, 전체 화면 및 연출 줄이기 확인 |
| 공개 데이터 | 기존 API의 개발 XP, 수집 지표·부분 누계, 정상 가동·보상, 디스크 사용량과 관측 상태 사용. 장치 건강 상태는 공개 API 입력이 없으므로 미관측 안내 표시 |

```sh
node tools/qa_r41_browser.mjs /tmp/idle-ops-r41-screenshots
node --test tests/js/eternal_core_scene.test.mjs
```

브라우저 재현에는 Playwright가 필요하다. `CHROME_BIN`으로 로컬 Chrome을
지정할 수 있다. 운영 환경은 변경하지 않았다.

- [PC 1440×900](screenshots/r4.1/desktop-1440.png)
- [모바일 세로 320×740](screenshots/r4.1/mobile-320.png)
- [모바일 세로 390×844](screenshots/r4.1/mobile-390.png)
- [모바일 390×844 Bottom Sheet](screenshots/r4.1/mobile-390-sheet.png)
- [모바일 가로 844×390](screenshots/r4.1/mobile-390-landscape.png)
