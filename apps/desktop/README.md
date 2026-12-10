# 교실 통역 데스크톱 앱 (Electron)

교사 PC(Windows)용 실시간 통역 자막 앱. 사용법은 [교사용 안내](../../docs/TEACHER_GUIDE.md), 설계는 [GEMINI_BYOK.md](../../docs/GEMINI_BYOK.md).

## 명령
```bash
npm ci              # 의존성 설치
npm run typecheck   # 타입 검사
npm test            # 단위 테스트 (vitest)
npm start           # 빌드 후 실행 (개발용)
npm run dist:win    # Windows 설치 파일 (release/*.exe) — Windows 에서 실행하거나 GitHub Actions 사용
```
Linux/macOS 에서는 NSIS 설치 파일을 만들 때 wine 이 필요하므로 `.github/workflows/build-windows.yml`(windows-latest)로 만든다.

## 새 버전 배포 (누구나 받을 수 있는 Release)
1. `package.json` 의 `version` 을 올린다 (예: `0.1.1`)
2. 기본 브랜치에 푸시한다 (또는 `v0.1.1` 태그를 올린다)
3. GitHub Actions 가 Windows 에서 설치판·설치 없는 판을 만들고, 그 버전의 Release(`v0.1.1`)가 없으면 새로 만들어 붙인다.
   파일 이름이 버전과 상관없이 같아서 `releases/latest/download/ClassroomInterpreter-Setup.exe` 링크가 항상 최신판을 가리킨다.

## 구조
```
src/
├── main/                    # Electron main 프로세스
│   ├── main.ts              # 창(컨트롤 패널·오버레이), IPC, app:// 프로토콜, 단축키
│   ├── pipeline.ts          # 구간 대기열 → Gemini(스트리밍) → (선택) Claude → 자막. 최대 2요청 동시, 밀리면 합침, 늦으면 다른 모델로 한 번 더(헤징)·오류 시 넘기기, 잡음·지어낸 글 거르기, 조용하다 말이 시작되면 연결 미리 열기
│   ├── live.ts              # (시험) Live 모드: 목표 언어별 Live 세션, 서버 글자를 말 한 덩이에 붙이기, 무응답이면 pipeline 으로 넘기기, 세션 교체
│   ├── model-pool.ts        # 모델 묶음: 잰 응답 속도로 가장 빠른 모델 고르기, 오류 시 잠시 쉼, 없어진 모델 빼기 (속도 기록 저장)
│   ├── quota.ts             # 무료 한도(모델별): 일일 사용량(태평양 시간 자정 초기화), 최근 60초 분당 한도, 429 대기, 429 의 실제 한도 배우기
│   ├── overlay-layout.ts    # 자막 창 위치 계산 (화면·9칸 위치·너비·높이)
│   ├── keystore.ts          # 교사 키를 safeStorage(DPAPI)로 암호화 저장
│   ├── settings.ts          # 설정 검증·저장
│   ├── providers/
│   │   ├── gemini.ts        # 오디오 → 받아쓰기·언어 판별·번역 (JSON 스키마 응답)
│   │   ├── gemini-live.ts   # Live API WebSocket (설정·소리 보내기·받아쓰기/번역 글자 받기·닫힌 이유 분류)
│   │   ├── claude.ts        # (선택) 문장 번역
│   │   ├── aihub.ts         # (선택) AI 허브 데이터셋 검색·상세 (X-API-KEY, 메타데이터만)
│   │   └── errors.ts        # 오류 분류 (분당/일일 한도, 키, 모델, 네트워크)
│   └── lan/server.ts        # 학생 PC 링크: HTTP + SSE, 토큰 주소, 읽기 전용
├── preload/preload.ts       # window.api (키는 화면으로 넘기지 않음)
├── renderer/
│   ├── audio/               # AudioWorklet 캡처 → 16kHz 다운샘플 → 말소리 판별(vad.ts: Silero VAD) + 목소리 크기 문턱 → 구간 묶기
│   ├── control/             # 교사용 컨트롤 패널
│   └── overlay/             # 투명·항상 위·클릭 통과 자막 창
├── student/                 # 학생 PC 화면 (LAN 서버가 제공)
└── shared/                  # 타입, 언어 목록, 지시문·응답 해석, 잡음·지어낸 글 거르기(filters.ts), 모델 후보 고르기(models.ts), Live 도움 함수(live.ts), WAV
```

