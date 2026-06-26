# 위시켓 외주 프로젝트 크롤링 & 분석

위시켓 검색조건 `?d=A4FwvCCGDODWD6AjGBTAJgMmJA5isAzEA===` (디코딩 = `pt=task_based` = **외주/도급 전체 프로젝트**, 약 **49,000+건**)의
모든 페이지를 크롤링하고, **Claude Code(`claude` CLI)를 직접 연결**해 분석 리포트를 생성합니다. (별도 AI API 키 사용 안 함)

## 구성

| 파일 | 역할 |
|------|------|
| `server.mjs` | **웹 대시보드**(수집 현황·실행·보고서 시각화) — 의존성 없음 |
| `crawler.mjs` | 리스트 JSON + 상세 본문 크롤러 (중단·재개 가능) |
| `prompt.md` | 분석 프롬프트(요청 원문 + 실행 규칙) |
| `analyze.mjs` | `claude` CLI를 헤드리스로 호출해 분석을 수행 |
| `data/` | 수집 결과 (`projects.jsonl` 누적 / `projects.json` / `projects.csv`) |
| `output/` | 분석 산출물 (`report.md` + 차트 PNG) |

## 🖥️ 웹 대시보드 (가장 쉬운 사용법)

```bash
node server.mjs
# → 브라우저에서 http://localhost:5173 접속
```

한 페이지에서 모두 가능합니다:
- **① 수집 현황**: 진행바 + 수집 건수/전체/진행률, 실행 표시등(녹색=동작중)
- 버튼으로 **배치 수집(200건) / 전체 연속 수집 / 중지**
- **② 분석 실행**: 모델 선택 후 *분석 시작* → Claude Code가 차트+리포트 생성(로딩 표시)
- **③ 실시간 로그**: 크롤러·분석 출력 라이브 스트리밍(SSE)
- **④ 분석 보고서**: `report.md`를 표·차트로 렌더링(📄 리포트 / 🖼️ 차트 탭). 분석이 끝나면 자동 갱신.

> CLI로 직접 돌리고 싶으면 아래 1)·2) 명령을 사용하세요(대시보드 없이도 동일하게 동작).

## 사전 준비 (이미 완료된 항목)

- Node.js (크롤러/커넥터 런타임) — `npm install` 로 `lz-string`, `cheerio` 설치
- Python 3.12 + `pandas`, `matplotlib` (차트 생성용)
- `claude` CLI 로그인 상태

```bash
npm install     # 최초 1회
```

## 1) 크롤링

```bash
# 기본: 한 배치(200건) 수집 후 종료. 다시 실행하면 이어서 진행(재개)
node crawler.mjs

# 전체(49,000+건)를 끝까지 연속 수집 (배치 사이 자동 휴식)
node crawler.mjs --continuous

# 옵션
node crawler.mjs --continuous --concurrency=8   # 더 빠르게(동시 8)
node crawler.mjs --continuous --slow            # 안전 모드(동시 1 + 느린 지연)
node crawler.mjs --batch=200      # 한 실행당 수집 건수
node crawler.mjs --max-pages=5    # 디버그: N페이지만
node crawler.mjs --no-detail      # 상세 본문 생략(빠름)
node crawler.mjs --reset          # 진행 상태 초기화(데이터 파일은 유지)
```

- **재개**: 진행 상태는 `data/state.json`, 수집분은 `data/projects.jsonl` 에 저장됩니다.
  중간에 끊겨도 다시 실행하면 이미 받은 `id`는 건너뛰고 다음 페이지부터 이어집니다.
- 매 실행 종료 시 `projects.json` / `projects.csv`(Excel용 BOM 포함)로 통합 저장됩니다.

### 🧹 중복 없는 저장 (중지해도 안전)

- 원본 누적 파일 `projects.jsonl` 은 **append-only + id 중복 방지**입니다.
  크롤러 시작 시 기존 `id`를 모두 `seen`으로 로드하고, 저장 직후 `seen`에 추가하므로
  같은 프로젝트가 두 번 저장되지 않습니다(재실행·재개 시에도 동일).
- 분석이 읽는 `projects.json` 은 **항상 `projects.jsonl`에서 `id` 기준 중복 제거(dedup)** 하여 재생성됩니다
  (`lib/consolidate.mjs`). 같은 id가 여러 번이면 가장 최신 레코드를 채택합니다.
- 이 통합(dedup)이 실행되는 시점:
  1. **크롤링이 끝날 때마다** (정상 종료 / 대시보드 중지 / 오류 — 무관)
  2. **분석 시작 직전** (`analyze.mjs` 가 먼저 dedup 후 Claude Code 호출)
  3. 대시보드 **데이터 통합(중복제거)** 버튼 또는 `node crawler.mjs --consolidate` 수동 실행
- 결과적으로 **언제 중지하든, 그 시점까지 모은 데이터가 중복 없이 분석 컨텍스트에 들어갑니다.**

### ⏱️ 지연 시간 권장값 (차단 방지)

`crawler.mjs` 상단 `CFG` 에 설정되어 있습니다.

| 항목 | 값 | 이유 |
|------|----|------|
| 상세 동시 요청 | **5 (병렬)** `--concurrency=N` | 속도 핵심. 상세페이지를 한 번에 5개씩 받음 |
| 요청 간 지연 | **0.4 ~ 1.0초 무작위(지터)** | 동시성과 합쳐 빠르게 |
| 배치(200건) 사이 휴식 | **20초** (`--continuous`) | 버스트 부하 완화 |
| 차단 감지(429/403/503·챌린지·비JSON) | **`Retry-After` 우선, 없으면 점증(30초→1→2분, 상한 5분)** | 서버가 알려주면 그대로, 아니면 짧게 시작해 점점 늘림 |
| 차단 시 동작 | **중단하지 않고 대기 후 무한 재시도(자동 회복)** | 멈추지 않음. `CFG.stopOnBlock=true`로 바꾸면 옛 동작(N회 후 중단) |
| 적응형 속도 | 차단 잦으면 **자동으로 느려지고**, 안정되면 다시 빨라짐 | `속도배수 Nx` 로그로 표시 |

