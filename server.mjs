// server.mjs — 로컬 웹 대시보드 (의존성 없음, Node 내장 모듈만)
//   - 수집 현황(진행바 + 라이브 로그)
//   - 크롤링/분석 실행·중지 버튼
//   - 분석 보고서(차트 PNG + 표) 시각화
//
// 실행:  node server.mjs   →  브라우저에서 http://localhost:5173

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { consolidate } from './lib/consolidate.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
const OUT_DIR = path.join(__dirname, 'output');
const STATE = path.join(DATA_DIR, 'state.json');
const JSONL = path.join(DATA_DIR, 'projects.jsonl');
const REPORT = path.join(OUT_DIR, 'report.md');
const PORT = process.env.PORT || 5173;

// ---- 실행 중 자식 프로세스 / 로그 버퍼 / SSE 클라이언트 ----
const jobs = { crawl: null, analyze: null };
const logBuf = []; // {t, line, job}
const sseClients = new Set();

function pushLog(job, line) {
  const entry = { t: Date.now(), job, line };
  logBuf.push(entry);
  if (logBuf.length > 800) logBuf.shift();
  const payload = `data: ${JSON.stringify(entry)}\n\n`;
  for (const res of sseClients) { try { res.write(payload); } catch {} }
}

function startJob(name, args, label) {
  if (jobs[name] && !jobs[name].killed) return { ok: false, msg: '이미 실행 중입니다.' };
  pushLog(name, `▶ ${label} 시작: node ${args.join(' ')}`);
  const child = spawn(process.execPath, args, { cwd: __dirname });
  jobs[name] = child;
  const onData = (buf) => buf.toString().split(/\r?\n/).forEach(l => { if (l.trim()) pushLog(name, l); });
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('close', (code) => {
    pushLog(name, `■ ${label} 종료 (code ${code})`);
    jobs[name] = null;
    // 크롤링이 끝나면(정상/중지/오류 무관) 원본 jsonl을 중복 제거 통합 → 분석 입력 항상 최신
    if (name === 'crawl') {
      try {
        const { count, duplicatesRemoved } = consolidate(DATA_DIR);
        pushLog('crawl', `🧹 데이터 통합 완료: ${count}건 (중복 ${duplicatesRemoved}건 제거) → projects.json/csv`);
      } catch (e) { pushLog('crawl', '통합 실패: ' + e.message); }
    }
  });
  child.on('error', (e) => { pushLog(name, `✖ 실행 오류: ${e.message}`); jobs[name] = null; });
  return { ok: true };
}

function stopJob(name) {
  const c = jobs[name];
  if (!c) return { ok: false, msg: '실행 중이 아닙니다.' };
  c.kill();
  pushLog(name, '⏹ 중지 요청됨');
  return { ok: true };
}

function countLines(file) {
  if (!fs.existsSync(file)) return 0;
  try {
    const stat = fs.statSync(file);
    if (stat.size > 20 * 1024 * 1024) return null; // 너무 크면 state로 대체
    const txt = fs.readFileSync(file, 'utf8');
    return txt.split('\n').filter(l => l.trim()).length;
  } catch { return 0; }
}

function getStatus() {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
  const lineCount = countLines(JSONL);
  const collected = lineCount != null ? lineCount : (state.collected || 0);
  const total = state.totalCount || null;
  return {
    collected,
    total,
    percent: total ? Math.min(100, +(collected / total * 100).toFixed(2)) : 0,
    nextPage: state.nextPage || 1,
    totalPages: total ? Math.ceil(total / 10) : null,
    done: !!state.done,
    hasReport: fs.existsSync(REPORT),
    charts: fs.existsSync(OUT_DIR) ? fs.readdirSync(OUT_DIR).filter(f => f.endsWith('.png')).sort() : [],
    running: { crawl: !!jobs.crawl, analyze: !!jobs.analyze },
    reportMtime: fs.existsSync(REPORT) ? fs.statSync(REPORT).mtimeMs : null,
  };
}