## 동작 요약
- 마이크(자동 음량 조절 끔) → `capture-worklet` → `StreamingDownsampler`(16kHz) → `Segmenter`
  - 32ms(512샘플)마다 `SileroVad`(Silero VAD v6.3 을 순수 TypeScript 로 옮김, 가중치 `silero-vad-16k.bin`, MIT, onnxruntime 과 차이 < 1e-3)의 말소리 확률과
    크기 문턱 `min(−15, max(소음+10, −58, 주변 하위 20%+6, 기억한 목소리 − 감도별 10/15/22dB))` 을 함께 넘어야 말소리로 본다
  - 쉼에서 자른다: 빠르게(0.3초 쉼, 0.8초 이상, 최대 6초) / 보통(0.45초, 2초, 9초) / 절약(0.6초, 6초, 16초). 말소리가 0.35~0.5초보다 짧은 구간(기침·한 음절),
    크기 변화가 12dB 보다 작으면서 목소리보다 6dB 넘게 작거나 아직 목소리를 모르는 구간(여럿이 멀리서 떠드는 소리), 크기가 일정한 소음은 버린다
  - 목소리 크기는 말소리 0.6초 이상·크기 변화 18dB 이상인 구간에서 배워 마이크별로 저장한다(`micVoiceLevels`).
    마이크 시험·처음 설정(`calibrating`)은 그대로 배우고, 수업 중에는 이미 아는 목소리면 `doubtful` 이 아닌 구간에서만(한 번에 최대 6dB 올림),
    처음 듣는 목소리면 가까이서 한 말로 보일 때만 배운다: 크기 변화 24dB 이상, 또는 큰 소리 칸들의 LPC 16차 잔차 첨도(`residualKurtosis`) 중앙값 3.45 이상
    (가까운 목소리는 성대 펄스로 잔차가 뾰족하고, 멀리서 울린 말·여럿이 떠드는 소리는 가우스에 가까움)
  - `holdUntilVoice`: 교사 마이크인데 목소리를 아직 모르면, 목소리를 익힐 때까지 구간도 Live 소리도 보내지 않고 익힌 그 구간은 `doubtful` 로 보낸다.
    컨트롤 패널은 '선생님 목소리를 익히는 중'과 **익히지 않고 바로 자막 띄우기**(`releaseHold`)를 보여 주고, 처음 익힌 크기는 바로 저장한다
  - 구간과 함께 `SegmentInfo`(말 번호, 말소리 길이, 쉼을 기다린 시간, `doubtful`)를 보내, 지연은 실제로 말이 끝난 때부터 잰다
  - `doubtful`: 교사 목소리를 아직 모르거나 그보다 8dB 넘게 작은 구간 (멀리서 들린 말·떠드는 소리일 수 있음)
  - 모델 파일을 못 읽으면 `PeriodicityDetector`(소리의 주기성)로 대신하고 화면에 알린다
- 모델: 키로 쓸 수 있는 Flash/Flash-Lite 를 최대 6개 묶고(`rankGeminiCandidates`), 요청마다 잰 시간으로 가장 빠른 것을 고른다(`ModelPool`). 첫 글자가 2.5~5초 안에 안 오면 다른 모델로 한 번 더 보내고(최근 요청의 25%까지), 10초 동안 아무것도 안 오면 끊고 넘긴다
- 구간 → IPC(`audio:segment`) → `Pipeline` → `GeminiClient.transcribe`(WAV inline + 지시문 + 직전 문맥 + 용어집, 생각 단계 최소: MINIMAL, 거부하는 모델은 LOW)
- 응답은 `generateContentStream` 으로 받아 `parsePartialJson` 으로 끊긴 JSON 을 읽고, 받아쓰기·번역이 나오는 대로 `final:false` 자막으로 먼저 보낸 뒤 `final:true` 로 확정
- 거르기(`shared/filters.ts`): 소리 표시(`[음악]` 등)는 지우고, 빈 글·추임새만 있는 글·영상 인사말과 자막 제작 문구(한·영·러·베·일·중)·말소리 길이보다 지나치게 긴 글·최근 자막의 되풀이는
  화면에 내보내지 않는다. 받는 중에 이미 보였으면 `removed:true` 로 지운다 (컨트롤 패널·자막 창·학생 링크 SSE `remove`)