> **속도 ↔ 차단 트레이드오프**: 더 빠르게는 `--concurrency=8` 처럼 올리거나 `reqDelayMin/Max`를 낮추세요.
> 차단이 늘면 크롤러가 스스로 느려지며(적응형) **멈추지 않고 계속**합니다. 아주 안전하게 가려면 `node crawler.mjs --continuous --slow`
> (동시성 1 + 1.5~3초 지연). 측정: 3페이지(상세 30건) 기준 옛 순차 ~137초 → 동시성 5에서 **~9초(약 15배)**.

> 권장: **연속 수집은 시간당 1,000~1,500요청 수준**으로 유지됩니다.
> 한 프로젝트당 요청 2회(리스트 1/10 + 상세 1) → 200건 배치 ≈ 약 220요청 ≈ 8~10분.
> 전체 49,000+건은 누적 수십 시간 분량이므로, 야간에 `--continuous`로 돌리거나
> 평소엔 배치 단위(`node crawler.mjs`)로 나눠 받는 것을 권장합니다.
> 더 보수적으로 가려면 `reqDelayMin/Max`를 3000~6000으로, `batchPauseMs`를 180000으로 올리세요.

## 2) 분석 (Claude Code 직접 연결)

```bash
node analyze.mjs                 # data/projects.json 분석
node analyze.mjs --model=opus    # 모델 선택(opus/sonnet/haiku)
node analyze.mjs --data=data/projects.json
```

`analyze.mjs` 는 `prompt.md` 를 stdin으로 `claude -p` 에 전달합니다.
Claude Code가 `analysis.py` 를 작성·실행하여 아래를 생성합니다:

- `output/report.md` — 4대 분석(기술/도메인/교차/기능) 표 + **다음 데모 프로젝트 스펙 제안서**
- `output/01_top_skills.png` … 차트 이미지(한글 폰트 `Malgun Gothic`)

> 분석은 수집이 부분 완료된 상태에서도 동작합니다(표본 수 N을 리포트 상단에 명시).
> 데이터를 더 모은 뒤 `node analyze.mjs` 를 다시 돌리면 최신 데이터로 갱신됩니다.

## 데이터 스키마 (`projects.json`)

```jsonc
{
  "id": "156290",
  "title": "[주3일 상주] 웹 대시보드 UI/UX 개선 및 AI 기능 연동",
  "url": "https://www.wishket.com/project/156290/",
  "budget_won": 15000000,        // 정수(원), 협의 후 결정이면 null
  "budget_raw": "15,000,000원",
  "term_days": 90,               // 정수(일), 미상이면 null
  "term_raw": "90일",
  "category": "개발",            // 개발/디자인/기획
  "field": "웹",                 // 분야
  "subfield": "기타(IT 서비스 구축)",
  "skills": ["JavaScript"],      // 리스트 카드의 기술 칩(미등록 시 빈 배열)
  "location": "서울특별시 강남구",
  "reg_date": "2026.06.22",
  "applicants": 17,
  "body_gated": true,            // 본문 전체는 로그인 필요(미리보기만 수집)
  "body": "[프로젝트 배경 및 목표] ...",  // 비로그인 노출분 미리보기
  "page": 1,
  "crawled_at": "2026-06-25T..."
}
```

## 참고/한계

- 위시켓 상세 **본문 전체와 모집요건은 로그인 시에만** 노출됩니다. 본 크롤러는 비로그인 **미리보기 본문**만 수집합니다(도메인/기능 키워드 분석에는 충분).
- 기술스택은 프로젝트가 등록한 경우만 존재합니다(미등록 다수 → 본문 키워드 분석 병행 권장).
- 사이트 구조 변경 시 `crawler.mjs` 의 셀렉터(`parseListPage`/`parseDetailBody`) 조정이 필요할 수 있습니다.
- 크롤링은 사이트 이용약관/robots 정책을 확인하고 책임 범위 내에서 사용하세요.

### 차단 판정 & 동시 실행 (중요)

- **차단 판정은 본문 키워드가 아니라 구조적 신호로만** 합니다: HTTP 403/429/503,
  Cloudflare 챌린지 페이지 마커, JSON 엔드포인트의 비-JSON 응답.
  (과거 프로젝트 본문에 *"reCAPTCHA 연동", "비정상 접근 차단"* 같은 단어가 있으면 정상 200 페이지를
  차단으로 오인해 멈추던 버그가 있었습니다 → 수정됨.)
  만약 **"⚠️ 차단/제한 (status=200 …)"** 처럼 200인데 차단으로 잡히면 거의 오탐이니,
  로그의 `challenge-page`/`non-json` 사유와 해당 URL을 확인하세요.
- **동시 실행 방지**: 크롤러는 `data/crawler.lock` 으로 한 번에 한 프로세스만 돌게 합니다.
  대시보드에서 돌리는 중에 CLI로 또 돌리면(또는 두 번 클릭) **중복 수집 + 요청 2배(차단 위험)** 가 생기므로,
  두 번째 실행은 자동 거부됩니다(exit 2). 비정상 종료로 락이 남으면 `data/crawler.lock` 을 지우세요.