// ---- HTTP ----
const send = (res, code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
const json = (res, code, obj) => send(res, code, 'application/json; charset=utf-8', JSON.stringify(obj));

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  if (p === '/') return send(res, 200, 'text/html; charset=utf-8', PAGE);

  if (p === '/api/status') return json(res, 200, getStatus());

  if (p === '/api/logs') { // SSE
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    logBuf.slice(-200).forEach(e => res.write(`data: ${JSON.stringify(e)}\n\n`));
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (p === '/api/report') {
    if (!fs.existsSync(REPORT)) return send(res, 404, 'text/plain; charset=utf-8', '아직 보고서가 없습니다. 분석을 먼저 실행하세요.');
    return send(res, 200, 'text/markdown; charset=utf-8', fs.readFileSync(REPORT, 'utf8'));
  }

  if (p.startsWith('/output/')) {
    const file = path.join(OUT_DIR, path.basename(p));
    if (!fs.existsSync(file)) return send(res, 404, 'text/plain', 'not found');
    const ext = path.extname(file).toLowerCase();
    const type = ext === '.png' ? 'image/png' : ext === '.md' ? 'text/markdown; charset=utf-8' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    return fs.createReadStream(file).pipe(res);
  }

  if (req.method === 'POST' && p === '/api/crawl/start') {
    const once = url.searchParams.get('once') === '1';   // 200건만(옵션). 기본은 쭉 진행(연속)
    const args = ['crawler.mjs']; if (once) args.push('--once');
    return json(res, 200, startJob('crawl', args, once ? '배치(200건) 크롤링' : '연속 크롤링(쭉 진행)'));
  }
  if (req.method === 'POST' && p === '/api/crawl/stop') return json(res, 200, stopJob('crawl'));
  if (req.method === 'POST' && p === '/api/consolidate') {
    try { const r = consolidate(DATA_DIR); pushLog('crawl', `🧹 수동 통합: ${r.count}건 (중복 ${r.duplicatesRemoved}건 제거)`); return json(res, 200, { ok: true, count: r.count, duplicatesRemoved: r.duplicatesRemoved, totalLines: r.totalLines }); }
    catch (e) { return json(res, 200, { ok: false, msg: e.message }); }
  }
  if (req.method === 'POST' && p === '/api/analyze/start') {
    const model = url.searchParams.get('model') || 'opus';
    return json(res, 200, startJob('analyze', ['analyze.mjs', `--model=${model}`], `분석(${model})`));
  }
  if (req.method === 'POST' && p === '/api/analyze/stop') return json(res, 200, stopJob('analyze'));

  send(res, 404, 'text/plain', 'not found');
});

server.listen(PORT, () => {
  console.log(`\n  위시켓 대시보드 → http://localhost:${PORT}\n  (종료: Ctrl+C)\n`);
});

