// crawler.mjs — Wishket "외주(도급)" 프로젝트 검색결과 전체 크롤러
// 검색조건 d = LZString.compressToBase64("pt=task_based&page=N")
//
// 특징
//  - 리스트 JSON 엔드포인트(/project/?d=...)에서 카드별 메타 + 기술스택 추출
//  - 각 프로젝트 상세페이지에서 본문 미리보기 추출 (비로그인 노출분)
//  - 중단/재개 가능(state.json), 이미 받은 id는 건너뜀(projects.jsonl)
//  - 200건 단위 배치 + 공손한 지연/지터 + 차단(429/403/503/비JSON) 백오프
//  - 산출물: data/projects.jsonl (원본 누적) → data/projects.json / data/projects.csv 통합
//
// 사용:
//   node crawler.mjs                 # 기본: 한 배치(200건) 수집 후 종료
//   node crawler.mjs --batch=200     # 배치 크기(프로젝트 수)
//   node crawler.mjs --continuous    # 전체(49,429건) 끝까지 연속 수집(배치 사이 휴식)
//   node crawler.mjs --max-pages=5   # 디버그: 최대 N 페이지만
//   node crawler.mjs --no-detail     # 상세 본문 생략(빠름)
//   node crawler.mjs --reset         # 상태 초기화(데이터 유지)

import LZString from 'lz-string';
import * as cheerio from 'cheerio';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { consolidate } from './lib/consolidate.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const JSONL = path.join(DATA_DIR, 'projects.jsonl');
const STATE = path.join(DATA_DIR, 'state.json');
const OUT_JSON = path.join(DATA_DIR, 'projects.json');
const OUT_CSV = path.join(DATA_DIR, 'projects.csv');
const LOCK = path.join(DATA_DIR, 'crawler.lock');

// ---------- 설정 (지연 시간 권장값) ----------
const CFG = {
  filterBase: 'pt=task_based',     // 사용자의 검색조건(외주/도급)
  perPage: 10,                     // 위시켓 고정: 페이지당 10건
  batchProjects: 200,             // 한 배치 = 200 프로젝트(=20페이지)
  concurrency: 5,                 // 상세페이지 동시 요청 수(병렬) — 속도 핵심
  reqDelayMin: 400,               // 요청 간 최소 지연(ms)
  reqDelayMax: 1000,              // 요청 간 최대 지연(ms) → 동시성 5와 합쳐 빠름
  batchPauseMs: 20_000,           // 배치(200건) 사이 휴식
  // 차단 백오프: ① 서버의 Retry-After 헤더 우선 ② 없으면 점증(30초·1·2…분)
  blockBackoffBaseMs: 30_000,     // 1차 차단 시 대기(이후 차단마다 2배)
  blockBackoffMaxMs: 5 * 60_000,  // 점증 상한(5분)
  respectRetryAfter: true,        // 429/503의 Retry-After 헤더 준수
  retryAfterCapMs: 15 * 60_000,   // Retry-After가 비정상적으로 길면 이 값으로 캡
  // 자동 회복: 차단을 만나도 중단하지 않고 대기 후 계속 재시도(절대 중단 안 함)
  stopOnBlock: false,             // true면 maxConsecutiveBlocks 회 차단 시 중단
  maxConsecutiveBlocks: 999999,   // stopOnBlock=false면 사실상 무한 재시도
  maxNetRetries: 8,               // 순수 네트워크 오류 재시도 횟수
  // 적응형 속도: 차단이 잦으면 자동으로 느려지고, 잘 되면 다시 빨라짐
  adaptive: true,
  detail: true,                   // 상세 본문 수집 여부
  ua: [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  ],
};

