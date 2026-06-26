// filter_matching.mjs — projects.json에서 '양면 서비스 매칭/중개 플랫폼' 부류만 추출
//
// 기준(정확도 우선):
//   1순위) 위시켓 공식 세부분야(subfield)가 '중개ㆍ매칭 플랫폼' 인 것   ← 가장 신뢰도 높음
//   2순위) 제목에 명확한 마켓플레이스/중개 신호가 있는 것(공식분류 누락 보완)
//
// ※ 단순 '매칭' 단어(품번 매칭/GPS 좌표 매칭 등 기술적 의미)는 제외.
//   본문(body)만으로 잡지 않음(부수 등장 노이즈 방지).
//
// 출력: data/matching_projects.json  (원본 필드 + match_basis)
//
// 사용:  node filter_matching.mjs
//        node filter_matching.mjs --title-only   # 공식분류 제외, 제목 신호만

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, 'data', 'projects.json');
const OUT = path.join(__dirname, 'data', 'matching_projects.json');
const TITLE_ONLY = process.argv.includes('--title-only');

// 위시켓 공식 세부분야: "중개ㆍ매칭 플랫폼", "… 외 1개/2개" 모두 포함
const isOfficialMatching = (r) => {
  const s = r.subfield || '';
  return s.includes('중개') && s.includes('매칭');
};

// 제목의 명확한 양면 매칭/중개 신호(품번 매칭 등 기술적 '매칭'은 배제)
const TITLE_RE = /매칭\s*(플랫폼|서비스|앱|시스템|사이트|솔루션)|중개|마켓\s*플레이스|marketplace|오픈마켓|구인\s*구직|구직자|일자리\s*매칭|인력\s*매칭|소개팅|데이팅|크라우드\s*소싱|펫시터|카풀|온디맨드|o2o|020|전문가\s*매칭|업체\s*매칭|기사\s*매칭|강사\s*매칭|튜터\s*매칭/i;
const titleSignal = (r) => TITLE_RE.test(r.title || '');

const all = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const picked = [];
for (const r of all) {
  const official = isOfficialMatching(r);
  const tHit = titleSignal(r);
  const basis = [];
  if (!TITLE_ONLY && official) basis.push('공식분류(중개ㆍ매칭 플랫폼)');
  if (tHit) basis.push('제목신호:' + (r.title.match(TITLE_RE) || [''])[0]);
  if (basis.length === 0) continue;
  picked.push({ ...r, match_basis: basis });
}

fs.writeFileSync(OUT, JSON.stringify(picked, null, 2));

// 요약
const officialN = all.filter(isOfficialMatching).length;
const byOfficial = picked.filter(p => p.match_basis.some(b => b.startsWith('공식'))).length;
const titleOnly = picked.filter(p => p.match_basis.every(b => b.startsWith('제목'))).length;
const wb = picked.filter(p => p.budget_won);
const avgB = wb.length ? Math.round(wb.reduce((s, p) => s + p.budget_won, 0) / wb.length) : 0;
const wt = picked.filter(p => p.term_days);
const avgT = wt.length ? Math.round(wt.reduce((s, p) => s + p.term_days, 0) / wt.length) : 0;
console.log(`전체 ${all.length}건`);
console.log(`  · 위시켓 공식 '중개ㆍ매칭 플랫폼' 분류: ${officialN}건`);
console.log(`→ 최종 추출: ${picked.length}건  (공식분류 ${byOfficial} + 제목신호만 ${titleOnly})`);
console.log(`   평균 예산(${wb.length}건): ${avgB.toLocaleString()}원 · 평균 기간(${wt.length}건): ${avgT}일`);
console.log(`   저장: data/matching_projects.json`);
console.log('\n[샘플 15건]');
picked.slice(0, 15).forEach(p => console.log(`  · ${p.title}\n      ↳ ${p.match_basis.join(' / ')}`));
