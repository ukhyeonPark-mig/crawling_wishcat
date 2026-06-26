# -*- coding: utf-8 -*-
"""
위시켓 프로젝트 데이터 분석 스크립트
산출물: output/01~04 PNG 차트 + output/report.md
"""

import json
import os
import re
from collections import Counter, defaultdict

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.ticker as mticker
import numpy as np
import pandas as pd

# ── 한글 폰트 설정 ────────────────────────────────────────────────────────────
plt.rcParams["font.family"] = "Malgun Gothic"
plt.rcParams["axes.unicode_minus"] = False

# ── 경로 설정 ─────────────────────────────────────────────────────────────────
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_PATH = os.path.join(BASE_DIR, "data", "projects.json")
OUT_DIR = os.path.join(BASE_DIR, "output")
os.makedirs(OUT_DIR, exist_ok=True)

# ── 데이터 로드 ───────────────────────────────────────────────────────────────
with open(DATA_PATH, encoding="utf-8") as f:
    raw = json.load(f)

df = pd.DataFrame(raw)
N_TOTAL = len(df)

df["budget_won"] = pd.to_numeric(df["budget_won"], errors="coerce")
df["term_days"] = pd.to_numeric(df["term_days"], errors="coerce")

print(f"[데이터 로드] 총 {N_TOTAL}건 / 예산 유효: {df['budget_won'].notna().sum()}건 / 기간 유효: {df['term_days'].notna().sum()}건")

# ══════════════════════════════════════════════════════════════════════════════
# 1. 기술 분석
# ══════════════════════════════════════════════════════════════════════════════
print("\n[1] 기술 분석 시작...")

all_skills = []
for skills in df["skills"].dropna():
    if isinstance(skills, list):
        all_skills.extend([s.strip() for s in skills if s.strip()])

skill_counter = Counter(all_skills)
top10_skills = skill_counter.most_common(10)
skill_names, skill_counts = zip(*top10_skills)

fig, ax = plt.subplots(figsize=(10, 6))
colors = plt.cm.tab10(np.linspace(0, 1, 10))
bars = ax.barh(list(skill_names)[::-1], list(skill_counts)[::-1], color=colors[::-1])
ax.set_xlabel("등록 건수", fontsize=12)
ax.set_title("기술 스택 Top 10 (전체 프로젝트)", fontsize=14, fontweight="bold")
for bar, cnt in zip(bars, list(skill_counts)[::-1]):
    ax.text(bar.get_width() + 1, bar.get_y() + bar.get_height() / 2,
            f"{cnt}건", va="center", fontsize=10)
ax.set_xlim(0, max(skill_counts) * 1.15)
plt.tight_layout()
plt.savefig(os.path.join(OUT_DIR, "01_top_skills.png"), dpi=150)
plt.close()
print("  -> 01_top_skills.png 저장")

# 1-B. 예산 1,000만~3,000만 원 구간 프론트/백엔드 조합
FRONTEND_TAGS = {
    "React", "Vue.js", "Vue", "Angular", "Next.js", "Nuxt.js", "Svelte",
    "Flutter", "React Native", "HTML/CSS", "HTML", "CSS", "Tailwind",
    "TypeScript", "JavaScript", "jQuery", "Ionic", "Expo"
}
BACKEND_TAGS = {
    "Node.js", "Django", "FastAPI", "Flask", "Spring", "Spring Boot",
    "Laravel", "PHP", "Ruby on Rails", "Express", "NestJS", "ASP.NET",
    "Go", "Golang", "Java", "Kotlin", "Python", "Ruby", "Rust",
    "C#", ".NET", "GraphQL", "REST API"
}

mid_df = df[(df["budget_won"] >= 10_000_000) & (df["budget_won"] <= 30_000_000)].copy()

def extract_fe_be(skills_list):
    fe, be = [], []
    for s in (skills_list or []):
        s = s.strip()
        if s in FRONTEND_TAGS:
            fe.append(s)
        if s in BACKEND_TAGS:
            be.append(s)
    return fe, be

combo_counter = Counter()
for _, row in mid_df.iterrows():
    skills = row["skills"] if isinstance(row["skills"], list) else []
    fe_list, be_list = extract_fe_be(skills)
    for fe in (fe_list or ["(없음)"]):
        for be in (be_list or ["(없음)"]):
            combo_counter[(fe, be)] += 1