// ---------- CLI 파싱 ----------
const argv = process.argv.slice(2);
const getArg = (k, d) => {
  const hit = argv.find(a => a === `--${k}` || a.startsWith(`--${k}=`));
  if (!hit) return d;
  const [, v] = hit.split('=');
  return v === undefined ? true : v;
};
// 기본 동작 = 연속(쭉 진행). 200건만 받고 멈추려면 --once
const RUN_ONCE = !!getArg('once', false) || !!getArg('batch-stop', false);
const CONTINUOUS = !RUN_ONCE; // --continuous는 그대로 연속(호환), 아무 플래그 없어도 연속
const NO_DETAIL = !!getArg('no-detail', false);
const DO_RESET = !!getArg('reset', false);
const MAX_PAGES = getArg('max-pages', null) ? parseInt(getArg('max-pages'), 10) : null;
CFG.batchProjects = parseInt(getArg('batch', CFG.batchProjects), 10);
CFG.concurrency = Math.max(1, parseInt(getArg('concurrency', CFG.concurrency), 10));
if (getArg('slow', false)) { CFG.concurrency = 1; CFG.reqDelayMin = 1500; CFG.reqDelayMax = 3000; } // 안전 모드
if (NO_DETAIL) CFG.detail = false;

// ---------- 유틸 ----------
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let speedMult = 1; // 적응형: 차단 시 ↑(느려짐), 연속 성공 시 ↓(빨라짐)
const jitter = () => Math.floor((CFG.reqDelayMin + Math.random() * (CFG.reqDelayMax - CFG.reqDelayMin)) * speedMult);

// 동시성 풀: items를 최대 n개씩 병렬로 fn 처리
async function mapPool(items, n, fn) {
  const queue = items.map((it, i) => [it, i]);
  const workers = Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) {
      const [it, i] = queue.shift();
      await fn(it, i);
    }
  });
  await Promise.all(workers);
}
const pickUA = () => CFG.ua[Math.floor(Math.random() * CFG.ua.length)];
const encodeD = (page) => encodeURIComponent(LZString.compressToBase64(`${CFG.filterBase}&page=${page}`));
const ts = () => new Date().toISOString();
const log = (...a) => console.log(`[${ts().slice(11, 19)}]`, ...a);

function ensureDirs() { if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true }); }

// ---------- 동시 실행 방지 락 ----------
// 두 크롤러가 같은 페이지를 동시에 긁으면 중복 append + 요청 2배(차단 위험)가 발생한다.
function isAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function acquireLock() {
  if (fs.existsSync(LOCK)) {
    let other = {};
    try { other = JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch {}
    if (other.pid && other.pid !== process.pid && isAlive(other.pid)) {
      console.error(`🚫 이미 크롤러가 실행 중입니다 (pid ${other.pid}, since ${other.startedAt}).`);
      console.error(`   동시에 돌리면 중복 수집/차단 위험이 있어 중단합니다. 기존 작업을 멈추거나 끝난 뒤 다시 실행하세요.`);
      console.error(`   (비정상 종료로 락이 남은 경우: data/crawler.lock 파일을 삭제)`);
      process.exit(2);
    }
  }
  fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, startedAt: ts() }));
}
function releaseLock() {
  try { if (fs.existsSync(LOCK) && JSON.parse(fs.readFileSync(LOCK, 'utf8')).pid === process.pid) fs.unlinkSync(LOCK); } catch {}
}
process.on('exit', releaseLock);

function loadState() {
  if (DO_RESET || !fs.existsSync(STATE)) return { nextPage: 1, totalCount: null, done: false, collected: 0, startedAt: ts() };
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); }
  catch { return { nextPage: 1, totalCount: null, done: false, collected: 0, startedAt: ts() }; }
}
function saveState(s) { fs.writeFileSync(STATE, JSON.stringify(s, null, 2)); }

function loadSeenIds() {
  const seen = new Set();
  if (!fs.existsSync(JSONL)) return seen;
  for (const line of fs.readFileSync(JSONL, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { seen.add(JSON.parse(line).id); } catch {}
  }
  return seen;
}
function appendRecord(rec) { fs.appendFileSync(JSONL, JSON.stringify(rec) + '\n'); }

// 예산 문자열 → 정수(원). "협의 후 결정" 등은 null
function parseBudget(raw) {
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, '');
  return digits ? parseInt(digits, 10) : null;
}
function parseDays(raw) {
  if (!raw) return null;
  const m = raw.match(/(\d[\d,]*)\s*일/);
  return m ? parseInt(m[1].replace(/,/g, ''), 10) : null;
}