// ---- 단일 페이지 (HTML/CSS/JS) ----
const PAGE = /* html */ `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>위시켓 크롤링 · 분석 대시보드</title>
<script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script>
<style>
:root{--bg:#0f172a;--card:#1e293b;--mut:#94a3b8;--bd:#334155;--ac:#38bdf8;--ok:#22c55e;--wn:#f59e0b}
*{box-sizing:border-box}body{margin:0;font-family:'Segoe UI',system-ui,Apple SD Gothic Neo,Malgun Gothic,sans-serif;background:var(--bg);color:#e2e8f0}
header{padding:18px 24px;border-bottom:1px solid var(--bd);display:flex;align-items:center;gap:12px}
header h1{font-size:18px;margin:0}.tag{font-size:12px;color:var(--mut)}
.wrap{max-width:1100px;margin:0 auto;padding:20px}
.card{background:var(--card);border:1px solid var(--bd);border-radius:14px;padding:18px;margin-bottom:18px}
.card h2{margin:0 0 12px;font-size:15px;display:flex;align-items:center;gap:8px}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
button{background:var(--ac);color:#04212e;border:0;border-radius:9px;padding:9px 14px;font-weight:700;cursor:pointer;font-size:13px}
button.ghost{background:transparent;color:#cbd5e1;border:1px solid var(--bd)}
button.warn{background:var(--wn);color:#311a02}button:disabled{opacity:.45;cursor:not-allowed}
.bar{height:22px;background:#0b1220;border-radius:11px;overflow:hidden;border:1px solid var(--bd);margin:10px 0}
.bar>i{display:block;height:100%;background:linear-gradient(90deg,#0ea5e9,#22d3ee);width:0;transition:width .4s}
.stat{display:flex;gap:22px;flex-wrap:wrap;margin-top:6px}
.stat div b{font-size:22px}.stat div span{display:block;color:var(--mut);font-size:12px}
.dot{width:9px;height:9px;border-radius:50%;background:#64748b;display:inline-block}
.dot.on{background:var(--ok);box-shadow:0 0 8px var(--ok);animation:pulse 1.2s infinite}
@keyframes pulse{50%{opacity:.4}}
#log{background:#020617;border:1px solid var(--bd);border-radius:10px;padding:12px;height:230px;overflow:auto;font-family:Consolas,monospace;font-size:12px;line-height:1.55;white-space:pre-wrap}
#log .crawl{color:#7dd3fc}#log .analyze{color:#a7f3d0}
.tabs{display:flex;gap:8px;margin-bottom:14px}.tabs button{background:transparent;border:1px solid var(--bd);color:#cbd5e1}
.tabs button.active{background:var(--ac);color:#04212e;border-color:var(--ac)}
#report{background:#fff;color:#1e293b;border-radius:12px;padding:26px 30px;line-height:1.7}
#report img{max-width:100%;border:1px solid #e2e8f0;border-radius:8px;margin:10px 0}
#report table{border-collapse:collapse;margin:12px 0;width:100%}
#report th,#report td{border:1px solid #cbd5e1;padding:7px 10px;font-size:14px}#report th{background:#f1f5f9}
#report h1{font-size:24px}#report h2{font-size:19px;border-bottom:2px solid #e2e8f0;padding-bottom:6px;margin-top:26px}
.muted{color:var(--mut);font-size:13px}.spin{display:inline-block;width:14px;height:14px;border:2px solid #94a3b8;border-top-color:var(--ac);border-radius:50%;animation:rot .8s linear infinite;vertical-align:-2px}
@keyframes rot{to{transform:rotate(360deg)}}
.charts img{width:100%;border:1px solid var(--bd);border-radius:10px;margin-bottom:12px}
</style></head>
<body>
<header><h1>📊 위시켓 외주 프로젝트 크롤링 · 분석</h1><span class="tag">pt=task_based · Claude Code 직접 연결</span></header>
<div class="wrap">

  <div class="card">
    <h2>① 수집 현황 <span id="crawlDot" class="dot"></span></h2>
    <div class="bar"><i id="barFill"></i></div>
    <div class="stat">
      <div><b id="sCol">0</b><span>수집 건수</span></div>
      <div><b id="sTot">—</b><span>전체</span></div>
      <div><b id="sPct">0%</b><span>진행률</span></div>
      <div><b id="sPage">1</b><span>다음 페이지</span></div>
      <div><b id="sState">대기</b><span>상태</span></div>
    </div>
    <div class="row" style="margin-top:14px">
      <button id="bCont" onclick="crawl(false)">수집 시작 (쭉 진행)</button>
      <button id="bBatch" class="ghost" onclick="crawl(true)">200건만</button>
      <button id="bStopC" class="warn" onclick="stop('crawl')" disabled>중지</button>
      <button class="ghost" onclick="consolidateNow()" title="원본(jsonl)에서 id 중복을 제거해 분석 데이터(json/csv) 재생성">데이터 통합(중복제거)</button>
    </div>
    <div id="dedupNote" class="muted" style="margin-top:8px"></div>
  </div>

  <div class="card">
    <h2>② 분석 실행 <span id="anDot" class="dot"></span></h2>
    <div class="muted" style="margin-bottom:10px">수집된 데이터를 Claude Code(<code>claude -p</code>)에 직접 연결해 차트+스펙 제안서를 생성합니다.</div>
    <div class="row">
      <label class="muted">모델
        <select id="model" style="background:#0b1220;color:#e2e8f0;border:1px solid var(--bd);border-radius:7px;padding:6px">
          <option value="opus">opus</option><option value="sonnet" selected>sonnet</option><option value="haiku">haiku</option>
        </select>
      </label>
      <button id="bAnalyze" onclick="analyze()">분석 시작</button>
      <button id="bStopA" class="warn" onclick="stop('analyze')" disabled>분석 중지</button>
      <span id="anNote" class="muted"></span>
    </div>
  </div>

  <div class="card">
    <h2>③ 실시간 로그</h2>
    <div id="log"></div>
  </div>

  <div class="card">
    <h2>④ 분석 보고서</h2>
    <div class="tabs">
      <button id="tabRep" class="active" onclick="tab('rep')">📄 리포트</button>
      <button id="tabChart" onclick="tab('chart')">🖼️ 차트</button>
      <button class="ghost" onclick="loadReport()">↻ 새로고침</button>
    </div>
    <div id="report"><p class="muted">아직 보고서가 없습니다. 수집 후 <b>분석 시작</b>을 누르세요.</p></div>
    <div id="charts" class="charts" style="display:none"></div>
  </div>

</div>
<script>
const $=s=>document.querySelector(s);
async function api(p,m='GET'){const r=await fetch(p,{method:m});try{return await r.json()}catch{return{}}}
let lastReportMtime=null, lastCharts='';

async function poll(){
  const s=await api('/api/status');
  $('#sCol').textContent=s.collected.toLocaleString();
  $('#sTot').textContent=s.total?s.total.toLocaleString():'—';
  $('#sPct').textContent=s.percent+'%';
  $('#sPage').textContent=s.nextPage+(s.totalPages?(' / '+s.totalPages):'');
  $('#barFill').style.width=s.percent+'%';
  $('#sState').textContent=s.done?'완료':(s.running.crawl?'수집중':'대기');
  $('#crawlDot').className='dot'+(s.running.crawl?' on':'');
  $('#anDot').className='dot'+(s.running.analyze?' on':'');
  $('#bBatch').disabled=s.running.crawl; $('#bCont').disabled=s.running.crawl; $('#bStopC').disabled=!s.running.crawl;
  $('#bAnalyze').disabled=s.running.analyze; $('#bStopA').disabled=!s.running.analyze;
  $('#anNote').innerHTML=s.running.analyze?'<span class=spin></span> Claude Code 분석 중…':'';
  // 보고서 자동 갱신
  if(s.hasReport && s.reportMtime!==lastReportMtime){lastReportMtime=s.reportMtime; loadReport(); }
  if(JSON.stringify(s.charts)!==lastCharts){lastCharts=JSON.stringify(s.charts); renderCharts(s.charts);}
}
setInterval(poll,1500); poll();

// 라이브 로그 (SSE)
const log=$('#log');
const es=new EventSource('/api/logs');
es.onmessage=e=>{const d=JSON.parse(e.data);const div=document.createElement('div');div.className=d.job;
  div.textContent=d.line;log.appendChild(div);log.scrollTop=log.scrollHeight;
  while(log.children.length>500)log.removeChild(log.firstChild);};

async function crawl(once){await api('/api/crawl/start?once='+(once?'1':'0'),'POST');poll();}
async function analyze(){await api('/api/analyze/start?model='+$('#model').value,'POST');poll();}
async function stop(j){await api('/api/'+j+'/stop','POST');poll();}
async function consolidateNow(){
  const r=await api('/api/consolidate','POST');
  if(r.ok)$('#dedupNote').textContent='🧹 통합 완료: '+r.count.toLocaleString()+'건 (원본 '+r.totalLines.toLocaleString()+'줄 중 중복 '+r.duplicatesRemoved+'건 제거)';
  poll();
}

async function loadReport(){
  const r=await fetch('/api/report'); if(!r.ok){return;}
  let md=await r.text();
  md=md.replace(/!\\[([^\\]]*)\\]\\(([^)]+)\\)/g,(m,a,src)=>'!['+a+'](/output/'+src.split('/').pop()+')');
  $('#report').innerHTML=window.marked?marked.parse(md):('<pre>'+md.replace(/</g,'&lt;')+'</pre>');
}
function renderCharts(charts){
  const c=$('#charts'); if(!charts||!charts.length){c.innerHTML='<p class=muted>차트가 아직 없습니다.</p>';return;}
  c.innerHTML=charts.map(f=>'<img src="/output/'+f+'?t='+Date.now()+'" alt="'+f+'"/>').join('');
}
function tab(t){
  $('#tabRep').classList.toggle('active',t==='rep');$('#tabChart').classList.toggle('active',t==='chart');
  $('#report').style.display=t==='rep'?'block':'none';$('#charts').style.display=t==='chart'?'block':'none';
}
</script>
</body></html>`;