top_combos = combo_counter.most_common(15)
combo_labels = [f"{fe}+{be}" for (fe, be), _ in top_combos]
combo_counts = [cnt for _, cnt in top_combos]

fig, ax = plt.subplots(figsize=(11, 7))
colors2 = plt.cm.Paired(np.linspace(0, 1, len(combo_labels)))
bars2 = ax.barh(combo_labels[::-1], combo_counts[::-1], color=colors2)
ax.set_xlabel("등록 건수", fontsize=12)
ax.set_title(f"예산 1,000만~3,000만 원 구간 프론트+백엔드 조합 Top 15\n(N={len(mid_df)}건)", fontsize=13, fontweight="bold")
for bar, cnt in zip(bars2, combo_counts[::-1]):
    ax.text(bar.get_width() + 0.1, bar.get_y() + bar.get_height() / 2,
            f"{cnt}건", va="center", fontsize=9)
ax.set_xlim(0, max(combo_counts) * 1.2)
plt.tight_layout()
plt.savefig(os.path.join(OUT_DIR, "01b_fe_be_combo.png"), dpi=150)
plt.close()
print("  -> 01b_fe_be_combo.png 저장")

# ══════════════════════════════════════════════════════════════════════════════
# 2. 도메인 분류
# ══════════════════════════════════════════════════════════════════════════════
print("\n[2] 도메인 분석 시작...")

DOMAIN_KEYWORDS = {
    "매칭/중개 플랫폼": ["매칭", "중개", "marketplace", "마켓플레이스", "플랫폼", "연결",
                     "구인", "구직", "프리랜서", "파트너", "알선"],
    "예약/일정 관리":   ["예약", "booking", "reservation", "일정", "스케줄", "캘린더",
                     "appointment", "시간표"],
    "커머스/쇼핑":      ["커머스", "쇼핑", "e-commerce", "shop", "스토어", "상점",
                     "카트", "장바구니", "쿠폰", "배송", "주문", "재고"],
    "대시보드/관리자":  ["대시보드", "dashboard", "어드민", "admin", "관리자",
                     "백오피스", "back office", "CRM", "ERP", "모니터링"],
    "AI/ML 서비스":    ["ai", "인공지능", "머신러닝", "machine learning", "딥러닝",
                     "챗봇", "chatbot", "gpt", "llm", "추천 시스템"],
    "IoT/임베디드":    ["iot", "임베디드", "embedded", "센서", "firmware", "하드웨어",
                     "ble", "블루투스", "arduino", "raspberry"],
    "모바일 앱":       ["앱 개발", "모바일 앱", "ios 앱", "android 앱", "앱을 개발",
                     "앱 서비스", "모바일 서비스"],
    "사내 업무 시스템":  ["사내", "그룹웨어", "업무 관리", "인사 관리", "hr", "근태",
                     "원가", "재무 관리", "공급망"],
    "콘텐츠/커뮤니티":  ["커뮤니티", "community", "게시판", "sns", "소셜 네트워크",
                     "콘텐츠", "블로그", "뉴스", "스트리밍"],
    "의료/헬스케어":    ["의료", "헬스케어", "병원", "환자", "진료", "처방", "EMR",
                     "건강 관리", "medical", "wellness"],
    "부동산/공간 관리":  ["부동산", "임대", "매물", "숙박", "호텔", "인테리어", "공유 오피스"],
    "교육/학습":       ["교육 플랫폼", "e-learning", "학습 관리", "강의", "학원", "lms",
                     "튜터링", "온라인 교육"],
    "물류/배달":       ["물류", "배달", "배송 관리", "logistics", "운송", "퀵"],
    "금융/핀테크":      ["금융", "fintech", "결제 시스템", "송금", "투자", "보험", "대출", "정산"],
}

def classify_domain(row):
    text = " ".join(filter(None, [
        str(row.get("title", "") or ""),
        str(row.get("body", "") or ""),
        str(row.get("field", "") or ""),
        str(row.get("subfield", "") or ""),
    ])).lower()
    scores = {}
    for domain, kws in DOMAIN_KEYWORDS.items():
        score = sum(1 for kw in kws if kw.lower() in text)
        if score:
            scores[domain] = score
    if scores:
        return max(scores, key=scores.get)
    return "기타"