- 응답 맨 앞의 `clear`: 모델이 '마이크 가까이서 또렷하게 말한 사람이 있는지'를 받아쓰기 전에 먼저 정한다. `doubtful` 구간인데 `clear:false` 면
  멀리서 떠드는 소리를 받아 지어낸 글로 보고 버린다 (받는 중에도 안 보여줌). 교사 목소리 크기로 들린 구간은 `clear` 와 상관없이 낸다
- 자막 속도: 남은 무료 사용량이 20% 아래(`saving`)면 한 단계 느리게(빠르게→보통→절약), 다 썼으면(`exhausted`) 절약. 밀린 구간 수로는 바꾸지 않는다
- 3초 넘게 요청이 없다가 말이 시작되면(`audio:speaking`) `models.get` 으로 연결을 미리 연다 (generateContent 가 아니라 무료 요청 수에 안 잡힘)
- 자막은 `seq`(말한 순서)로 정렬 — 동시 요청은 끝나는 순서가 바뀔 수 있음
- 교사 문장이 중간에서 끊기면(`complete:false`) 다음 구간 요청에 그 한국어를 넘겨, 문장 전체 번역으로 같은 자막(id)을 다시 쓴다
- 지시문: 교실 말투·언어별 호칭(STYLE_NOTES), 직역 금지, 앞 문장과 그 번역을 문맥으로
- 결과 → 컨트롤 패널·오버레이·학생 링크로 전달
- AI 허브: 컨트롤 패널 → IPC(`aihub:search`/`aihub:detail`) → `AihubClient`(`/mcp/dataSetList.do`, `/mcp/dataSetDetail.do`). 키는 main 프로세스에서만 쓰고, 데이터 파일은 받지 않는다
- 무료 한도: SDK 자동 재시도는 끄고(`retryOptions.attempts = 1`) 파이프라인이 429 의 `retryDelay` 를 보고 기다린다

### Live 모드 (시험, 기본 꺼짐)
- `Segmenter` 가 말하는 동안 0.1초씩 `stream.audio(말 번호, 소리)`, 쉼에서 `stream.end(말 번호)` 를 부른다. 길어서 강제로 자른 곳은 끝이 아니다.
  구간(`onSegment`)도 같은 말 번호로 그대로 보낸다
- IPC `audio:stream` / `audio:stream-end` → `LiveEngine` → 목표 언어마다 `connectLive`(실시간 번역 모델, `translationConfig`) 세션으로 보낸다
- 서버 글자(`inputTranscription`·`outputTranscription`)는 말한 순서대로 말 덩이에 붙인다. 서버가 차례를 마쳤거나(`generationComplete`/`turnComplete`)
  글자가 1.5초 멈췄거나, 그 세션 번역이 필요 없는 말(예: 한국어 세션에 교사 말)이면 다음 말로 넘어간다
- 말이 끝나고 다 받았거나 1.2초 조용하면 확정. 4초 안에 글자가 없거나 번역이 하나도 없으면 보관한 구간을 `pipeline.enqueue(…, 자리)` 로 넘겨
  같은 자막 자리(id·seq)에 쓴다. 1.5초 넘는 말을 연달아 3번 놓치거나 연결이 거절되면 그 수업은 기존 방식으로
- SDK 의 `live.connect` 는 서버가 설정을 거절하면 끝나지 않아서 `ws` 로 같은 메시지를 직접 주고받는다 (`test/live.test.ts` 의 가짜 Live 서버로 시험)