// ---------- HTTP (재시도/백오프) ----------
let consecutiveBlocks = 0;

// Retry-After 헤더(초 또는 HTTP-date) → ms. 없으면 null
function parseRetryAfter(res) {
  const v = res?.headers?.get?.('retry-after');
  if (!v) return null;
  if (/^\d+$/.test(v.trim())) return parseInt(v, 10) * 1000;     // "120" (초)
  const when = Date.parse(v);                                     // HTTP-date
  if (!Number.isNaN(when)) return Math.max(0, when - Date.now());
  return null;
}

// 차단 시 대기 시간(ms): Retry-After 우선, 없으면 점증(1·2·4…분, 상한)
function backoffMs(res) {
  if (CFG.respectRetryAfter) {
    const ra = parseRetryAfter(res);
    if (ra != null) return { ms: Math.min(ra, CFG.retryAfterCapMs), src: 'Retry-After' };
  }
  const grow = CFG.blockBackoffBaseMs * Math.pow(2, Math.max(0, consecutiveBlocks - 1));
  return { ms: Math.min(grow, CFG.blockBackoffMaxMs), src: '점증' };
}

let successStreak = 0;
function onSuccess() {
  consecutiveBlocks = 0;
  if (CFG.adaptive && speedMult > 1 && ++successStreak >= 20) { // 잘 되면 점점 다시 빠르게
    successStreak = 0; speedMult = Math.max(1, +(speedMult * 0.8).toFixed(2));
    log(`   ✅ 안정적 — 속도 회복 (지연배수 ${speedMult}x)`);
  }
}
function onBlock() {
  if (CFG.adaptive) { speedMult = Math.min(speedMult * 1.5, 8); successStreak = 0; } // 차단 잦으면 느려짐
}

// 차단을 만나도 '중단하지 않고' 대기 후 무한 재시도. 순수 네트워크 오류만 maxNetRetries 후 포기(null 반환).
async function fetchPolite(url, { json = false } = {}) {
  let netTries = 0;
  while (true) {
    let res, text;
    try {
      const headers = { 'User-Agent': pickUA(), 'Accept-Language': 'ko-KR,ko;q=0.9' };
      if (json) headers['X-Requested-With'] = 'XMLHttpRequest';
      res = await fetch(url, { headers, redirect: 'follow' });
      text = await res.text();
      const ct = res.headers.get('content-type') || '';
      // 차단 판정은 '본문 키워드'가 아니라 구조적 신호로만 한다.
      const blockedStatus = [403, 429, 503].includes(res.status);
      const challenge = /<title>\s*(Just a moment|Attention Required|Access denied|잠시만 기다리)/i.test(text) ||
        /cf-browser-verification|challenge-platform|__cf_chl_|_cf_chl_opt|cf-mitigated/i.test(text);
      const jsonBad = json && !ct.includes('application/json');
      if (blockedStatus || challenge || jsonBad) {
        const why = blockedStatus ? `status=${res.status}` : challenge ? 'challenge-page' : 'non-json';
        throw Object.assign(new Error(`blocked ${why}`), { blocked: true, why });
      }
      const parsed = json ? JSON.parse(text) : text;
      onSuccess();
      return parsed;
    } catch (e) {
      if (e.blocked) {
        consecutiveBlocks++; onBlock();
        const { ms, src } = backoffMs(res);
        log(`⚠️ 차단/제한 (${e.why || 'status=' + res?.status}, 연속 ${consecutiveBlocks}회) → ${Math.round(ms / 1000)}초 대기[${src}] 후 재시도 (속도배수 ${speedMult}x)`);
        if (CFG.stopOnBlock && consecutiveBlocks >= CFG.maxConsecutiveBlocks) {
          throw Object.assign(new Error('연속 차단 한도 초과 — 중단'), { fatal: true });
        }
        await sleep(ms); // 자동 회복: 멈추지 않고 계속 재시도
      } else {
        netTries++;
        if (netTries >= CFG.maxNetRetries) { log(`   네트워크 오류 포기(${netTries}회): ${url} — ${e.message}`); return null; }
        log(`   네트워크 오류(${netTries}/${CFG.maxNetRetries}): ${e.message}. 재시도...`);
        await sleep(2000 * netTries);
      }
    }
  }
}