df["domain"] = df.apply(classify_domain, axis=1)
domain_counts = df["domain"].value_counts()

fig, ax = plt.subplots(figsize=(11, 7))
domain_colors = plt.cm.Set3(np.linspace(0, 1, len(domain_counts)))
bars3 = ax.barh(list(domain_counts.index)[::-1], list(domain_counts.values)[::-1], color=domain_colors)
ax.set_xlabel("등록 건수", fontsize=12)
ax.set_title(f"도메인별 프로젝트 등록 건수 (N={N_TOTAL}건)", fontsize=14, fontweight="bold")
for bar, cnt in zip(bars3, list(domain_counts.values)[::-1]):
    ax.text(bar.get_width() + 1, bar.get_y() + bar.get_height() / 2,
            f"{cnt}건", va="center", fontsize=9)
ax.set_xlim(0, domain_counts.max() * 1.15)
plt.tight_layout()
plt.savefig(os.path.join(OUT_DIR, "02_domain_rank.png"), dpi=150)
plt.close()
print("  -> 02_domain_rank.png 저장")

# ══════════════════════════════════════════════════════════════════════════════
# 3. 교차 분석
# ══════════════════════════════════════════════════════════════════════════════
print("\n[3] 교차 분석 시작...")

BUDGET_CAP = 500_000_000

domain_stats = (
    df[df["budget_won"] <= BUDGET_CAP]
    .groupby("domain")
    .agg(
        avg_budget=("budget_won", "mean"),
        avg_term=("term_days", "mean"),
        count=("id", "count"),
    )
    .dropna(subset=["avg_budget", "avg_term"])
    .reset_index()
)
domain_stats = domain_stats[domain_stats["count"] >= 5]
domain_stats["daily_rate"] = domain_stats["avg_budget"] / domain_stats["avg_term"]
domain_stats = domain_stats.sort_values("daily_rate", ascending=False).reset_index(drop=True)

fig, axes = plt.subplots(1, 2, figsize=(16, 7))

ax_b = axes[0]
sorted_b = domain_stats.sort_values("avg_budget")
colors_b = plt.cm.Blues(np.linspace(0.4, 0.9, len(sorted_b)))
bars_b = ax_b.barh(sorted_b["domain"], sorted_b["avg_budget"] / 1e4, color=colors_b)
ax_b.set_xlabel("평균 예산 (만 원)", fontsize=11)
ax_b.set_title("도메인별 평균 예산", fontsize=12, fontweight="bold")
for bar, val in zip(bars_b, sorted_b["avg_budget"]):
    ax_b.text(bar.get_width() + 10, bar.get_y() + bar.get_height() / 2,
              f"{val/1e4:.0f}만", va="center", fontsize=8)

ax_d = axes[1]
sc = ax_d.scatter(
    domain_stats["avg_term"],
    domain_stats["avg_budget"] / 1e4,
    s=domain_stats["count"] * 8,
    c=domain_stats["daily_rate"],
    cmap="RdYlGn",
    alpha=0.8,
    edgecolors="gray",
    linewidths=0.5,
)
for _, row in domain_stats.iterrows():
    ax_d.annotate(
        row["domain"],
        (row["avg_term"], row["avg_budget"] / 1e4),
        textcoords="offset points", xytext=(5, 3),
        fontsize=8,
    )
plt.colorbar(sc, ax=ax_d, label="일 단가 (원/일)")
ax_d.set_xlabel("평균 기간 (일)", fontsize=11)
ax_d.set_ylabel("평균 예산 (만 원)", fontsize=11)
ax_d.set_title("도메인별 기간 vs 예산\n(버블 크기=건수, 색=일 단가)", fontsize=11, fontweight="bold")

plt.suptitle("도메인별 예산·기간 교차 분석", fontsize=14, fontweight="bold")
plt.tight_layout()
plt.savefig(os.path.join(OUT_DIR, "03_domain_budget_term.png"), dpi=150, bbox_inches="tight")
plt.close()
print("  -> 03_domain_budget_term.png 저장")

# ══════════════════════════════════════════════════════════════════════════════
# 4. 기능 분석: 연동 트렌드
# ══════════════════════════════════════════════════════════════════════════════
print("\n[4] 기능 분석 시작...")

