// analyze.mjs — 크롤링 데이터를 "Claude Code(claude CLI)"에 직접 연결해 분석
//
// AI API(키)를 쓰지 않고, 로컬에 설치된 Claude Code를 헤드리스(-p)로 호출한다.
// Claude Code가 prompt.md 의 지시대로 analysis.py 를 작성·실행하여
// output/ 에 차트 PNG + report.md(스펙 제안서)를 생성한다.
//
// 사용:
//   node analyze.mjs                       # data/projects.json 분석
//   node analyze.mjs --data=data/projects.json
//   node analyze.mjs --model=opus          # 모델 별칭(opus/sonnet/haiku)

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { consolidate } from './lib/consolidate.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const getArg = (k, d) => {
  const hit = argv.find(a => a === `--${k}` || a.startsWith(`--${k}=`));
  if (!hit) return d;
  const [, v] = hit.split('=');
  return v === undefined ? true : v;
};

const DATA_FILE = getArg('data', 'data/projects.json');
const MODEL = getArg('model', 'opus');

// Python 인터프리터 자동 탐색 (winget 사용자 설치 경로 우선)
function findPython() {
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python311', 'python.exe'),
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  for (const cmd of ['python', 'python3', 'py']) {
    try { const p = execSync(`${cmd} -c "import sys;print(sys.executable)"`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); if (p) return p; } catch {}
  }
  return 'python';
}

function main() {
  // 분석 직전, 원본(jsonl)에서 id 기준 중복 제거하여 projects.json 재생성.
  // → 크롤링을 중간에 중지했어도 "지금까지 모은 전부"가 중복 없이 분석에 반영됨.
  const dataDir = path.join(__dirname, 'data');
  const consPath = path.join(dataDir, 'projects.jsonl');
  if (fs.existsSync(consPath)) {
    const { count, duplicatesRemoved, totalLines } = consolidate(dataDir);
    console.log(`🧹 데이터 통합: 원본 ${totalLines}줄 → ${count}건 (중복 ${duplicatesRemoved}건 제거)`);
  }

  const dataPath = path.resolve(__dirname, DATA_FILE);
  if (!fs.existsSync(dataPath)) {
    console.error(`❌ 데이터 파일이 없습니다: ${dataPath}\n   먼저 'node crawler.mjs' 로 수집하세요.`);
    process.exit(1);
  }
  const n = JSON.parse(fs.readFileSync(dataPath, 'utf8')).length;
  const python = findPython();
  const outDir = path.join(__dirname, 'output');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  let prompt = fs.readFileSync(path.join(__dirname, 'prompt.md'), 'utf8')
    .replaceAll('{{DATA_FILE}}', DATA_FILE)
    .replaceAll('{{PYTHON}}', python);

  console.log('════════════════════════════════════════════════════════');
  console.log(' Claude Code 직접 연결 분석 (AI API 미사용, claude CLI 헤드리스)');
  console.log('════════════════════════════════════════════════════════');
  console.log(` 데이터: ${DATA_FILE}  (N=${n}건)`);
  console.log(` Python: ${python}`);
  console.log(` 모델  : ${MODEL}`);
  console.log(` 산출물: output/  (report.md + *.png)\n`);

  // claude 헤드리스 호출: 파일 작성/파이썬 실행을 위해 권한 우회 모드 사용
  // 프롬프트는 argv가 아닌 stdin으로 전달(긴 멀티라인 텍스트의 셸 따옴표 문제 회피)
  const args = [
    '-p',
    '--model', MODEL,
    '--permission-mode', 'bypassPermissions',
    '--add-dir', __dirname,
  ];

  console.log('⏳ Claude Code가 분석 중입니다… (보통 2~5분 소요, 그동안 화면에 출력이 없을 수 있어요)');
  console.log('   analysis.py 작성 → 실행 → 차트/리포트 생성까지 자동으로 진행됩니다.\n');

  // Windows에서 claude.cmd 실행 + DEP0190(shell:true) 경고 회피: cmd.exe를 직접 호출(shell 옵션 미사용)
  let cmd, spawnArgs;
  if (process.platform === 'win32') {
    cmd = process.env.ComSpec || 'cmd.exe';
    spawnArgs = ['/d', '/s', '/c', 'claude', ...args];
  } else {
    cmd = 'claude'; spawnArgs = args;
  }
  const child = spawn(cmd, spawnArgs, { cwd: __dirname, stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.write(prompt);
  child.stdin.end();

  // 살아있다는 신호(하트비트): 진행 중 멈춘 것처럼 보이지 않게
  const t0 = Date.now();
  const beat = setInterval(() => process.stdout.write(`   …분석 진행 중 (${Math.round((Date.now() - t0) / 1000)}s)\r`), 15000);

  child.on('error', (e) => {
    clearInterval(beat);
    console.error('❌ claude 실행 실패:', e.message, '\n   claude CLI가 설치되어 있고 PATH에 있는지 확인하세요.');
    process.exit(1);
  });
  child.on('close', (code) => {
    clearInterval(beat);
    console.log(`\n──────────────────────────────────────────`);
    if (code === 0) {
      console.log('✅ 분석 완료. 결과를 확인하세요:');
      console.log('   - output/report.md  (스펙 제안서)');
      for (const f of fs.existsSync(outDir) ? fs.readdirSync(outDir) : []) console.log('   - output/' + f);
    } else {
      console.log(`⚠️ claude 종료 코드 ${code}. 위 로그를 확인하세요.`);
    }
    process.exit(code || 0);
  });
}

main();