// ---------- 파서 ----------
function parseListPage(html) {
  const $ = cheerio.load(html);
  const out = [];
  $('.project-info-box').each((_, box) => {
    const $b = $(box);
    const href = $b.find('a.project-link').attr('href') || '';
    const id = (href.match(/project\/(\d+)/) || [])[1];
    if (!id) return;
    const title = $b.find('a.project-link p').first().text().trim();
    const budgetRaw = $b.find('.budget .body-1-medium').text().trim();
    const termRaw = $b.find('.term .body-1-medium').text().trim();
    const category = $b.find('.project-category-or-role').first().text().trim();   // 개발/디자인/기획
    const field = $b.find('.project-field').first().text().trim();                 // 분야
    const subfield = $b.find('.project-field-subcategory').first().text().trim();
    const skills = $b.find('.project-skills-info .skill-chip').map((i, e) => $(e).text().trim()).get().filter(Boolean);
    const location = $b.find('.location-data').text().replace(/\s+/g, ' ').trim();
    const regDate = ($b.find('.start-recruitment-data, .date-info').text().match(/(\d{4}\.\d{2}\.\d{2})/) || [])[1] || '';
    const applicants = ($b.text().match(/지원자\s*([\d,]+)\s*명/) || [])[1] || '';
    out.push({
      id, title,
      url: `https://www.wishket.com/project/${id}/`,
      budget_raw: budgetRaw, budget_won: parseBudget(budgetRaw),
      term_raw: termRaw, term_days: parseDays(termRaw),
      category, field, subfield, skills,
      location, reg_date: regDate,
      applicants: applicants ? parseInt(applicants.replace(/,/g, ''), 10) : null,
    });
  });
  return out;
}

function parseDetailBody(html) {
  const $ = cheerio.load(html);
  // 본문(업무 내용): 로그인 CTA(.float-login-box) 제거 후 텍스트
  const $desc = $('.project-description .project-description-box').clone();
  $desc.find('.float-login-box').remove();
  let body = $desc.text().replace(/\s+/g, ' ').trim();
  const gated = /로그인하고 업무 내용/.test(html); // 전체 본문은 로그인 필요(미리보기만)
  return { body, body_gated: gated };
}

// ---------- 메인 ----------
async function getTotalCount() {
  const j = await fetchPolite(`https://www.wishket.com/project/?d=${encodeD(1)}`, { json: true });
  return j.count;
}