INTEGRATION_PATTERNS = {
    "결제 연동":       r"결제|pg|payment|페이|pay|카드|간편결제|이니시스|kcp|토스페이|카카오페이|네이버페이",
    "외부 API 연동":   r"api\s*연동|openapi|rest\s*api|webhook|외부\s*연동|third.party",
    "소셜 로그인":     r"소셜\s*로그인|oauth|카카오\s*로그인|네이버\s*로그인|구글\s*로그인|애플\s*로그인",
    "지도/위치":       r"지도|map|kakao\s*map|google\s*map|naver\s*map|gps|위치|좌표",
    "알림/메시지":     r"알림|푸시|push|fcm|sms|문자|카카오\s*알림|알림톡|이메일",
    "배치/스케줄링":    r"배치|batch|스케줄|cron|주기적|자동화",
    "AI/GPT 연동":    r"gpt|chatgpt|openai|llm|ai\s*연동|생성형\s*ai|claude|gemini",
    "클라우드/인프라":  r"aws|azure|gcp|cloud|서버리스|lambda|ec2|s3|cdn|docker|kubernetes",
    "공공데이터":      r"공공\s*api|공공데이터|행정|open\s*data|vworld|sgis",
    "ERP/회계 연동":   r"erp|sap|더존|세금계산서|edi|전자세금|회계\s*연동",
}

sentence_splitter = re.compile(r"[.。\n]+")
trend_counts = Counter()
trend_examples = defaultdict(list)

for _, row in df.iterrows():
    text = " ".join(filter(None, [
        str(row.get("title", "") or ""),
        str(row.get("body", "") or ""),
    ]))
    sentences = sentence_splitter.split(text)
    for sent in sentences:
        sent_lower = sent.lower().strip()
        if not sent_lower:
            continue
        for category, pattern in INTEGRATION_PATTERNS.items():
            if re.search(pattern, sent_lower, re.IGNORECASE):
                trend_counts[category] += 1
                if len(trend_examples[category]) < 3:
                    snippet = sent.strip()[:80]
                    if snippet not in trend_examples[category]:
                        trend_examples[category].append(snippet)

trend_items = trend_counts.most_common()
trend_cats = [c for c, _ in trend_items]
trend_vals = [v for _, v in trend_items]

fig, ax = plt.subplots(figsize=(11, 7))
trend_colors = plt.cm.Oranges(np.linspace(0.4, 0.9, len(trend_cats)))
bars4 = ax.barh(trend_cats[::-1], trend_vals[::-1], color=trend_colors[::-1])
ax.set_xlabel("언급 건수 (프로젝트 수)", fontsize=12)
ax.set_title("고객사 공통 외부 모듈 연동 요구 트렌드", fontsize=14, fontweight="bold")
for bar, cnt in zip(bars4, trend_vals[::-1]):
    ax.text(bar.get_width() + 1, bar.get_y() + bar.get_height() / 2,
            f"{cnt}건", va="center", fontsize=10)
ax.set_xlim(0, max(trend_vals) * 1.18)
plt.tight_layout()
plt.savefig(os.path.join(OUT_DIR, "04_integration_trend.png"), dpi=150)
plt.close()
print("  -> 04_integration_trend.png 저장")

# ══════════════════════════════════════════════════════════════════════════════
# 5. 최적 스펙 도출
# ══════════════════════════════════════════════════════════════════════════════
print("\n[5] 최적 스펙 도출...")

domain_stats["score"] = (
    (domain_stats["daily_rate"] / domain_stats["daily_rate"].max()) * 0.5
    + (domain_stats["count"] / domain_stats["count"].max()) * 0.5
)
best_row = domain_stats.sort_values("score", ascending=False).iloc[0]
best_domain = best_row["domain"]
best_budget = best_row["avg_budget"]
best_term = best_row["avg_term"]
best_daily = best_row["daily_rate"]
best_count = best_row["count"]

domain_df = df[df["domain"] == best_domain]
domain_skills = []
for skills in domain_df["skills"].dropna():
    if isinstance(skills, list):
        domain_skills.extend([s.strip() for s in skills if s.strip()])
top_domain_skills = [s for s, _ in Counter(domain_skills).most_common(8)]

mid_domain_df = domain_df[
    (domain_df["budget_won"] >= 10_000_000) & (domain_df["budget_won"] <= 30_000_000)
]
mid_domain_combo = Counter()
for _, row in mid_domain_df.iterrows():
    skills = row["skills"] if isinstance(row["skills"], list) else []
    fe_list, be_list = extract_fe_be(skills)
    for fe in (fe_list or ["(미확인)"]):
        for be in (be_list or ["(미확인)"]):
            mid_domain_combo[(fe, be)] += 1

# (미확인) 제외하고 실제 기술 조합만 필터링
real_combos = [(pair, cnt) for pair, cnt in mid_domain_combo.most_common()
               if "(미확인)" not in pair[0] and "(미확인)" not in pair[1]]
if not real_combos:
    # 도메인 내 실제 조합이 없으면 전체 1000~3000만 구간 Top 조합으로 fallback
    global_real = [(pair, cnt) for pair, cnt in combo_counter.most_common()
                   if "(없음)" not in pair[0] and "(없음)" not in pair[1]]
    best_combo_str = f"{global_real[0][0][0]} + {global_real[0][0][1]}" if global_real else "React + Node.js"
else:
    best_combo_str = f"{real_combos[0][0][0]} + {real_combos[0][0][1]}"

domain_trend = Counter()
for _, row in domain_df.iterrows():
    text = " ".join(filter(None, [str(row.get("title", "") or ""), str(row.get("body", "") or "")]))
    for cat, pattern in INTEGRATION_PATTERNS.items():
        if re.search(pattern, text.lower(), re.IGNORECASE):
            domain_trend[cat] += 1
top3_integrations = [c for c, _ in domain_trend.most_common(3)]

# ══════════════════════════════════════════════════════════════════════════════
# 6. report.md 생성
# ══════════════════════════════════════════════════════════════════════════════
print("\n[6] report.md 생성...")

stats_table_rows = []
for _, r in domain_stats.sort_values("count", ascending=False).iterrows():
    stats_table_rows.append(
        f"| {r['domain']} | {int(r['count'])} | {r['avg_budget']/1e4:.0f}만 원 | {r['avg_term']:.0f}일 | {r['daily_rate']/1e4:.1f}만 원/일 |"
    )

trend_rows = []
for cat, cnt in trend_counts.most_common():
    examples = " / ".join(trend_examples[cat][:2])
    trend_rows.append(f"| {cat} | {cnt} | {examples[:80]} |")