async function run() {
  ensureDirs();
  acquireLock(); // 동시 실행 방지
  const state = loadState();
  _state = state; // 시그널 핸들러가 참조
  const seen = loadSeenIds();
  log(`시작 · 이미 수집 ${seen.size}건 · 다음 페이지 ${state.nextPage}`);

  if (state.totalCount == null) {
    state.totalCount = await getTotalCount();
    saveState(state);
    await sleep(jitter());
  }
  const totalPages = Math.ceil(state.totalCount / CFG.perPage);
  log(`전체 ${state.totalCount.toLocaleString()}건 / 약 ${totalPages.toLocaleString()}페이지`);

  let collectedThisRun = 0;
  let pagesThisLoop = 0;
  let lastPauseAt = 0;

  while (!state.done) {
    const page = state.nextPage;
    if (page > totalPages) { state.done = true; saveState(state); break; }
    if (MAX_PAGES && pagesThisLoop >= MAX_PAGES) { log('max-pages 도달'); break; }

    const listJson = await fetchPolite(`https://www.wishket.com/project/?d=${encodeD(page)}`, { json: true });
    if (!listJson) { // 네트워크 일시 오류로 목록 못 받음 → 같은 페이지 재시도(중단하지 않음)
      log(`   목록 페이지 ${page} 실패 — 5초 후 같은 페이지 재시도`);
      await sleep(5000);
      continue;
    }
    const cards = parseListPage(listJson.result);
    log(`페이지 ${page}/${totalPages} · 카드 ${cards.length}건 (동시 ${CFG.concurrency}, 속도배수 ${speedMult}x)`);
    if (cards.length === 0) { state.done = true; saveState(state); break; }

    // 이 페이지의 새 카드만 추림 + 즉시 seen에 예약(동시 작업 중복 방지)
    const fresh = cards.filter(c => !seen.has(c.id));
    fresh.forEach(c => seen.add(c.id));

    // 상세페이지를 동시성 풀로 병렬 수집(속도 핵심). append는 단일 스레드라 안전.
    await mapPool(fresh, CFG.detail ? CFG.concurrency : 1, async (card) => {
      const rec = { ...card, page, crawled_at: ts(), body: '', body_gated: null };
      if (CFG.detail) {
        await sleep(jitter());
        const dhtml = await fetchPolite(card.url);
        if (dhtml) Object.assign(rec, parseDetailBody(dhtml));
        else log(`   상세 건너뜀 ${card.id}(네트워크)`);
      }
      appendRecord(rec);
      state.collected = (state.collected || 0) + 1;
      collectedThisRun++;
    });

    // 페이지 경계에서만 다음 페이지로 진행(카드 누락 방지)
    state.nextPage = page + 1;
    pagesThisLoop++;
    saveState(state);

    // 1회 실행 = 한 배치(기본 200건). 페이지 단위로 끊어 안전하게 종료
    if (!CONTINUOUS && collectedThisRun >= CFG.batchProjects) {
      log(`✅ 배치 완료: 이번 실행 ${collectedThisRun}건 수집 (누적 ${state.collected}). 다시 실행하면 페이지 ${state.nextPage}부터 이어집니다.`);
      return finalize(state);
    }

    // 연속 모드: batchProjects(기본 200)마다 휴식
    if (CONTINUOUS && collectedThisRun > 0 && collectedThisRun - lastPauseAt >= CFG.batchProjects) {
      lastPauseAt = collectedThisRun;
      log(`⏸️  누적 ${collectedThisRun}건 수집 — ${CFG.batchPauseMs / 1000}s 휴식 후 계속`);
      await sleep(CFG.batchPauseMs);
    }
  }

  if (state.done) log('🎉 전체 수집 완료!');
  return finalize(state);
}

// JSONL → 중복 제거 통합 JSON/CSV (공용 모듈 사용)
function finalize(state) {
  const { count, duplicatesRemoved } = consolidate(DATA_DIR);
  const dupNote = duplicatesRemoved > 0 ? ` (중복 ${duplicatesRemoved}건 제거)` : '';
  log(`💾 저장: ${count}건 → data/projects.json, data/projects.csv${dupNote}`);
  const tot = state?.totalCount;
  log(`   진행률: ${count}/${tot ?? '?'} (${tot ? (count / tot * 100).toFixed(1) : '?'}%)`);
  return count;
}

// Ctrl+C(SIGINT) 등으로 중지해도 통합본을 최신화하고 종료
let _state = null;
let _stopping = false;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.on(sig, () => {
    if (_stopping) return; _stopping = true;
    log(`⏹ ${sig} 수신 — 통합본 저장 후 종료(다음 실행 시 이어받기)`);
    try { finalize(_state); } catch (e) { log('통합 실패: ' + e.message); }
    process.exit(0);
  });
}

// --consolidate: 크롤링 없이 jsonl → dedup 통합만 수행하고 종료
if (getArg('consolidate', false)) {
  ensureDirs();
  const { count, duplicatesRemoved, totalLines } = consolidate(DATA_DIR);
  log(`🧹 통합 완료: 원본 ${totalLines}줄 → ${count}건 (중복 ${duplicatesRemoved}건 제거)`);
  process.exit(0);
}

run().catch(e => { console.error('치명적 오류:', e); try { finalize(_state); } catch {} process.exit(1); });