report = f"""# 위시켓 프로젝트 데이터 분석 리포트

> **분석 기준일**: 2026-06-25
> **표본 수(N)**: 전체 {N_TOTAL}건 (예산 유효 {int(df['budget_won'].notna().sum())}건 / 기간 유효 {int(df['term_days'].notna().sum())}건)

---

## 1. 기술 분석

### 1-A. 전체 프로젝트 기술 스택 Top 10

![기술 스택 Top 10](01_top_skills.png)

| 순위 | 기술 | 등록 건수 |
|------|------|-----------|
""" + "\n".join([f"| {i+1} | {s} | {c}건 |" for i, (s, c) in enumerate(top10_skills)]) + f"""

### 1-B. 예산 1,000만~3,000만 원 구간 프론트+백엔드 조합 Top 15

*(해당 구간 N={len(mid_df)}건)*

![프론트+백엔드 조합](01b_fe_be_combo.png)

| 순위 | 조합 | 건수 |
|------|------|------|
""" + "\n".join([f"| {i+1} | {fe}+{be} | {c}건 |" for i, ((fe, be), c) in enumerate(top_combos[:10])]) + f"""

---

## 2. 도메인 분석

![도메인별 등록 건수](02_domain_rank.png)

| 도메인 | 건수 | 비율 |
|--------|------|------|
""" + "\n".join([f"| {d} | {c}건 | {c/N_TOTAL*100:.1f}% |" for d, c in domain_counts.items()]) + f"""

---

## 3. 교차 분석: 도메인별 예산 × 기간 × 단가 매력도

*(이상치 제거 기준: 예산 5억 초과 제외 / 표본 5건 이상 도메인만 포함)*

![도메인별 예산·기간 교차 분석](03_domain_budget_term.png)

| 도메인 | 건수 | 평균 예산 | 평균 기간 | 일 단가 |
|--------|------|-----------|-----------|---------|
""" + "\n".join(stats_table_rows) + f"""

> **일 단가(만 원/일) = 평균 예산 ÷ 평균 기간** — 공수 대비 단가 효율 지표

---

## 4. 기능 분석: 외부 모듈 연동 트렌드

![연동 요구 트렌드](04_integration_trend.png)

| 연동 카테고리 | 언급 건수 | 대표 문장 예시 |
|--------------|-----------|----------------|
""" + "\n".join(trend_rows) + f"""

---

## 5. 다음 데모 프로젝트 스펙 제안서

### 추천 도메인: **{best_domain}**

> 종합 점수(일 단가 50% + 시장 규모 50%) 기준 최우선 추천 도메인
>
> - 시장 규모: **{int(best_count)}건** (위시켓 내 수요 검증)
> - 평균 예산: **{best_budget/1e4:.0f}만 원**
> - 평균 기간: **{best_term:.0f}일**
> - 일 단가: **{best_daily/1e4:.1f}만 원/일**

---

### 스펙 제안서

| 항목 | 세부 내용 |
|------|-----------|
| **추천 도메인** | {best_domain} |
| **타깃 예산대** | 1,500만 ~ 3,000만 원 |
| **예상 기간** | {int(best_term)}일 ({int(best_term)//30}개월) |
| **추천 기술 스택** | {', '.join(top_domain_skills[:6])} |
| **최빈 프론트+백 조합** | {best_combo_str} |
| **필수 외부 연동** | {', '.join(top3_integrations)} |

### 핵심 기능 구성 (MVP 기준)

1. **회원/인증**: 소셜 로그인(카카오·네이버·구글) + JWT 기반 권한 관리
2. **핵심 도메인 기능**: {best_domain} 특화 CRUD + 상태 관리 워크플로우
3. **알림/메시지**: 카카오 알림톡 or FCM 푸시 + 이메일 발송
4. **결제**: PG 연동(토스페이 or 카카오페이) + 정산 내역 관리
5. **관리자 대시보드**: 통계 차트(Chart.js/Recharts) + 회원·콘텐츠 관리
6. **인프라**: AWS (EC2/RDS/S3/CloudFront) + CI/CD (GitHub Actions)

### 예상 공수 (4인 기준)

| 역할 | 인원 | 공수(M/M) |
|------|------|-----------|
| 프론트엔드 (React/Next.js) | 1명 | 1.5 M/M |
| 백엔드 (Node.js or Spring) | 1명 | 1.5 M/M |
| 기획/디자인 (Figma) | 1명 | 0.5 M/M |
| DevOps/QA | 0.5명 | 0.5 M/M |
| **합계** | **3.5명** | **4.0 M/M** |

### 데모 전략

- **세일즈 포인트**: "{best_domain}" 도메인은 위시켓 시장에서 수요가 검증된 영역으로, 데모 1개로 다수 잠재 고객 커버 가능
- **차별화 요소**: AI 연동(GPT 기반 자동 분류·추천) + 실시간 알림 + 관리자 대시보드 패키지 구성
- **레퍼런스 활용**: 데모 완성 후 위시켓·크몽 포트폴리오 등록으로 초기 수주 파이프라인 확보

---

*본 리포트는 위시켓 크롤링 데이터({N_TOTAL}건, 2026-06-25 기준) 자동 분석 결과입니다.*
"""

report_path = os.path.join(OUT_DIR, "report.md")
with open(report_path, "w", encoding="utf-8") as f:
    f.write(report)
print("  -> report.md 저장 완료")

# ══════════════════════════════════════════════════════════════════════════════
# 7. 콘솔 핵심 요약
# ══════════════════════════════════════════════════════════════════════════════
print("\n" + "=" * 60)
print("  [핵심 요약] 다음 데모 프로젝트 추천")
print("=" * 60)
print(f"  추천 도메인  : {best_domain}")
print(f"  근거 1       : 시장 규모 {int(best_count)}건 (위시켓 내 수요 검증된 도메인)")
print(f"  근거 2       : 일 단가 {best_daily/1e4:.1f}만 원/일 (공수 대비 단가 최상위)")
print(f"  근거 3       : 평균 예산 {best_budget/1e4:.0f}만 원/{best_term:.0f}일 (중소 SI 수임 가능 규모)")
print(f"  추천 스택    : {best_combo_str} + AWS")
print(f"  필수 연동    : {', '.join(top3_integrations)}")
print("=" * 60)
print("\n모든 산출물이 output/ 폴더에 저장되었습니다.")
