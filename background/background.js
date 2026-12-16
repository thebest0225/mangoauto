/**
 * MangoAuto - Service Worker (Central Orchestrator)
 * Supports concurrent prompt processing, download quality/folders, prompt delay
 */

importScripts('../lib/utils.js', '../lib/mangohub-api.js', '../lib/state-machine.js');

const sm = new AutomationStateMachine();
let activeTabIds = [];      // Multiple tabs for concurrent processing
let automationSettings = {};
let allResults = [];        // { index, success, dataUrl?, filename? }
let reviewModeEnabled = false;
let _currentLoopId = 0;     // Loop generation ID (prevents stale loops)
let _generationId = 0;      // Watchdog generation tracking (increments per item)
// 그록이 '영상 요청 전송됨' 을 알려 온 시도의 _generationId. 같은 시도가 실패하면 재생성하지 않는다.
//   (2026-12-16 새 채팅 홈 영상 2개·크레딧 2배 사고 — content/grok.js markGrokSubmitted 참고)
let _grokSubmittedGenId = -1;
let _uploadsSinceVerify = 0; // 서버 검증 주기 카운터

// 썸네일 문구 → 최종 프롬프트 조합 (노란=큰글씨, 흰=작은글씨, swap=위치만)
function _buildThumbFinalPrompt(basePrompt, textData) {
  if (!basePrompt) return '';
  let prompt = basePrompt.trim();
  const yellowText = (textData?.top || '').trim();
  const whiteText = (textData?.bottom || '').trim();
  const isSwapped = !!textData?.swapped;

  if (!yellowText && !whiteText) return prompt;

  prompt = prompt.replace(/, no text, no letters, no watermark/gi, '');
  let ti = ', with large bold impactful YouTube thumbnail style Korean text overlay on the lower portion of the image';
  if (yellowText && whiteText) {
    const topText = isSwapped ? whiteText : yellowText;
    const botText = isSwapped ? yellowText : whiteText;
    const topColor = isSwapped ? 'bold white' : 'EXTRA LARGE bold golden-orange (#F5A623)';
    const botColor = isSwapped ? 'EXTRA LARGE bold golden-orange (#F5A623)' : 'bold white';
    const bigPos = isSwapped ? 'bottom' : 'top';
    ti += `. Top line reads "${topText}" in ${topColor} color with thick black outline stroke. Bottom line reads "${botText}" in ${botColor} color with thick black outline stroke. The ${bigPos} line (golden-orange one) should be about 1.5x larger font size. Both lines centered horizontally, extra bold weight, dramatic impact font style like popular YouTube thumbnails`;
  } else if (yellowText) {
    ti += `. Text reads "${yellowText}" in EXTRA LARGE bold golden-orange (#F5A623) color with thick black outline stroke, centered, extra bold weight, dramatic impact font style`;
  } else {
    ti += `. Text reads "${whiteText}" in bold white color with thick black outline stroke, centered, extra bold weight, dramatic impact font style`;
  }
  return prompt + ti;
}

// Restore review mode on startup
chrome.storage.local.get('mangoauto_review_mode').then(data => {
  reviewModeEnabled = data.mangoauto_review_mode || false;
});

// Clear any old corrupted storage data (prevents QuotaExceededError)
chrome.storage.local.remove('mangoauto_state').catch(() => {});

// Concurrent processing state
let concurrentCount = 1;
let promptDelay = 40;       // seconds between prompts in concurrent mode
let activeTasks = new Map(); // tabId → { item, index, status }
let pendingCompletions = 0;

// Pipeline mode state
let pipelineNextIdx = 0;

// 재업로드용 blob 캐시 (segmentIndex → Blob)
// URL 만료 후에도 재업로드 가능하도록 업로드 시점의 blob을 보관
const _reuploadBlobCache = new Map();
// 컷 번호 → {segmentId, expectPrompt}. 대기열을 만들 때 채우고, 업로드·재업로드가 같이 보낸다(2026-12-01).
const _uploadMeta = new Map();
function uploadMetaFor(segIdx, item) {
  if (item && item.segmentId != null) return { segmentId: item.segmentId, expectPrompt: item.expectPrompt };
  return _uploadMeta.get(segIdx) || null;
}

// ─── Side Panel: open on icon click ───
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// ═══════════════════════════════════════════════════════════════
//  네이버 발행글 자동 대조 (예약발행 대응)
// ═══════════════════════════════════════════════════════════════
//
// 문제: 예약발행을 걸면 그 시점에 글 주소가 없다. 그래서 확장이 채운 직후에는
//       '발행 완료' 로 표시할 수가 없고, 초안이 계속 목록에 남는다.
//
// 해결: 몇 시간마다 사장님 블로그의 최근 글 목록을 읽어 초안 제목과 대조하고,
//       확실히 일치하는 것만 자동으로 발행 완료 처리한다.
//
// ⚠️ 이건 '사장님 브라우저가 사장님 본인 블로그를 읽는' 것이다. 서버에서 긁지 않는다.
//    (blog.naver.com·rss.blog.naver.com 은 robots.txt 로 크롤러를 전부 차단한다.
//     서버가 대신 하려면 네이버 개발자센터에서 '검색' API 권한을 켜야 한다.)

const NAVER_BLOG_ID = 'mangoabba';
const BW_BASE = 'https://write.mangois.love';

const _normTitle = (t) => String(t || '')
  .replace(/<[^>]+>/g, '')
  .replace(/&[a-z]+;|&#\d+;/gi, '')
  .replace(/[\s\u3000]+/g, '')
  .replace(/[｜|\-–—~!?.,·:;'"“”‘’()\[\]{}]/g, '')
  .toLowerCase();

// 두 제목의 유사도 (문자 2-gram 자카드). 제목이 조금 손질돼도 잡히게.
function _titleSim(a, b) {
  const A = _normTitle(a), B = _normTitle(b);
  if (!A || !B) return 0;
  if (A === B) return 1;
  const gram = (s) => { const g = new Set(); for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2)); return g; };
  const ga = gram(A), gb = gram(B);
  let inter = 0;
  for (const x of ga) if (gb.has(x)) inter++;
  return inter / (ga.size + gb.size - inter);
}

// 최근 발행글 목록. 소스를 순서대로 시도하고 되는 것을 쓴다.
// (네이버가 구조를 바꿀 수 있으므로 어느 소스가 먹었는지 로그로 남긴다)
async function fetchNaverPostList() {
  const out = [];
  const tried = [];

  // ① 블로그 UI 가 쓰는 JSON (있으면 가장 안정적)
  try {
    const r = await fetch(`https://blog.naver.com/api/blogs/${NAVER_BLOG_ID}/post-list?categoryNo=0&itemCount=30&page=1`, { credentials: 'include' });
    tried.push(`json:${r.status}`);
    if (r.ok) {
      const j = await r.json();
      const arr = j?.result?.items || j?.items || j?.postList || [];
      for (const it of arr) {
        const logNo = it.logNo || it.postId || it.no;
        const title = it.titleWithInspectMessage || it.title || it.postTitle;
        if (logNo && title) out.push({ logNo: String(logNo), title, src: 'json' });
      }
    }
  } catch (e) { tried.push('json:err'); }

  // ② RSS (구조가 단순하고 잘 안 바뀐다)
  if (!out.length) {
    try {
      const r = await fetch(`https://rss.blog.naver.com/${NAVER_BLOG_ID}.xml`, { credentials: 'include' });
      tried.push(`rss:${r.status}`);
      if (r.ok) {
        const xml = await r.text();
        for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
          const b = m[1];
          const link = (b.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '';
          const title = (b.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || '';
          const logNo = (link.match(/(\d{6,})/) || [])[1];
          if (logNo && title) out.push({ logNo, title: title.trim(), src: 'rss' });
        }
      }
    } catch (e) { tried.push('rss:err'); }
  }

  // ③ 목록 페이지 HTML (마지막 수단)
  if (!out.length) {
    try {
      const r = await fetch(`https://blog.naver.com/PostList.naver?blogId=${NAVER_BLOG_ID}&currentPage=1`, { credentials: 'include' });
      tried.push(`html:${r.status}`);
      if (r.ok) {
        const html = await r.text();
        const seen = new Set();
        for (const m of html.matchAll(/logNo=(\d{6,})[^>]*>\s*([^<]{4,80})</g)) {
          if (seen.has(m[1])) continue;
          seen.add(m[1]);
          out.push({ logNo: m[1], title: m[2].trim(), src: 'html' });
        }
      }
    } catch (e) { tried.push('html:err'); }
  }

  return { posts: out, tried };
}

// 대조 대상 모으기 — 자동 대조와 '주소 일괄' 이 같은 데이터를 쓴다.
// 반환: { posts, free, items, tried, error }
//   posts : 블로그 최근 발행글 전부
//   free  : 그중 아직 어느 항목도 쓰지 않는 주소 (중복 배정 방지)
//   items : 주소가 필요한 항목 — generated 전부 + published 인데 주소가 빈 것
async function _naverMatchContext({ onlyBackfill = false } = {}) {
  // onlyBackfill: published 인데 주소만 빈 것만 모은다.
  //   ★2026-10-20 사고★ — '주소 일괄' 이 generated(아직 발행 안 한 초안)까지 끌어와
  //   한 번의 저장으로 29건을 전부 발행 처리했다. 유사도 0.03~0.09 짜리 엉뚱한 주소가 붙었고
  //   미발행 초안이 목록에서 통째로 사라졌다.
  //   주소를 채우는 화면은 ★이미 발행한 글★ 만 다뤄야 한다. 발행 여부 판단은 사람이 한다.
  const ctx = { posts: [], free: [], items: [], tried: '', error: '' };
  const { posts, tried } = await fetchNaverPostList();
  ctx.tried = tried.join(' ');
  ctx.posts = posts;
  if (!posts.length) {
    ctx.error = '발행글 목록을 못 읽었습니다 (네이버 로그인 상태를 확인하세요)';
    return ctx;
  }
  const isNaver = (it) => it.target === 'naver' || it.destination_id === 'naver_mango';
  for (const st of (onlyBackfill ? ['published'] : ['generated', 'published'])) {
    const wr = await fetch(`${BW_BASE}/api/work?status=${st}`, { credentials: 'include' });
    if (!wr.ok) { ctx.error = `블로그라이터 응답 ${wr.status}`; return ctx; }
    for (const it of ((await wr.json()).items || [])) {
      if (!isNaver(it)) continue;
      if (st === 'published' && it.published_url) continue;   // 이미 주소가 있으면 볼 일 없다
      ctx.items.push({ ...it, _backfill: st === 'published' });
    }
  }
  // 이미 다른 항목이 쓰는 주소는 후보에서 뺀다 (두 초안이 같은 글을 가져가는 사고 방지)
  const usedLogNo = new Set();
  try {
    const wr = await fetch(`${BW_BASE}/api/work?status=published`, { credentials: 'include' });
    if (wr.ok) for (const it of ((await wr.json()).items || [])) {
      if (!isNaver(it) || !it.published_url) continue;
      if (ctx.items.some((x) => x.id === it.id)) continue;
      const m = String(it.published_url).match(/(\d{6,})\s*$/);
      if (m) usedLogNo.add(m[1]);
    }
  } catch {}
  ctx.free = posts.filter((p) => !usedLogNo.has(String(p.logNo)));
  return ctx;
}


// ─── 주소 일괄 저장용 후보 수집 (2026-10-20) ─────────────────────────────────
// 왜 따로 만들었나 —
//   자동 대조는 유사도 0.85 이상만 붙인다. 실측: 자동으로 채워진 20건이 ★전부 1.0★ 이었다.
//   즉 제목을 그대로 두고 발행했을 때만 붙는다. 운영자가 제목을 다듬어 발행하면
//   점수가 떨어져 영영 안 붙고, 결국 손으로 주소를 넣게 된다 — 실측 '수동 확인' 48건.
//   그래서 ★점수와 무관하게 후보를 전부 보여주고 한 번에 저장★ 하는 길을 만든다.
// ⚠️ 0.5 미만도 버리지 않는다. 제목을 많이 고쳤을수록 점수가 낮은데, 그게 바로
//    사람이 눈으로 골라줘야 하는 경우다. 여기서 잘라내면 만든 의미가 없다.
async function collectNaverUrlCandidates() {
  const ctx = await _naverMatchContext({ onlyBackfill: true });
  const out = {
    posts: ctx.posts.length, free: ctx.free.length,
    tried: ctx.tried, error: ctx.error, items: [],
    freePosts: ctx.free.map((p) => ({
      logNo: String(p.logNo), title: p.title,
      url: `https://blog.naver.com/${NAVER_BLOG_ID}/${p.logNo}`,
    })),
  };
  if (ctx.error) return out;

  // 추천(기본 선택) 은 자동 대조와 같은 1:1 배정 규칙으로 정한다 — 서로 뒤바뀌지 않게.
  const pairs = [];
  for (const it of ctx.items) for (const p of ctx.free) {
    pairs.push({ it, p, sc: _titleSim(it.title, p.title) });
  }
  pairs.sort((a, b) => b.sc - a.sc);
  const takenItem = new Set(), takenPost = new Set(), bestOf = new Map();
  for (const pr of pairs) {
    if (takenItem.has(pr.it.id) || takenPost.has(pr.p.logNo)) continue;
    takenItem.add(pr.it.id); takenPost.add(pr.p.logNo);
    bestOf.set(pr.it.id, pr);
  }

  for (const it of ctx.items) {
    const cands = ctx.free
      .map((p) => ({
        logNo: String(p.logNo), title: p.title,
        url: `https://blog.naver.com/${NAVER_BLOG_ID}/${p.logNo}`,
        score: Math.round(_titleSim(it.title, p.title) * 100) / 100,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
    const rec = bestOf.get(it.id);
    out.items.push({
      id: it.id, title: it.title, note: it.note || '',
      backfill: !!it._backfill,
      target: it.target || 'naver',
      destination_id: it.destination_id || 'naver_mango',
      publish_mode: it.publish_mode || 'scheduled',
      recommend: rec ? String(rec.p.logNo) : (cands[0] ? cands[0].logNo : ''),
      recommendScore: rec ? Math.round(rec.sc * 100) / 100 : (cands[0] ? cands[0].score : 0),
      candidates: cands,
    });
  }
  out.items.sort((a, b) => b.recommendScore - a.recommendScore);
  return out;
}


// 고른 주소들을 한 번에 저장한다. rows: [{id,title,target,destination_id,publish_mode,url}]
async function saveNaverUrls(rows) {
  const res = { ok: 0, fail: 0, skipped: 0, errors: [] };
  // ★2026-10-20★ 이 함수는 '주소만 채우는' 일을 한다. 발행 여부를 바꾸지 않는다.
  //   화면에서 뭘 보내든 published 가 아닌 항목은 여기서 막는다 (이중 안전장치).
  let live = [];
  try {
    const wr = await fetch(`${BW_BASE}/api/work?status=published`, { credentials: 'include' });
    if (wr.ok) live = ((await wr.json()).items || []);
  } catch {}
  const publishedIds = new Set(live.map((x) => String(x.id)));
  for (const r of (rows || [])) {
    if (!r || !r.id || !r.url) { res.fail++; continue; }
    if (!publishedIds.has(String(r.id))) {
      res.skipped++;
      res.errors.push(`${r.title || r.id}: 발행 표시가 안 된 글이라 건너뜀`);
      continue;
    }
    try {
      // ⚠️ upsertWorkItem 의 UPDATE 는 target·destination_id·title 에 COALESCE 를 안 쓴다.
      //    같이 보내지 않으면 지워진다. (popup 쪽 수동 저장과 같은 이유)
      const up = await fetch(`${BW_BASE}/api/work`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: r.id, target: r.target || 'naver',
          destination_id: r.destination_id || 'naver_mango',
          title: r.title, status: 'published',
          published_url: r.url,
          publish_mode: r.publish_mode || 'scheduled',
          note: `일괄 저장${r.score != null ? ` · 유사도 ${r.score}` : ''}`,
        }),
      });
      if (up.ok) res.ok++; else { res.fail++; res.errors.push(`${r.id}: HTTP ${up.status}`); }
    } catch (e) {
      res.fail++; res.errors.push(`${r.id}: ${e && e.message || e}`);
    }
  }
  broadcastLog(`[주소 일괄] ${res.ok}건 저장`
               + (res.fail ? ` · 실패 ${res.fail}건` : '')
               + (res.skipped ? ` · 건너뜀 ${res.skipped}건(발행 표시 안 됨)` : ''),
               (res.fail || res.skipped) ? 'warn' : 'info');
  return res;
}


// 초안 ↔ 발행글 대조. 확실한 것만 자동 처리한다.
// minScore 0.75 는 '강아지 …' 로 시작하는 제목들을 잘못 붙였다. 0.85 로 올리고
// 0.5~0.85 는 '애매' 로 남겨 사람이 확인한다(패널에서 주소를 직접 넣을 수 있다).
// 제목을 고쳐 발행하면 0.85 를 못 넘어 영영 안 붙는다 → 그건 '주소 일괄' 로 처리한다.
async function matchPublishedNaverPosts({ minScore = 0.85, apply = true } = {}) {
  const report = { posts: 0, drafts: 0, matched: [], unsure: [], tried: '', error: '' };
  try {
    // 대상·후보 모으기는 '주소 일괄' 과 공유한다 (_naverMatchContext)
    const ctx = await _naverMatchContext();
    report.tried = ctx.tried;
    report.posts = ctx.posts.length;
    if (ctx.error) {
      report.error = ctx.error;
      broadcastLog(`[네이버 대조] ${report.error} — 시도: ${report.tried}`, 'warn');
      return report;
    }
    const items = ctx.items;
    const free = ctx.free;
    report.drafts = items.length;
    report.backfill = items.filter((i) => i._backfill).length;
    report.postsFree = free.length;

    const pairs = [];
    for (const it of items) {
      for (const p of free) {
        const sc = _titleSim(it.title, p.title);
        if (sc >= 0.5) pairs.push({ it, p, sc });
      }
    }
    pairs.sort((a, b) => b.sc - a.sc);

    const takenItem = new Set(), takenPost = new Set();
    const picks = [];
    for (const pr of pairs) {
      if (takenItem.has(pr.it.id) || takenPost.has(pr.p.logNo)) continue;
      takenItem.add(pr.it.id); takenPost.add(pr.p.logNo);
      picks.push(pr);
    }

    for (const { it, p: best, sc: bestScore } of picks) {
      const row = {
        id: it.id, draftTitle: it.title, postTitle: best.title,
        url: `https://blog.naver.com/${NAVER_BLOG_ID}/${best.logNo}`,
        score: Math.round(bestScore * 100) / 100,
        backfill: !!it._backfill,
      };
      if (bestScore >= minScore) {
        if (apply) {
          const up = await fetch(`${BW_BASE}/api/work`, {
            method: 'POST', credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: it.id, target: it.target || 'naver',
              destination_id: it.destination_id || 'naver_mango',
              title: it.title, status: 'published',
              published_url: row.url,
              publish_mode: it.publish_mode || 'scheduled',
              // 유사도와 매칭된 글 제목을 남긴다. 잘못 매칭됐을 때 이걸 보고 판단한다.
              note: `${it._backfill ? (it.note || '예약발행') + ' → ' : ''}자동대조 유사도 ${row.score} · "${String(best.title).slice(0, 40)}"`,
            }),
          });
          row.applied = up.ok;
        }
        report.matched.push(row);
      } else if (bestScore >= 0.5) {
        report.unsure.push(row);
      }
    }

    const n = report.matched.length;
    broadcastLog(`[네이버 대조] 발행글 ${report.posts}건(미사용 ${report.postsFree}건) · 대상 ${report.drafts}건(주소대기 ${report.backfill}건) → ${n}건 처리` +
                 (report.unsure.length ? ` (애매 ${report.unsure.length}건은 그대로 둠)` : ''), n ? 'info' : 'info');
    for (const m of report.matched) broadcastLog(`  ✓${m.backfill ? '[주소채움]' : ''} ${m.draftTitle.slice(0, 26)} → ${m.url} (유사도 ${m.score})`, 'info');
    for (const m of report.unsure) broadcastLog(`  ? ${m.draftTitle.slice(0, 28)} ~ ${m.postTitle.slice(0, 28)} (유사도 ${m.score}) — 수동 확인`, 'warn');
    return report;
  } catch (e) {
    report.error = String(e && e.message || e);
    broadcastLog(`[네이버 대조] 오류 — ${report.error}`, 'error');
    return report;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  니치 분석 — 네이버 블로그 검색 상위 글의 제목을 모아온다
//
//  왜 확장이 하나
//    네이버 robots.txt 는 blog.naver.com 과 search.naver.com 에 대해 ClaudeBot 을
//    명시적으로 금지한다. 그래서 서버에서 검색결과를 긁을 수 없다.
//    사용자 브라우저에서 사용자 세션으로 보는 건 그냥 검색하는 것과 같으므로,
//    수집은 여기서 하고 서버에는 결과만 보낸다.
//
//  왜 방어적으로 짜나
//    네이버 검색 DOM 은 자주 바뀐다. 선택자 하나에 의존하면 어느 날 조용히 0건이 된다.
//    그래서 여러 선택자를 순서대로 시도하고, 전부 실패하면 blog.naver.com 링크를
//    훑는 일반 경로로 떨어진다. 어느 경로로 잡았는지 함께 돌려줘 진단할 수 있게 한다.
// ─────────────────────────────────────────────────────────────────────────────

const NICHE_SEARCH_URL = (kw) =>
  `https://search.naver.com/search.naver?ssc=tab.blog.all&sm=tab_jum&query=${encodeURIComponent(kw)}`;

// 검색 결과 페이지에서 실행된다(주입 함수라 바깥 스코프를 쓸 수 없다).
function _extractNaverBlogSerp(limit) {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const out = [];
  let via = '';

  // ① 최신 구조 — 결과 카드마다 제목 링크와 블로그명이 함께 있다
  const CARD = ['.view_wrap', '.total_wrap', 'li.bx', '.detail_box'];
  for (const sel of CARD) {
    const cards = Array.from(document.querySelectorAll(sel));
    if (cards.length < 3) continue;
    for (const c of cards) {
      const a = c.querySelector('a.title_link, a.link_tit, .title_area a, .total_tit a');
      if (!a) continue;
      const href = a.href || '';
      if (!/blog\.naver\.com|blog\.me/.test(href)) continue;
      const blog = clean((c.querySelector('.name, .user_info a, .sub_name, .elss') || {}).textContent);
      const date = clean((c.querySelector('.sub_time, .date, .time') || {}).textContent);
      out.push({ title: clean(a.textContent), url: href.split('?')[0], blog, date });
      if (out.length >= limit) break;
    }
    if (out.length) { via = sel; break; }
  }

  // ② 실패하면 blog.naver.com 링크를 직접 훑는다
  if (!out.length) {
    const seen = new Set();
    for (const a of document.querySelectorAll('a[href*="blog.naver.com"]')) {
      const t = clean(a.textContent);
      // 제목 링크만 남긴다 — 너무 짧거나 UI 문구인 것은 버린다
      if (t.length < 8 || /더보기|블로그 홈|바로가기|이웃추가/.test(t)) continue;
      const url = (a.href || '').split('?')[0];
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({ title: t, url, blog: '', date: '' });
      if (out.length >= limit) break;
    }
    if (out.length) via = 'a[href*=blog.naver.com]';
  }

  return { ok: !!out.length, via, count: out.length, items: out,
           pageTitle: document.title, url: location.href };
}

// 키워드 하나를 검색해 상위 제목을 긁는다. 탭은 백그라운드로 열고 바로 닫는다.
async function scanOneKeyword(kw, limit = 10) {
  let tab = null;
  try {
    tab = await chrome.tabs.create({ url: NICHE_SEARCH_URL(kw), active: false });
    // 로드 완료를 기다린다 (검색 결과는 스크립트로 그려지는 부분이 있어 여유를 둔다)
    await new Promise((resolve) => {
      const done = (id, info) => {
        if (id === tab.id && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(done);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(done);
      setTimeout(() => { chrome.tabs.onUpdated.removeListener(done); resolve(); }, 12000);
    });
    await new Promise((r) => setTimeout(r, 1200));

    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: _extractNaverBlogSerp,
      args: [limit],
    });
    return { keyword: kw, ...(res && res.result ? res.result : { ok: false, error: '주입 실패' }) };
  } catch (e) {
    return { keyword: kw, ok: false, error: String((e && e.message) || e) };
  } finally {
    if (tab && tab.id) { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
  }
}

// 키워드 여러 개를 순서대로 훑고 결과를 블로그라이터에 보낸다.
async function scanNaverNiche({ keywords = [], limit = 10, save = true } = {}) {
  const report = { scanned: 0, total: 0, results: [], errors: [] };
  for (const kw of keywords) {
    const r = await scanOneKeyword(kw, limit);
    report.scanned++;
    if (r.ok) { report.total += r.count; report.results.push(r); }
    else report.errors.push(`${kw}: ${r.error || '결과 없음'}`);
    broadcastLog(`[니치] "${kw}" ${r.ok ? `${r.count}건 (${r.via})` : `실패 — ${r.error || '결과 없음'}`}`,
                 r.ok ? 'info' : 'warn');
    // 연속 요청으로 보이지 않게 사이를 둔다
    await new Promise((x) => setTimeout(x, 1500 + Math.floor(Math.random() * 1200)));
  }

  if (save && report.results.length) {
    try {
      const resp = await fetch(`${BW_BASE}/api/niche/observe`, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ site: 'naver', results: report.results }),
      });
      report.saved = resp.ok;
      if (!resp.ok) report.errors.push(`저장 실패 ${resp.status}`);
    } catch (e) {
      report.errors.push(`저장 실패 ${e.message}`);
    }
  }
  return report;
}

// 3시간마다 알아서 대조한다. 브라우저가 켜져 있는 동안만 돈다.
chrome.alarms.create('naverMatch', { periodInMinutes: 180, delayInMinutes: 3 });

// ─── Keepalive + Watchdog via chrome.alarms ───
chrome.alarms.create('keepalive', { periodInMinutes: 0.4 });
let _lastStateChange = Date.now();
let _lastWatchdogGenId = -1;  // 세대 ID 추적 (상태 이름 대신)

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'naverMatch') {
    await matchPublishedNaverPosts({});
    return;
  }
  if (alarm.name === 'keepalive') {
    // Watchdog: GENERATING/DOWNLOADING/UPLOADING 상태가 너무 오래 지속되면 에러 처리
    const state = sm.state;
    const stuckStates = [AutoState.GENERATING, AutoState.DOWNLOADING, AutoState.UPLOADING];

    // 세대 ID가 바뀌면 타이머 리셋 (새 아이템 시작됨)
    if (_generationId !== _lastWatchdogGenId) {
      _lastStateChange = Date.now();
      _lastWatchdogGenId = _generationId;
    }

    if (stuckStates.includes(state)) {
      // 타임아웃 계산: 비디오는 길게 (10분), 이미지는 5분
      const isVideo = sm.mediaType === 'video';
      const maxStuckMs = isVideo ? 600000 : 300000; // 10분 / 5분
      const elapsed = Date.now() - _lastStateChange;

      if (elapsed > maxStuckMs) {
        broadcastLog(`Watchdog: ${state} 상태 ${Math.round(elapsed/1000)}초 경과 (genId=${_generationId}) → 강제 에러 처리`, 'error');

        // 현재 아이템 실패 처리 후 다음으로 진행
        const item = sm.currentItem;
        sm.results.push({
          success: false,
          index: sm._resultIndex?.() ?? sm.currentIndex,
          segmentIndex: item?.segmentIndex,
          error: `Watchdog timeout (${Math.round(elapsed/1000)}s stuck in ${state})`
        });
        sm.transition(AutoState.COOLDOWN);
        _lastStateChange = Date.now();
        broadcastState(getExtendedSnapshot());
        await handleCooldownAndNext();
      }
    }
  }
});

// ─── State broadcast (safe, no onChange callback) ───
function broadcastState(snapshot) {
  try {
    chrome.runtime.sendMessage({ type: 'STATE_UPDATE', data: snapshot }).catch(() => {});
  } catch (e) { /* sidepanel not open */ }
}

function broadcastLog(text, level = 'info') {
  try {
    chrome.runtime.sendMessage({ type: 'LOG', text, level }).catch(() => {});
  } catch (e) { /* sidepanel not open */ }
}

// Extended snapshot: includes pipeline active indices
function getExtendedSnapshot() {
  const snapshot = sm.getSnapshot();
  if (concurrentCount > 1 && activeTasks.size > 0) {
    snapshot.activeIndices = [...activeTasks.values()].map(t => t.index);
  }
  return snapshot;
}

// ─── LLM 프롬프트 수정 (검열 회피) ───
const CENSORSHIP_PATTERNS = [
  // EN
  'safety', 'blocked', 'policy', 'harmful', 'inappropriate', 'violat',
  'prohibited', 'not allowed', 'content filter', 'moderat',
  'responsible ai', 'generation failed', 'MEDIA_GENERATION_STATUS_FAILED',
  'could not generate', 'unable to generate', 'error generating',
  'invalid argument',
  // KO
  '생성 실패', '생성에 실패', '생성할 수 없', '안전', '차단', '정책', '부적절',
  // TH (태국어)
  'ล้มเหลว', 'ผิดพลาด', 'ไม่สามารถสร้าง', 'ไม่ปลอดภัย', 'ถูกบล็อก', 'นโยบาย', 'ไม่เหมาะสม', 'ละเมิด',
  // VI (베트남어)
  'thất bại', 'không thể tạo', 'không an toàn', 'đã chặn', 'bị chặn', 'chính sách', 'không phù hợp', 'vi phạm'
];

function isCensorshipError(errorMsg, errorCode) {
  const combined = `${errorMsg || ''} ${errorCode || ''}`.toLowerCase();
  return CENSORSHIP_PATTERNS.some(p => combined.includes(p));
}

async function callKieApi(model, apiKey, prompt) {
  const url = `https://api.kie.ai/${model}/v1/chat/completions`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messages: [
        {
          role: 'system',
          content: `당신은 AI 이미지/영상 생성 프롬프트 수정 전문가입니다. 사용자의 프롬프트가 Google의 콘텐츠 정책으로 거부되었습니다.

수정 규칙:
1. 외형(인물 묘사, 의상, 헤어스타일, 체형 등)은 절대 변경하지 마세요.
2. 나이/연령 표현은 최대한 비슷하게 유지하세요. 나이 자체가 검열 원인이면 가장 가까운 허용 연령으로 최소한만 조정하세요 (예: "teenager" → "young adult", "10대" → "20대 초반"). 나이를 삭제하거나 크게 올리지 마세요.
3. 장소, 배경, 분위기, 조명, 카메라 앵글은 그대로 유지하세요.
4. 오직 검열에 걸릴 수 있는 표현(폭력, 선정성, 혐오 관련)만 최소한으로 수정하세요.
5. 가능하면 문제가 되는 단어 1~2개만 부드러운 동의어로 교체하세요.
6. 프롬프트의 전체 길이와 구조를 유지하세요. 내용을 삭제하거나 요약하지 마세요.
7. 수정된 프롬프트만 출력하세요. 설명, 부연, 따옴표 없이 프롬프트 텍스트만 반환하세요.`
        },
        {
          role: 'user',
          content: `다음 프롬프트가 거부되었습니다. 수정해주세요:\n\n${prompt}`
        }
      ],
      stream: false
    })
  });
  if (!resp.ok) {
    const errData = await resp.json().catch(() => ({}));
    throw new Error(`KIE API ${model} error ${resp.status}: ${errData.error?.message || resp.statusText}`);
  }
  const data = await resp.json();
  const content = data.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error('LLM returned empty response');
  return content;
}

async function rewritePromptWithLLM(prompt, apiKey) {
  // 1차: Gemini 3 Pro
  try {
    broadcastLog('LLM 프롬프트 수정 중 (Gemini 3 Pro)...', 'info');
    const rewritten = await callKieApi('gemini-3-pro', apiKey, prompt);
    broadcastLog(`프롬프트 수정 완료: "${rewritten.substring(0, 60)}..."`, 'info');
    return rewritten;
  } catch (err) {
    broadcastLog(`Gemini 실패: ${err.message}, Claude로 폴백`, 'warn');
  }
  // 2차: Claude Opus 4.5
  try {
    broadcastLog('LLM 프롬프트 수정 중 (Claude Opus 4.5)...', 'info');
    const rewritten = await callKieApi('claude-opus-4-5', apiKey, prompt);
    broadcastLog(`프롬프트 수정 완료: "${rewritten.substring(0, 60)}..."`, 'info');
    return rewritten;
  } catch (err) {
    broadcastLog(`Claude도 실패: ${err.message}`, 'error');
    return null;
  }
}

// Generation timeout (content script timeout + 2분 안전 버퍼)
function getGenerationTimeoutMs() {
  let base;
  if (sm.platform === 'flow') {
    // 비디오 모드는 frameDuration 사용, 이미지 모드는 flowTimeout 사용
    const fv = automationSettings?.flowVideo || automationSettings?.veo;
    if (sm.mediaType === 'video') {
      base = (fv?.frameDuration || 10) * 60 * 1000;
    } else {
      base = (automationSettings?.flowTimeout || 3) * 60 * 1000;
    }
  } else {
    base = (automationSettings?.grok?.timeout || 5) * 60 * 1000;
  }
  return base + 2 * 60 * 1000;
}

// ─── Trusted Click via chrome.debugger (CDP Input.dispatchMouseEvent) ───
// React/Slate 가 e.isTrusted 체크하는 보안 모드 페이지 (e.g. Google Flow) 대응.
//
// ⚠️ 봇 감지 회피 (2026-05 조사 반영):
//   · Google Flow 는 "디버거가 부착된 상태" 자체를 감지 (debugger; 타이밍 테스트 등).
//     → 부착을 유지하면 수동 작업 중에도 "비정상 활동" 경고. 따라서 **클릭마다
//       attach → click → 즉시 detach** 로 부착 시간을 ~300ms 로 최소화.
//   · CDP Runtime.enable 은 안 보냄 (Input 도메인만) — 클래식 CDP 감지 회피.
//   · 좌표/타이밍 jitter + human-like 다단계 mouseMoved 로 로봇 패턴 완화.
//
// 사용: { type: 'DEBUGGER_TRUSTED_CLICK', x: 123, y: 456 }
// 응답: { ok: true } 또는 { ok: false, error: '...' }
const _debuggerAttachedTabs = new Set();
const _delay = (ms) => new Promise(r => setTimeout(r, ms));
const _rand = (min, max) => min + Math.random() * (max - min);

async function detachDebuggerSafe(tabId) {
  if (!_debuggerAttachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.detach({ tabId });
  } catch (_) {}
  _debuggerAttachedTabs.delete(tabId);
}

async function ensureDebuggerAttached(tabId) {
  // ⚠️ persistent attach — 한 번 붙이면 자동화 세션 동안 유지.
  //    (예전 성공 버전이 이 방식. 클릭 직후 즉시 detach 하면 Flow 의 클릭 핸들러/
  //     전송 fetch 가 처리되기 전에 디버거 세션이 끊겨 전송이 무시됨.)
  if (_debuggerAttachedTabs.has(tabId)) return true;
  broadcastLog(`[CDP] debugger.attach 시도 (tab ${tabId})...`, 'info');
  await chrome.debugger.attach({ tabId }, '1.3');
  _debuggerAttachedTabs.add(tabId);
  broadcastLog('[CDP] attach 성공 (노란 디버깅 배너 유지 — 정상). 자동화 끝나면 자동 해제', 'info');
  return true;
}

async function trustedClickAt(tabId, x, y) {
  // 좌표 jitter — 매번 버튼 정중앙 클릭하는 로봇 패턴 회피 (버튼 중앙 ±7px)
  const jx = Math.round(x + _rand(-7, 7));
  const jy = Math.round(y + _rand(-7, 7));
  const target = { tabId };
  try {
    // 이미 붙어있으면 재사용, 아니면 attach (persistent — detach 안 함)
    await ensureDebuggerAttached(tabId);
    broadcastLog(`[CDP] trusted click 발사 (좌표 ${jx},${jy})`, 'info');

    // human-like 접근: 먼 지점 → 가까운 지점 → 타겟 (직선 텔레포트 회피)
    const path = [
      { x: jx - _rand(30, 55), y: jy - _rand(20, 40) },
      { x: jx - _rand(8, 18),  y: jy - _rand(4, 12)  },
      { x: jx, y: jy },
    ];
    for (const p of path) {
      await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: Math.round(p.x), y: Math.round(p.y), button: 'none', buttons: 0,
      });
      await _delay(_rand(18, 45));
    }
    await _delay(_rand(40, 90));  // 도착 후 살짝 머뭇

    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mousePressed', x: jx, y: jy, button: 'left', buttons: 1, clickCount: 1,
    });
    await _delay(_rand(55, 110));  // human click hold time (랜덤)
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: jx, y: jy, button: 'left', buttons: 0, clickCount: 1,
    });
    await _delay(_rand(30, 60));
    broadcastLog('[CDP] trusted click 완료 (mousePressed/Released 전송됨, 디버거 유지)', 'info');
    // 🔑 detach 하지 않음 — persistent attach. 자동화 종료/탭 닫힘 시에만 해제.
  } catch (e) {
    // attach 실패 시 가장 흔한 원인 진단 메시지
    const m = String(e && e.message || e);
    if (/devtools|already attached|another debugger|cannot attach/i.test(m)) {
      broadcastLog(`[CDP] attach 실패: DevTools(F12) 또는 다른 디버거가 이 탭을 점유 중입니다. F12 닫고 재시도하세요. (${m})`, 'error');
    } else if (/permission|not allowed|Debugger is not allowed/i.test(m)) {
      broadcastLog(`[CDP] attach 실패: debugger 권한 미승인. 확장 제거 후 재설치 필요. (${m})`, 'error');
    } else {
      broadcastLog(`[CDP] attach/click 실패: ${m}`, 'error');
    }
    // 클릭 단계에서 실패하면 세션이 깨졌을 수 있으니 정리 후 다음 시도 때 재attach.
    await detachDebuggerSafe(tabId);
    throw e;
  }
}

// ─── CDP trusted Enter 키 — 수동 Enter 가 생성 발동되는 게 확인됨.
//     합성 KeyboardEvent(isTrusted=false)는 Flow 가 무시 → CDP 로 진짜 Enter 발사.
//     포커스는 content script 가 에디터에 미리 줘둠 → 포커스된 요소로 키 전달됨.
async function trustedEnterKey(tabId) {
  const target = { tabId };
  await ensureDebuggerAttached(tabId);
  const ENTER = { windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, code: 'Enter', key: 'Enter', text: '\r', unmodifiedText: '\r' };
  broadcastLog('[CDP] trusted Enter 키 발사 (수동 Enter 와 동일 경로)', 'info');
  await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ENTER });
  await _delay(_rand(18, 40));
  await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'char', ...ENTER });
  await _delay(_rand(30, 70));
  await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', ...ENTER });
  await _delay(_rand(20, 50));
  broadcastLog('[CDP] trusted Enter 완료 (디버거 유지)', 'info');
}

// 탭 닫힐 때 디버거 자동 detach
chrome.tabs.onRemoved.addListener((tabId) => {
  _debuggerAttachedTabs.delete(tabId);
});

// ─── Video Blob 검증 — Flow 가 가끔 반환하는 "0초 정지 프레임" 영상 차단 ───
// Service worker 컨텍스트에선 <video> 요소 못 만들어서 MP4 atom 직접 파싱.
// 검증 기준:
//   1. blob.size < 30KB → 거의 확실 손상
//   2. mvhd atom 에서 duration / timescale 추출 → 1.5초 미만 reject
async function validateVideoBlob(blob) {
  const MIN_SIZE = 30 * 1024;      // 30KB
  const MIN_DURATION_SEC = 1.5;
  if (!blob || blob.size === 0) return { valid: false, reason: 'empty', duration: 0 };
  if (blob.size < MIN_SIZE)        return { valid: false, reason: `size<${MIN_SIZE}B`, duration: 0 };

  try {
    const headBytes = Math.min(blob.size, 1024 * 1024);  // 첫 1MB 안에 mvhd 있을 확률 매우 높음
    const buf = await blob.slice(0, headBytes).arrayBuffer();
    const dv = new DataView(buf);
    // mvhd atom 찾기 — "mvhd" 4바이트 시그니처
    for (let i = 0; i < dv.byteLength - 32; i++) {
      if (dv.getUint8(i)     === 0x6d &&   // m
          dv.getUint8(i + 1) === 0x76 &&   // v
          dv.getUint8(i + 2) === 0x68 &&   // h
          dv.getUint8(i + 3) === 0x64) {   // d
        // mvhd box: version(1) flags(3) [v0: creation(4) modification(4) timescale(4) duration(4)]
        //                                [v1: creation(8) modification(8) timescale(4) duration(8)]
        const version = dv.getUint8(i + 4);
        let timescale, duration;
        if (version === 0) {
          timescale = dv.getUint32(i + 16);
          duration = dv.getUint32(i + 20);
        } else if (version === 1) {
          timescale = dv.getUint32(i + 24);
          duration = Number(dv.getBigUint64(i + 28));
        } else {
          continue;
        }
        if (timescale > 0) {
          const sec = duration / timescale;
          if (sec < MIN_DURATION_SEC) {
            return { valid: false, reason: `duration<${MIN_DURATION_SEC}s`, duration: sec };
          }
          return { valid: true, duration: sec };
        }
      }
    }
    // mvhd 못 찾음 — webm 등 다른 컨테이너 또는 비정상 파일.
    // 크기 충분히 크면 통과 (false negative 보다 false positive 가 더 안 좋음)
    return { valid: true, reason: 'mvhd-not-found (size ok)', duration: 0 };
  } catch (e) {
    // 파싱 에러 — 크기 통과했으면 일단 진행
    return { valid: true, reason: `parse-error: ${e.message}`, duration: 0 };
  }
}

// ─── Message Router ───
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender).then(sendResponse).catch(err => {
    sendResponse({ error: err.message });
  });
  return true;
});

async function handleMessage(msg, sender) {
  switch (msg.type) {
    // ── 네이버 에디터 CDP 신뢰 입력 ──
    // 합성 paste / execCommand 가 둘 다 막힐 때만 쓴다. 포커스는 content script 가
    // 미리 잡아두므로 focused element 로 그대로 들어간다.
    // Input.insertText 는 사람이 IME 로 확정 입력한 것과 같은 경로다.
    case 'NAVER_CDP_TEXT':
      try {
        if (!msg.tabId) return { ok: false, error: 'tabId 없음' };
        await ensureDebuggerAttached(msg.tabId);
        const target = { tabId: msg.tabId };
        // 한 번에 다 넣으면 에디터가 렌더를 못 따라오는 경우가 있어 줄 단위로 넣고
        // 줄바꿈은 신뢰 Enter 로 만든다 (insertText 는 개행을 문단으로 안 바꾼다).
        const lines = String(msg.text || '').split('\n');
        // ★맨 URL 줄은 천천히 넣는다.
        //   네이버는 '주소를 치고 Enter' 하면 알아서 링크 카드(썸네일·제목·설명)로 바꿔준다.
        //   사람이 쓸 때와 같은 경로다. 툴바 링크 버튼을 쓸 필요가 없다.
        //   전에는 Enter 후 20~45ms 만 기다려서, 네이버가 대상 페이지를 읽어오기 전에
        //   다음 줄을 쳐버렸다. 그래서 어떤 건 카드가 되고 어떤 건 주소 글자로 남았다.
        const isUrl = (l) => /^https?:\/\/\S+$/.test(l.trim());
        let urlLines = 0;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const url = isUrl(line);
          if (line) {
            await chrome.debugger.sendCommand(target, 'Input.insertText', { text: line });
            // 주소를 다 치고 나면 에디터가 인식할 틈을 준다
            await _delay(url ? _rand(500, 700) : _rand(12, 30));
          }
          if (i < lines.length - 1) {
            await trustedEnterKey(msg.tabId);
            if (url) {
              // 카드로 바뀌는 데 네이버가 대상 페이지를 읽어온다. 넉넉히 기다린다.
              urlLines++;
              await _delay(msg.linkWaitMs || 2400);
            } else {
              await _delay(_rand(20, 45));
            }
          }
        }
        broadcastLog(`[네이버] CDP 입력 완료 (${lines.length}줄${urlLines ? `, 주소 ${urlLines}줄은 카드 변환 대기` : ''})`, 'info');
        return { ok: true, lines: lines.length, urlLines };
      } catch (e) {
        const m = String(e && e.message || e);
        broadcastLog(`[네이버] CDP 입력 실패: ${m}`, 'error');
        return { ok: false, error: m };
      }

    // 특수 키 하나 — 선택된 줄을 지울 때(Backspace) 쓴다.
    case 'NAVER_CDP_KEY':
      try {
        if (!msg.tabId) return { ok: false, error: 'tabId 없음' };
        await ensureDebuggerAttached(msg.tabId);
        const MAP = {
          Backspace: { windowsVirtualKeyCode: 8,  code: 'Backspace', key: 'Backspace' },
          Delete:    { windowsVirtualKeyCode: 46, code: 'Delete',    key: 'Delete' },
          Escape:    { windowsVirtualKeyCode: 27, code: 'Escape',    key: 'Escape' },
          Tab:       { windowsVirtualKeyCode: 9,  code: 'Tab',       key: 'Tab', text: '\t' },
          // ★2026-10-31 추가★ — 표에 안 들어간 줄을 '기존 줄 가운데' 가 아니라
          //   줄 끝으로 가서(End) 새 줄을 만들어(Enter) 쓰기 위해 필요하다.
          //   없던 키를 보내면 '모르는 키' 로 조용히 실패하고, 그러면 또 줄 중간에 박힌다.
          End:       { windowsVirtualKeyCode: 35, code: 'End',       key: 'End' },
          Home:      { windowsVirtualKeyCode: 36, code: 'Home',      key: 'Home' },
          Enter:     { windowsVirtualKeyCode: 13, code: 'Enter',     key: 'Enter', text: '\r' },
        };
        const k = MAP[msg.key];
        if (!k) return { ok: false, error: '모르는 키: ' + msg.key };
        const t = { tabId: msg.tabId };
        await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', nativeVirtualKeyCode: k.windowsVirtualKeyCode, ...k });
        await _delay(_rand(20, 45));
        await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', { type: 'keyUp', nativeVirtualKeyCode: k.windowsVirtualKeyCode, ...k });
        await _delay(_rand(25, 55));
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }

    // ─── 파일 선택창 가로채기 ───
    // 네이버는 '사진' 버튼을 눌러야 input[type=file] 을 만든다. 그런데 그 버튼은
    // OS 파일 대화상자를 띄워 브라우저를 멈춘다(1차 시도에서 겪음).
    // CDP Page.setInterceptFileChooserDialog 를 켜면 대화상자가 아예 뜨지 않고
    // input 만 DOM 에 남는다 → 거기에 DataTransfer 로 파일을 밀어넣을 수 있다.
    // 사용자가 관찰한 '파일창이 열려 있을 때는 첨부가 잘 됐다' 가 이 경로를 가리켰다.
    case 'NAVER_FILECHOOSER': {
      try {
        if (!msg.tabId) return { ok: false, error: 'tabId 없음' };
        await ensureDebuggerAttached(msg.tabId);
        const t = { tabId: msg.tabId };
        try { await chrome.debugger.sendCommand(t, 'Page.enable'); } catch (_) {}
        await chrome.debugger.sendCommand(t, 'Page.setInterceptFileChooserDialog', { enabled: !!msg.enabled });
        broadcastLog(`[네이버] 파일 선택창 가로채기 ${msg.enabled ? 'ON' : 'OFF'}`, 'info');
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }
    }

    // 사람처럼 드래그해서 한 줄을 선택한다.
    // ⚠️ Range 로 만든 선택은 에디터가 무시한다(굵게 0/7 이던 이유). 진짜 마우스로
    //    긋어야 에디터가 자기 선택 상태로 받아들인다.
    case 'NAVER_CDP_SELECT':
      try {
        if (!msg.tabId) return { ok: false, error: 'tabId 없음' };
        await ensureDebuggerAttached(msg.tabId);
        const t = { tabId: msg.tabId };
        const send = (p) => chrome.debugger.sendCommand(t, 'Input.dispatchMouseEvent', p);
        await send({ type: 'mouseMoved', x: msg.x1, y: msg.y1, button: 'none', buttons: 0 });
        await _delay(_rand(20, 45));
        await send({ type: 'mousePressed', x: msg.x1, y: msg.y1, button: 'left', buttons: 1, clickCount: 1 });
        await _delay(_rand(30, 60));
        // 중간을 한 번 거쳐 간다 (한 번에 점프하면 선택이 안 잡히는 경우가 있다)
        await send({ type: 'mouseMoved', x: Math.round((msg.x1 + msg.x2) / 2), y: Math.round((msg.y1 + msg.y2) / 2), button: 'left', buttons: 1 });
        await _delay(_rand(20, 40));
        await send({ type: 'mouseMoved', x: msg.x2, y: msg.y2, button: 'left', buttons: 1 });
        await _delay(_rand(30, 55));
        await send({ type: 'mouseReleased', x: msg.x2, y: msg.y2, button: 'left', buttons: 0, clickCount: 1 });
        await _delay(_rand(40, 80));
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }

    // 선택된 글자에 진짜 Ctrl+B. execCommand('bold') 가 에디터에 막힐 때 쓴다.
    // 선택은 content script 가 미리 잡아둔다 — CDP 키는 현재 선택에 작용한다.
    case 'NAVER_CDP_BOLD':
      try {
        if (!msg.tabId) return { ok: false, error: 'tabId 없음' };
        await ensureDebuggerAttached(msg.tabId);
        const t = { tabId: msg.tabId };
        const B = { windowsVirtualKeyCode: 66, nativeVirtualKeyCode: 66, code: 'KeyB', key: 'b', modifiers: 2 };
        await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...B });
        await _delay(_rand(20, 45));
        await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', { type: 'keyUp', ...B });
        await _delay(_rand(25, 55));
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }

    // ★2026-10-31★ 전체 선택 — 가운데 정렬은 본문을 통째로 선택한 뒤 툴바를 눌러야 한다.
    //   ⚠️ Range 로 만든 선택은 네이버 에디터가 무시한다(볼드에서 이미 물렸다).
    //      그래서 여기도 ★진짜 키 입력★ 으로 보낸다. 포커스가 본문에 있어야 본문만 잡힌다.
    case 'NAVER_CDP_SELECTALL':
      try {
        if (!msg.tabId) return { ok: false, error: 'tabId 없음' };
        await ensureDebuggerAttached(msg.tabId);
        const t = { tabId: msg.tabId };
        const A = { windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, code: 'KeyA', key: 'a', modifiers: 2 };
        await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...A });
        await _delay(_rand(20, 45));
        await chrome.debugger.sendCommand(t, 'Input.dispatchKeyEvent', { type: 'keyUp', ...A });
        await _delay(_rand(25, 55));
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e && e.message || e) };
      }

    case 'NAVER_MATCH_PUBLISHED':
      return await matchPublishedNaverPosts({ apply: msg.apply !== false });

    // 주소 일괄 — 후보를 점수 없이 전부 돌려주고(사람이 고른다), 고른 것을 한 번에 저장한다
    case 'NAVER_URL_CANDIDATES':
      return await collectNaverUrlCandidates();

    case 'NAVER_SAVE_URLS':
      return await saveNaverUrls(msg.rows || []);

    // 니치 분석 — 사용자 브라우저에서 네이버 블로그 검색 상위 제목을 모아온다
    case 'NAVER_NICHE_SCAN':
      return await scanNaverNiche({
        keywords: msg.keywords || [], limit: msg.limit || 10, save: msg.save !== false });

    // 네이버 작업이 끝나면 디버거를 뗀다 — 노란 배너를 계속 띄워두지 않는다.
    case 'NAVER_CDP_DONE':
      if (msg.tabId) await detachDebuggerSafe(msg.tabId);
      return { ok: true };

    // ── MangoHub API Proxy ──
    case 'API_CHECK_AUTH':
      return { loggedIn: await MangoHubAPI.checkAuth() };

    case 'API_LOGIN':
      try {
        const data = await MangoHubAPI.login(msg.username, msg.password, msg.autoLogin !== false);
        return { ok: true, user: data.user || null };
      } catch (e) {
        return { ok: false, error: e.message || String(e) };
      }

    case 'API_LOGOUT':
      try {
        await fetch(`${MangoHubAPI.BASE_URL}/api/auth/logout`, { method: 'POST', credentials: 'include' });
      } catch (_) {}
      try {
        // 쿠키 직접 정리 (보장)
        await chrome.cookies.remove({ url: MangoHubAPI.BASE_URL, name: 'session_token' });
        await chrome.cookies.remove({ url: MangoHubAPI.BASE_URL, name: 'device_token' });
      } catch (_) {}
      return { ok: true };

    case 'API_LIST_PROJECTS':
      return await MangoHubAPI.listProjects(msg.apiType);

    case 'API_LIST_CATEGORIES':
      return await MangoHubAPI.listCategories();

    case 'API_GET_PROJECT':
      return await MangoHubAPI.getProject(msg.projectId, msg.apiType);

    case 'API_UPLOAD_IMAGE': {
      const blob = await fetch(msg.dataUrl).then(r => r.blob());
      return await MangoHubAPI.uploadImage(msg.projectId, msg.segmentIndex, blob, msg.filename, msg.apiType);
    }

    case 'API_UPLOAD_VIDEO': {
      const blob = await fetch(msg.dataUrl).then(r => r.blob());
      return await MangoHubAPI.uploadVideo(msg.projectId, msg.segmentIndex, blob, msg.filename, msg.apiType);
    }

    case 'API_UPLOAD_THUMBNAIL': {
      const blob = await fetch(msg.dataUrl).then(r => r.blob());
      return await MangoHubAPI.uploadThumbnailImage(msg.projectId, msg.conceptIndex, blob, msg.filename, msg.apiType);
    }

    // ── Automation Control ──
    case 'START_AUTOMATION':
      return await startAutomation(msg.config);

    case 'PAUSE_AUTOMATION':
      sm.pause();
      return { ok: true };

    case 'RESUME_AUTOMATION':
      sm.resume();
      await runLoop();
      return { ok: true };

    case 'STOP_AUTOMATION':
      sm.reset();
      allResults = [];
      // 파이프라인 타임아웃 정리
      for (const [, task] of activeTasks) {
        if (task.timeoutId) clearTimeout(task.timeoutId);
      }
      activeTasks.clear();
      pendingCompletions = 0;
      pipelineNextIdx = 0;
      // Content script에 중지 신호 전송 (진행 중인 작업 취소)
      for (const tabId of activeTabIds) {
        try {
          chrome.tabs.sendMessage(tabId, { type: 'STOP_GENERATION' }).catch(() => {});
        } catch (e) { /* tab may not exist */ }
      }
      // persistent 디버거 해제 — 자동화 끝났으니 노란 배너 제거
      for (const tabId of [..._debuggerAttachedTabs]) {
        await detachDebuggerSafe(tabId);
      }
      return { ok: true };

    case 'GET_STATE':
      return getExtendedSnapshot();

    case 'SKIP_CURRENT':
      sm.skipCurrent();
      return { ok: true };

    case 'DOWNLOAD_ALL_RESULTS':
      return await downloadAllResults();

    case 'RETRY_FAILED':
      return await retryFailed();

    case 'RETRY_SELECTED':
      return await retrySelected(msg.indices);

    // ── File Injection (MAIN world) ──
    case 'DEBUGGER_TRUSTED_CLICK': {
      // tabId 은 호출부 지정 > sender.tab.id > 활성 탭 순서.
      // (사이드패널에서 부를 때는 sender.tab 이 없으므로 msg.tabId 를 봐야 한다)
      let tabId = msg.tabId || sender?.tab?.id;
      if (!tabId) {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        tabId = tab?.id;
      }
      if (!tabId) return { ok: false, error: 'no-tab' };
      try {
        // trustedClickAt 가 내부에서 attach→click→즉시 detach (봇 감지 회피)
        await trustedClickAt(tabId, msg.x, msg.y);
        return { ok: true };
      } catch (e) {
        await detachDebuggerSafe(tabId);
        return { ok: false, error: e.message };
      }
    }

    case 'DEBUGGER_TRUSTED_ENTER': {
      // 사이드패널에서 부를 때는 sender.tab 이 없으므로 msg.tabId 를 먼저 본다
      let tabId = msg.tabId || sender?.tab?.id;
      if (!tabId) {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        tabId = tab?.id;
      }
      if (!tabId) return { ok: false, error: 'no-tab' };
      try {
        await trustedEnterKey(tabId);
        return { ok: true };
      } catch (e) {
        const m = String(e && e.message || e);
        if (/devtools|already attached|another debugger|cannot attach/i.test(m)) {
          broadcastLog(`[CDP] Enter attach 실패: DevTools(F12)/다른 디버거 점유. F12 닫기. (${m})`, 'error');
        } else if (/permission|not allowed/i.test(m)) {
          broadcastLog(`[CDP] Enter attach 실패: debugger 권한 미승인. 확장 재설치. (${m})`, 'error');
        } else {
          broadcastLog(`[CDP] Enter 실패: ${m}`, 'error');
        }
        await detachDebuggerSafe(tabId);
        return { ok: false, error: e.message };
      }
    }

    case 'DEBUGGER_DETACH': {
      const tabId = sender?.tab?.id;
      if (tabId) await detachDebuggerSafe(tabId);
      return { ok: true };
    }

    case 'SHOW_NOTIFICATION': {
      // popup 로그 패널 + 콘솔에 경고 표시 (notifications 권한 없이)
      broadcastLog(`⚠️ ${msg.title || ''}: ${msg.message || ''}`, 'error');
      return { ok: true };
    }

    case 'GROK_SUBMITTED': {
      _grokSubmittedGenId = _generationId;
      return { ok: true };
    }

    case 'CONTENT_LOG': {
      // content script → popup 로그 패널 직결 (DevTools 없이 진단용)
      broadcastLog(msg.text || '', msg.level || 'info');
      return { ok: true };
    }

    case 'INJECT_GROK_FILE':
      return await injectFileToGrok(msg, sender);

    case 'INJECT_FILE_INPUT':
      return await injectFileToFlow(msg, sender);

    case 'DOWNLOAD_VIDEO':
      return await downloadMedia(msg);

    case 'DOWNLOAD_IMAGE':
      return await downloadMedia(msg);

    // ── Content Script → Background ──
    case 'GENERATION_COMPLETE':
      await handleGenerationComplete(msg, sender);
      return { ok: true };

    case 'GENERATION_ERROR':
      await handleGenerationError(msg, sender);
      return { ok: true };

    // ── Review Queue ──
    case 'SET_REVIEW_MODE':
      reviewModeEnabled = msg.enabled;
      await chrome.storage.local.set({ mangoauto_review_mode: msg.enabled });
      return { ok: true };

    case 'GET_REVIEW_MODE': {
      const stored = await chrome.storage.local.get('mangoauto_review_mode');
      reviewModeEnabled = stored.mangoauto_review_mode || false;
      return { enabled: reviewModeEnabled };
    }

    case 'GET_REVIEW_QUEUE':
      return await getReviewQueue();

    case 'REVIEW_APPROVE':
      return await updateReviewItemStatus(msg.id, 'approved');

    case 'REVIEW_REJECT':
      return await updateReviewItemStatus(msg.id, 'rejected');

    case 'REVIEW_APPROVE_ALL':
      return await bulkUpdateReviewStatus('pending', 'approved');

    case 'REVIEW_REJECT_ALL':
      return await bulkUpdateReviewStatus('pending', 'rejected');

    case 'REVIEW_UPLOAD_APPROVED':
      return await uploadApprovedItems();

    case 'REVIEW_CLEAR_COMPLETED':
      return await clearCompletedReviewItems();

    case 'REUPLOAD_ITEM':
      return await reuploadItem(msg.segmentIndex);

    // ── API Key Export (cross-profile sharing) ──
    case 'EXPORT_API_KEY':
      return await exportApiKey(msg.apiKey);

    default:
      return { error: 'Unknown message type: ' + msg.type };
  }
}

// ─── Start Automation ───
async function startAutomation(config) {
  const { source, platform, mode, settings, projectId, prompts, images,
          useExistingImages, skipCompleted, contentType, selectedIndices, apiType } = config;

    // 🔑 크롬 프로필마다 확장이 별개라 "새로고침했나" 로 계속 헛돌았다 (2026-09-19).
  //    매 실행 첫 줄에 버전을 박아 옛 버전으로 테스트하는 일을 없앤다.
  try {
    broadcastLog(`망고오토 v${chrome.runtime.getManifest().version} (이 프로필 기준)`, 'info');
  } catch (_) {}
broadcastLog(`자동화 시작: source=${source}, platform=${platform}, mode=${mode}, contentType=${contentType || 'segments'}`, 'info');

  automationSettings = settings || {};
  allResults = [];
  _reuploadBlobCache.clear(); // 새 자동화 시작 시 이전 blob 캐시 정리
  _uploadsSinceVerify = 0;    // 서버 검증 카운터 초기화
  activeTasks.clear();
  pendingCompletions = 0;
  pipelineNextIdx = 0;
  _generationId = 0;     // 워치독 세대 초기화

  // Concurrent settings
  concurrentCount = parseInt(settings?.general?.concurrentCount) || 1;
  promptDelay = (parseInt(settings?.general?.promptDelay) || 40) * 1000;
  broadcastLog(`동시처리: ${concurrentCount}개, 전송간격: ${promptDelay/1000}초`, 'info');

  // Max retries
  sm.maxRetries = settings?.general?.maxRetries || 2;
  sm._defaultMaxRetries = sm.maxRetries;  // next()에서 원복용

  // Determine media type from mode
  const mediaType = ['text-image', 'image-image'].includes(mode) ? 'image' : 'video';

  let queue = [];

  // apiType 저장 (롱폼/숏폼)
  sm.apiType = apiType || 'longform';
  MangoHubAPI.setApiType(sm.apiType);

  if (source === 'mangohub' && projectId) {
    const project = await MangoHubAPI.getProject(projectId, sm.apiType);

    if (contentType === 'thumbnail') {
      // 썸네일 프롬프트 큐 빌드 (문구 포함 최종 프롬프트)
      const concepts = project.thumbnail_concepts?.concepts || [];
      const thumbImages = project.thumbnail_images || {};
      const thumbTexts = project.thumbnail_texts || {};

      for (let i = 0; i < concepts.length; i++) {
        const c = concepts[i];
        if (!c.prompt) continue;
        broadcastLog(`썸네일[${i}] 서버 원본: "${c.prompt.substring(0, 80)}..."`, 'info');
        const hasExisting = !!thumbImages[String(i)];
        if (skipCompleted && hasExisting) continue;

        const finalPrompt = _buildThumbFinalPrompt(c.prompt, thumbTexts[String(i)]);
        broadcastLog(`썸네일[${i}] 최종 프롬프트: "${finalPrompt.substring(0, 80)}..."`, 'info');

        queue.push({
          segmentIndex: i,  // concept index (0-based)
          prompt: finalPrompt,
          text: MangoUtils.truncate(c.name || c.prompt, 50),
          _isThumbnail: true,
          _conceptGroup: c.group || 'A'
        });
      }
      broadcastLog(`썸네일 프롬프트 ${queue.length}개 로드 (전체 ${concepts.length}개, 문구 포함)`, 'info');
    } else {
      // 세그먼트 프롬프트 큐 빌드
      // mangomaker: _analysis.scenes 기준으로 변환 (scenes[]는 이미지 생성 전 비어있을 수 있음)
      let segments;
      if (sm.apiType === 'mangomaker') {
        const analysisSces = project._analysis?.scenes || [];
        const scenes = project.scenes || [];
        segments = analysisSces.map((asc, i) => {
          const sc = scenes[i] || {};
          return {
            index: i,
            text: asc.text || sc.script_text || '',
            prompt: asc.image_prompt || asc.keyword_en || '',
            video_prompt: asc.video_prompt || '',
            image_url: (sc.bg?.type === 'image') ? sc.bg.value : '',
            video_url: (sc.bg?.type === 'video') ? sc.bg.value : '',
          };
        });
      } else {
        segments = project.segments || [];
      }

      for (const seg of segments) {
        const promptField = mediaType === 'video' ? 'video_prompt' : 'prompt';
        const existingField = mediaType === 'video' ? 'video_url' : 'image_url';

        if (!seg[promptField]) continue;
        // 2026-12-07 서버가 영상 없는 AI 영상 컷에도 그래픽을 먼저 구워 video_url 이 찬다 — 원본 영상이 아직이면 video_wanted=true. 그걸 '영상 있음' 으로 치지 않는다.
        const _done = !!seg[existingField] && !(mediaType === 'video' && seg.video_wanted === true);
        if (skipCompleted && _done) continue;

        const item = {
          segmentIndex: seg.index,
          prompt: seg[promptField],
          text: MangoUtils.truncate(seg.text || seg[promptField], 50),
          // 업로드 때 서버가 제자리 확인에 쓴다(uploadMetaFor) — 번호가 밀려도 id 로 앉고, 프롬프트가 바뀌었으면 거절
          segmentId: seg.id,
          expectPrompt: seg[promptField]
        };
        if (seg.id != null) _uploadMeta.set(seg.index, { segmentId: seg.id, expectPrompt: seg[promptField] });

        // Image-to-video: include source image
        if (mode === 'image-video' && useExistingImages && seg.image_url) {
          item.sourceImageUrl = seg.image_url;
        }

        queue.push(item);
      }
    }
  } else {
    // Standalone mode
    const promptList = prompts || [];
    const imageList = images || [];

    if (mode === 'image-video') {
      // Image-to-video: pair images with prompts
      const count = Math.max(imageList.length, promptList.length);
      for (let i = 0; i < count; i++) {
        const prompt = promptList[i] || promptList[promptList.length - 1] || '';
        const img = imageList[i] || null;
        queue.push({
          segmentIndex: i,
          prompt: prompt,
          text: MangoUtils.truncate(prompt || (img ? img.name : ''), 50),
          sourceImageDataUrl: img ? img.dataUrl : null
        });
      }
    } else if (mode === 'image-image') {
      // Image-to-image: pair images with prompts
      const count = Math.max(imageList.length, promptList.length);
      for (let i = 0; i < count; i++) {
        const prompt = promptList[i] || promptList[promptList.length - 1] || '';
        const img = imageList[i] || null;
        queue.push({
          segmentIndex: i,
          prompt: prompt,
          text: MangoUtils.truncate(prompt || (img ? img.name : ''), 50),
          sourceImageDataUrl: img ? img.dataUrl : null
        });
      }
    } else {
      // Text-to-image or text-to-video
      queue = promptList.map((p, i) => ({
        segmentIndex: i,
        prompt: p,
        text: MangoUtils.truncate(p, 50)
      }));
    }
  }

  // 선택된 항목만 필터링
  if (selectedIndices && Array.isArray(selectedIndices)) {
    const selectedSet = new Set(selectedIndices);
    const beforeCount = queue.length;
    queue = queue.filter(item => selectedSet.has(item.segmentIndex));
    // 필터링 후 원본 인덱스 보존 (UI 대기열과 매핑용)
    queue.forEach(item => { item._originalIndex = item.segmentIndex; });
    broadcastLog(`선택 필터: ${beforeCount}개 → ${queue.length}개 (선택 ${selectedIndices.length}개)`, 'info');
  }

  if (queue.length === 0) {
    broadcastLog('큐가 비어있습니다', 'error');
    return { error: '처리할 프롬프트가 없습니다' };
  }

  broadcastLog(`큐 생성 완료: ${queue.length}개 항목, mediaType=${mediaType}`, 'info');

  // Log first item for debugging
  if (queue[0]) {
    broadcastLog(`첫 항목: prompt="${(queue[0].prompt || '').substring(0, 40)}", hasImage=${!!queue[0].sourceImageDataUrl}`, 'info');
  }

  // Calculate cooldown
  const cooldownMin = (settings?.general?.cooldownMin || 3) * 1000;
  const cooldownMax = (settings?.general?.cooldownMax || 6) * 1000;
  const avgCooldown = Math.round((cooldownMin + cooldownMax) / 2);

  sm.init({
    queue, mode: source, platform, mediaType,
    projectId, cooldownMs: avgCooldown
  });

  // 선택 필터링 시 원본 인덱스로 결과 매핑 (UI 대기열 위치 일치)
  if (selectedIndices && Array.isArray(selectedIndices)) {
    sm._useOriginalIndex = true;
  }

  // Store full config for later use
  sm._config = config;
  sm._cooldownMin = cooldownMin;
  sm._cooldownMax = cooldownMax;

  sm.start();

  // Ensure target tabs
  broadcastLog(`대상 탭 확인 중... (platform=${platform}, count=${concurrentCount})`, 'info');
  await ensureTargetTabs(platform, concurrentCount);
  broadcastLog(`활성 탭: [${activeTabIds.join(', ')}]`, 'info');

  // Content script 설정 플래그 리셋 (새 자동화 시작 시 설정 재적용)
  for (const tabId of activeTabIds) {
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'RESET_SETTINGS' });
    } catch { /* content script not ready yet */ }
  }
  await MangoUtils.sleep(2000);

  // 🔑 워치독 타이머 리셋. 안 하면 이전 세션에 멈춰 있던 _lastStateChange 가 그대로 남아
  //    새 작업의 첫 항목이 시작 몇 초 만에 "N초 경과 → 강제 에러" 로 죽는다.
  //    실측(2026-09-19): 101952초(28시간) 묵은 값이 남아 1번 항목이 16초 만에 강제 종료됐고,
  //    그 바람에 2번이 곧장 시작돼 content script 가 "Already processing" 을 뱉는 연쇄가 났다.
  _lastStateChange = Date.now();
  _lastWatchdogGenId = _generationId;

  broadcastLog('자동화 루프 시작!', 'info');
  runLoop().catch(err => {
    broadcastLog(`루프 에러: ${err.message}`, 'error');
    console.error('[Background] runLoop error:', err);
  });
  return { ok: true, count: queue.length };
}

// ─── Ensure target site tabs are open (supports concurrent) ───
async function ensureTargetTabs(platform, count) {
  // 2026-09: Flow 가 labs.google/fx/tools/flow → flow.google.com 으로 이전했다.
  // 새 탭은 신주소로 열되, 이미 열려 있는 구주소 탭도 찾아서 그대로 쓴다.
  const urls = {
    grok: 'https://grok.com/imagine',
    whisk: 'https://labs.google/fx/tools/image-fx',
    flow: 'https://flow.google.com/'
  };

  // 기존 탭을 찾을 때 훑을 주소 패턴 (앞에서부터 먼저 맞는 것을 쓴다)
  const lookupPatterns = {
    grok: ['https://grok.com/imagine*'],
    whisk: [
      'https://labs.google/fx/tools/image-fx*',
      'https://labs.google/fx/*/tools/image-fx*'
    ],
    flow: [
      'https://flow.google.com/*',
      'https://labs.google/fx/tools/flow*',
      'https://labs.google/fx/*/tools/flow*',
      'https://labs.google/fx/*/tools/video-fx*',
      'https://labs.google/fx/tools/video-fx*'
    ]
  };

  // 🔑 2026-12-07 그록 생성 홈이 두 곳(/imagine, grok.com/ 새 채팅)이 됐다.
  //   content/grok.js 가 사용자가 작업한 홈을 storage 'grokHomeUrl' 에 적어 둔다 → 그걸 연다.
  //   열린 탭을 찾을 때는 두 홈과 결과 페이지(/imagine/post, /c/) 를 모두 본다.
  if (platform === 'grok') {
    let home = 'https://grok.com/imagine';
    try { home = (await chrome.storage.local.get('grokHomeUrl')).grokHomeUrl || home; } catch (_) {}
    urls.grok = home;
    lookupPatterns.grok = home === 'https://grok.com/'
      ? ['https://grok.com/', 'https://grok.com/c/*', 'https://grok.com/imagine*']
      : ['https://grok.com/imagine*', 'https://grok.com/', 'https://grok.com/c/*'];
  }

  const targetUrl = urls[platform];
  if (!targetUrl) throw new Error('Unknown platform: ' + platform);

  // Find existing tabs (including locale variants and project pages)
  let tabs = [];
  for (const pattern of (lookupPatterns[platform] || [targetUrl + '*'])) {
    tabs = await chrome.tabs.query({ url: pattern });
    if (tabs.length > 0) break;
  }

  activeTabIds = tabs.map(t => t.id).slice(0, count);

  // Create additional tabs if needed
  while (activeTabIds.length < count) {
    const tab = await chrome.tabs.create({ url: targetUrl, active: activeTabIds.length === 0 });
    await waitForTabLoad(tab.id);
    await MangoUtils.sleep(2000);
    activeTabIds.push(tab.id);
  }

  // Activate first tab
  if (activeTabIds.length > 0) {
    await chrome.tabs.update(activeTabIds[0], { active: true });
  }
}

async function waitForTabLoad(tabId) {
  return new Promise((resolve) => {
    function listener(tid, info) {
      if (tid === tabId && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
    // Timeout fallback
    setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }, 30000);
  });
}

// ─── Main Automation Loop ───
async function runLoop() {
  if (sm.state !== AutoState.PREPARING) return;
  _currentLoopId++;  // 새 루프 세대 시작 → 이전 루프는 while 조건에서 자동 탈출
  const myLoopId = _currentLoopId;
  broadcastLog(`runLoop 시작 (loopId=${myLoopId})`, 'info');
  if (concurrentCount > 1) {
    await runPipelineMode();
  } else {
    await runSequentialLoop(myLoopId);
  }
}

// 그록에 요청이 이미 들어간 항목 — 재생성하지 않고 실패로 남긴 뒤 다음으로 (크레딧 보호)
async function _skipSubmittedGrokItem(item, why) {
  broadcastLog(`⚠️ 그록에 영상 요청은 이미 보냈는데 결과를 못 받음 — 다시 만들지 않고 다음 항목으로 (크레딧 보호). 영상은 그록 기록에서 회수: ${why}`, 'warn');
  sm.results.push({
    success: false, index: sm._resultIndex(), segmentIndex: item?.segmentIndex,
    error: '그록에 요청됨 / 결과 회수 실패 — 그록 기록에서 수동 회수'
  });
  sm.retryCount = 0;
  sm.transition(AutoState.COOLDOWN);
  broadcastState(getExtendedSnapshot());
  await handleCooldownAndNext();
}

// ─── Sequential loop (single tab) ───
async function runSequentialLoop(loopId) {
  while (sm.state === AutoState.PREPARING && _currentLoopId === loopId) {
    const item = sm.currentItem;
    if (!item) {
      sm.transition(AutoState.COMPLETED);
      break;
    }

    const idx = sm.currentIndex + 1;
    const total = sm.queue.length;
    _generationId++;  // 워치독 타이머 리셋용 세대 ID
    MangoUtils.log('info', `Processing ${idx}/${total}: ${item.text}`);
    broadcastLog(`[${idx}/${total}] ${item.text}`, 'info');

    sm.markGenerating();
    broadcastState(getExtendedSnapshot());

    let resp;
    try {
      // Fetch source image if needed (MangoHub image-to-video mode)
      if (item.sourceImageUrl && !item.sourceImageDataUrl) {
        broadcastLog('소스 이미지 다운로드 중...', 'info');
        await fetchSourceImage(item);
      }
      const message = buildExecuteMessage(item);
      broadcastLog(`탭 ${activeTabIds[0]}에 EXECUTE_PROMPT 전송 중... (mode=${message.settings?._mode}, hasImage=${!!message.sourceImageDataUrl})`, 'info');
      resp = await sendToTab(activeTabIds[0] || null, message);
      broadcastLog(`Content script 응답: ${JSON.stringify(resp)}`, 'info');
    } catch (err) {
      broadcastLog(`sendToTab 실패: ${err.message}`, 'error');
      if (_grokSubmittedGenId === _generationId) {
        await _skipSubmittedGrokItem(item, err.message);
        continue;
      }
      sm.markError(err);
      broadcastState(getExtendedSnapshot());
      if (sm.state === AutoState.ERROR) {
        broadcastLog(`에러 (재시도 ${sm.retryCount}/${sm.maxRetries}): ${err.message}`, 'error');
        await MangoUtils.sleep(3000);
        sm.transition(AutoState.PREPARING);
        continue;
      }
      broadcastLog(`실패: ${err.message}`, 'error');
      await handleCooldownAndNext();
      continue;
    }

    // Content script가 에러를 반환한 경우 → 인라인 처리 (GENERATION_ERROR 레이스 방지)
    if (resp?.error) {
      // "Already processing" = content script가 이전 생성 중 → 완료될 때까지 대기
      if (resp.error === 'Already processing') {
        broadcastLog('Content script 생성 중 → GENERATION_COMPLETE 대기...', 'warn');
        sm.transition(AutoState.GENERATING);
        broadcastState(getExtendedSnapshot());
        break;
      }

      // "Image rejected" = 서버가 이미지 거부 (400)
      // 이미지 자체 문제 → 사용자 설정 재시도 횟수만큼 재시도, LLM 프롬프트 수정은 안 함
      const isImageRejected = resp.error.includes('Image rejected') ||
                              resp.error.includes('이미지 업로드 거부') ||
                              resp.errorCode === 'IMAGE_REJECTED';
      // 🔑 2026-09-25 — Animate(영상 전환) 메뉴 실패는 ★이미지 거부가 아니다★.
      //   같이 묶어 탭을 새로고침했더니, 아직 올라가는 중이던 업로드까지 죽였다(운영자 보고).
      //   새로고침 없이 재시도하는 편이 낫다.
      const isAnimateFailed = resp.errorCode === 'ANIMATE_FAILED';
      // 🔑 2026-09-25 — 다운로드만 실패한 경우. ★영상은 이미 Flow 에 만들어져 있다.★
      //   재시도하면 프롬프트를 다시 넣고 영상을 또 생성해 크레딧이 이중으로 나간다(운영자 지적).
      //   재생성하지 않고 그 항목만 실패로 남긴다 — 영상은 Flow 에 남아 있으니 나중에 받으면 된다.
      const isDownloadFailed = resp.errorCode === 'DOWNLOAD_FAILED';

      // 에러 유형 분류 (flow.js에서 전달된 errorCode 활용)
      const isAudioFailed = resp.errorCode === 'AUDIO_FAILED';
      const isSomethingWrong = resp.errorCode === 'SOMETHING_WRONG';
      // Slate desync (연속 동일 prompt 후 4-5회째 발생) — 새로고침이 유일한 복구법
      const isPromptInsertFailed = resp.errorCode === 'PROMPT_INSERT_FAILED';
      const errTypeLabel = isImageRejected ? '이미지 거부' :
                           isAudioFailed ? '오디오 실패' :
                           isSomethingWrong ? '일시적 오류' :
                           isPromptInsertFailed ? 'Prompt 입력 실패 (Slate desync)' : '';

      broadcastLog(`생성 에러: ${resp.error}${errTypeLabel ? ` (${errTypeLabel})` : ''}`, 'error');

      // ─── Slate desync 처리: 탭 reload + 같은 항목 재시도 (skip 안함) ───
      // 패턴: 4-5개 작업 후 Slate editor 가 같은 텍스트 paste 시 변화 인식 못함 → DOM placeholder 만 남음.
      // 사용자 보고: "새로고침하면 다시 됨". 따라서 reload + 큐는 그대로 유지하고 retry.
      if (isPromptInsertFailed && activeTabIds[0]) {
        broadcastLog('Prompt 입력 실패 → 탭 새로고침 후 같은 항목 재시도 (Slate desync 복구)', 'warn');
        try {
          await chrome.tabs.reload(activeTabIds[0]);
          await MangoUtils.sleep(5000);
          broadcastLog('탭 새로고침 완료, 같은 항목 재시도', 'info');
        } catch (e) {
          broadcastLog(`탭 새로고침 실패: ${e.message}`, 'warn');
        }
        // 재시도 카운트만 증가, 다음 iteration 에서 같은 item 다시 처리
        sm.retryCount = (sm.retryCount || 0) + 1;
        if (sm.retryCount >= (sm.maxRetries || 3)) {
          broadcastLog(`Prompt 입력 ${sm.maxRetries}회 실패 → 항목 skip`, 'error');
          sm.results.push({ success: false, index: sm._resultIndex(), segmentIndex: item.segmentIndex, error: 'Prompt 입력 반복 실패' });
          sm.retryCount = 0;
          await handleCooldownAndNext();
        } else {
          sm.transition(AutoState.PREPARING);
        }
        continue;
      }

      if (isAnimateFailed) {
        broadcastLog('Animate 메뉴 실패 — 탭 새로고침 없이 재시도 (업로드는 살아 있을 수 있음)', 'warn');
      }
      // 🔑 2026-12-16 — 그록에 영상 요청을 이미 보낸 뒤의 실패. 재시도 = 영상 하나 더 + 크레딧 2배.
      //   검열(MODERATED)은 기존 정책(LLM 수정 재시도)을 따른다.
      if (resp.errorCode !== 'MODERATED' &&
          (resp.errorCode === 'SUBMITTED_NO_RESULT' || _grokSubmittedGenId === _generationId)) {
        await _skipSubmittedGrokItem(item, resp.error);
        continue;
      }
      if (isDownloadFailed) {
        // 재생성 금지. 영상은 이미 Flow 에 있으므로 그 항목만 실패로 남기고 다음으로.
        broadcastLog('⚠️ 다운로드만 실패 — 영상은 Flow 에 생성돼 있습니다. 재생성하지 않고 다음 항목으로 (크레딧 보호)', 'warn');
        sm.results.push({
          success: false, index: sm._resultIndex(), segmentIndex: item.segmentIndex,
          error: '영상 생성됨 / 다운로드 실패 — Flow 에서 수동 회수 가능'
        });
        sm.retryCount = 0;
        sm.transition(AutoState.COOLDOWN);
        broadcastState(getExtendedSnapshot());
        await handleCooldownAndNext();
        continue;
      }
      // 이미지 업로드 거부 → 재시도 무의미 (같은 이미지로 또 거부됨), 바로 실패 처리 후 다음으로
      // 🔑 에러 직후 DOM/전역 상태가 오염되어 다음 세그먼트에 이전 이미지/영상이 덮어쓰이는 현상 있어서
      //    탭을 무조건 새로고침해서 깨끗한 상태로 재시작.
      if (isImageRejected) {
        broadcastLog(`이미지 거부 → 탭 새로고침 후 다음 항목으로 (DOM 오염 방지)`, 'warn');
        sm.results.push({ success: false, index: sm._resultIndex(), segmentIndex: item.segmentIndex, error: resp.error });
        sm.retryCount = 0;
        if (activeTabIds[0]) {
          try {
            await chrome.tabs.reload(activeTabIds[0]);
            await MangoUtils.sleep(5000);  // 페이지 로드 대기
            broadcastLog('탭 새로고침 완료', 'info');
          } catch (e) {
            broadcastLog(`탭 새로고침 실패 (무시하고 계속): ${e.message}`, 'warn');
          }
        }
        sm.transition(AutoState.COOLDOWN);
        broadcastState(getExtendedSnapshot());
        await handleCooldownAndNext();
        continue;
      }

      sm.markError(resp.error);
      broadcastState(getExtendedSnapshot());
      if (sm.state === AutoState.ERROR) {
        broadcastLog(`에러 (재시도 ${sm.retryCount}/${sm.maxRetries}): ${resp.error}`, 'error');

        // 검열/정책위반 에러 → 탭 새로고침 (이전 에러 DOM 제거, 오탐 방지)
        const isCensorRetry = !isImageRejected && !isAudioFailed && !isSomethingWrong &&
          (resp.errorCode === 'CENSORSHIP' || isCensorshipError(resp.error, resp.errorCode));
        if (isCensorRetry && activeTabIds[0]) {
          broadcastLog('검열 에러 재시도 → 탭 새로고침 (이전 에러 DOM 정리)', 'info');
          try {
            await chrome.tabs.reload(activeTabIds[0]);
            await MangoUtils.sleep(5000); // 페이지 로드 대기
          } catch (e) {
            broadcastLog(`탭 새로고침 실패: ${e.message}`, 'warn');
          }
        } else {
          await MangoUtils.sleep(3000);
        }

        sm.transition(AutoState.PREPARING);
        continue;
      }

      // maxRetries 초과 후 처리
      // 이미지 업로드 거부 → LLM 프롬프트 수정 안 함 (이미지 문제이지 프롬프트 문제가 아님)
      // 오디오 실패 / 일시적 오류 → LLM 프롬프트 수정 안 함 (프롬프트 문제가 아님)
      // 프롬프트/생성 검열 → LLM 프롬프트 수정 시도
      const llmCfg = automationSettings?.llm;
      const llmMaxAttempts = llmCfg?.retryCount || 3;
      const llmAttemptsSoFar = item._llmRewriteCount || 0;
      const skipLlm = isImageRejected || isAudioFailed || isSomethingWrong;
      const isCensorship = !skipLlm && isCensorshipError(resp.error, resp.errorCode);

      broadcastLog(`LLM 조건 체크: enabled=${!!llmCfg?.enabled}, hasKey=${!!llmCfg?.kieApiKey}, isThumbnail=${!!item._isThumbnail}, isCensorship=${isCensorship}, skipLlm=${skipLlm}, errorCode=${resp.errorCode || 'none'}, attempts=${llmAttemptsSoFar}/${llmMaxAttempts}, error="${(resp.error||'').substring(0,80)}"`, 'info');

      if (llmCfg?.enabled && llmCfg?.kieApiKey &&
          isCensorship &&
          llmAttemptsSoFar < llmMaxAttempts) {
        broadcastLog(`검열 에러 감지 → LLM 프롬프트 수정 시도 (${llmAttemptsSoFar + 1}/${llmMaxAttempts})`, 'info');
        // 매번 원본 프롬프트 기준으로 LLM에 요청 (다른 수정본을 받기 위해)
        const originalPrompt = item._originalPrompt || item.prompt;
        const rewritten = await rewritePromptWithLLM(originalPrompt, llmCfg.kieApiKey);
        if (rewritten) {
          item._originalPrompt = item._originalPrompt || item.prompt;
          item.prompt = rewritten;
          item._llmRewriteCount = llmAttemptsSoFar + 1;

          // 실패 결과 제거 (LLM 재시도이므로 다시 시도)
          const lastResult = sm.results[sm.results.length - 1];
          if (lastResult && !lastResult.success) {
            sm.results.pop();
          }

          // 일반 재시도 1번만 (실패하면 다시 LLM 수정)
          sm.retryCount = 0;
          sm.maxRetries = 1;
          broadcastLog(`LLM 수정본 #${llmAttemptsSoFar + 1}: "${rewritten.substring(0, 60)}..."`, 'info');

          // 탭 새로고침 (이전 에러 DOM 정리)
          if (activeTabIds[0]) {
            try {
              await chrome.tabs.reload(activeTabIds[0]);
              await MangoUtils.sleep(5000);
            } catch (e) { /* ignore */ }
          }

          sm.transition(AutoState.PREPARING);
          continue;
        }
      }

      // LLM 수정 시도 완료 후 원본 maxRetries 복원
      if (item._llmRewriteCount) {
        sm.maxRetries = automationSettings?.general?.maxRetries || 3;
      }

      broadcastLog(`최종 실패: ${resp.error}`, 'error');

      // 최종 실패 후 다음 항목으로 넘어가기 전 탭 새로고침 (이전 에러 DOM 정리)
      if (activeTabIds[0]) {
        try {
          await chrome.tabs.reload(activeTabIds[0]);
          await MangoUtils.sleep(5000);
        } catch (e) { /* ignore */ }
      }

      await handleCooldownAndNext();
      continue;
    }

    // Content script will report back via GENERATION_COMPLETE with media data
    break;
  }
}

// ─── Pipeline mode (sliding window) ───
// 슬롯 N개를 항상 채우면서 진행. 하나 끝나면 즉시 다음 채움.
async function runPipelineMode() {
  sm.markGenerating();
  broadcastLog(`파이프라인 모드: 동시 ${concurrentCount}개, 전송간격 ${promptDelay/1000}초`, 'info');

  // Initial fill: 슬롯을 순차적으로 채움 (전송 간격 적용)
  for (let i = 0; i < concurrentCount && pipelineNextIdx < sm.queue.length; i++) {
    if (sm.state !== AutoState.GENERATING) break;

    const sent = await sendNextPipelineItem();
    if (!sent) continue; // 전송 실패 시 다음 시도

    // 다음 슬롯 채우기 전 전송 간격 대기
    if (i < concurrentCount - 1 && pipelineNextIdx < sm.queue.length) {
      const delay = Math.max(3000, promptDelay);
      broadcastLog(`다음 전송까지 ${Math.round(delay/1000)}초 대기...`, 'info');
      await MangoUtils.sleep(delay);
    }
  }

  checkPipelineCompletion();
}

// 다음 대기 항목을 빈 슬롯(탭)에 전송
async function sendNextPipelineItem() {
  if (pipelineNextIdx >= sm.queue.length) return false;
  if (sm.state === AutoState.IDLE || sm.state === AutoState.COMPLETED || sm.state === AutoState.PAUSED) return false;

  const freeTabId = activeTabIds.find(id => !activeTasks.has(id));
  if (!freeTabId) return false;

  const itemIndex = pipelineNextIdx;
  const item = sm.queue[itemIndex];
  pipelineNextIdx++;

  // 재시도/재생성 시 원본 인덱스 사용
  const resultIndex = (sm._useOriginalIndex && item?._originalIndex !== undefined)
    ? item._originalIndex : itemIndex;

  activeTasks.set(freeTabId, { item, index: resultIndex, queueIndex: itemIndex, status: 'processing' });

  const idx = itemIndex + 1;
  const total = sm.queue.length;
  broadcastLog(`[${idx}/${total}] ${item.text}`, 'info');

  try {
    if (item.sourceImageUrl && !item.sourceImageDataUrl) {
      broadcastLog('소스 이미지 다운로드 중...', 'info');
      await fetchSourceImage(item);
    }
    const message = buildExecuteMessage(item);
    await sendToTab(freeTabId, message);

    // 안전 타임아웃: 컨텐츠 스크립트가 응답 없을 때 슬롯 해제
    const timeoutMs = getGenerationTimeoutMs();
    const timeoutId = setTimeout(async () => {
      const task = activeTasks.get(freeTabId);
      if (task && task.queueIndex === itemIndex) {
        broadcastLog(`타임아웃 [${itemIndex + 1}]: 응답 없음 (${Math.round(timeoutMs/60000)}분), 다음 진행`, 'error');
        sm.results.push({ success: false, index: resultIndex, segmentIndex: item.segmentIndex, error: 'Timeout' });
        activeTasks.delete(freeTabId);
        sm.currentIndex = sm.results.length;
        broadcastState(getExtendedSnapshot());
        if (pipelineNextIdx < sm.queue.length) {
          const d = Math.max(3000, promptDelay);
          broadcastLog(`다음 전송까지 ${Math.round(d/1000)}초 대기...`, 'info');
          await MangoUtils.sleep(d);
          await sendNextPipelineItem();
        }
        checkPipelineCompletion();
      }
    }, timeoutMs);
    activeTasks.get(freeTabId).timeoutId = timeoutId;

    return true;
  } catch (err) {
    broadcastLog(`전송 실패: ${err.message}`, 'error');
    activeTasks.delete(freeTabId);
    sm.results.push({ success: false, index: resultIndex, segmentIndex: item.segmentIndex, error: err.message });
    return false;
  }
}

// 모든 작업 완료 여부 확인
async function checkPipelineCompletion() {
  if (activeTasks.size === 0 && pipelineNextIdx >= sm.queue.length) {
    sm.transition(AutoState.COMPLETED);
    broadcastState(getExtendedSnapshot());
    broadcastLog('모든 작업 완료!', 'success');
    // 파이프라인 완료 시 남은 업로드 최종 검증
    if (_uploadsSinceVerify > 0) {
      await verifyAndReuploadMissing();
      broadcastState(getExtendedSnapshot());
    }
  }
}

// ─── Build execute message for content script ───
function buildExecuteMessage(item) {
  // Inject current mode into settings so content scripts know the workflow
  const settingsWithMode = {
    ...automationSettings,
    _mode: sm._config?.mode || 'text-image'
  };

  const message = {
    type: 'EXECUTE_PROMPT',
    prompt: item.prompt,
    platform: sm.platform,
    mediaType: sm.mediaType,
    settings: settingsWithMode
  };

  // Attach source image if available
  if (item.sourceImageDataUrl) {
    message.sourceImageDataUrl = item.sourceImageDataUrl;
  }

  return message;
}

// ─── Fetch source image URL to dataUrl (for MangoHub images) ───
async function fetchSourceImage(item) {
  if (item.sourceImageDataUrl) return;
  if (!item.sourceImageUrl) return;

  try {
    let imageUrl = item.sourceImageUrl;
    if (imageUrl.startsWith('/')) {
      imageUrl = MangoHubAPI.BASE_URL + imageUrl;
      MangoUtils.log('info', 'Resolved relative image URL:', imageUrl.substring(0, 80));
    }

    const token = await MangoHubAPI.getSessionToken().catch(() => null);
    const fetchOpts = {};
    if (token) {
      fetchOpts.headers = { 'Cookie': `session_token=${token}` };
      fetchOpts.credentials = 'include';
    }

    const imgResp = await fetch(imageUrl, fetchOpts);
    if (!imgResp.ok) {
      throw new Error(`HTTP ${imgResp.status} for ${imageUrl.substring(0, 80)}`);
    }
    const imgBlob = await imgResp.blob();
    item.sourceImageDataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.readAsDataURL(imgBlob);
    });
    MangoUtils.log('info', 'Source image loaded:', Math.round(imgBlob.size / 1024) + 'KB');
    broadcastLog('소스 이미지 로드 완료', 'info');
  } catch (e) {
    MangoUtils.log('warn', 'Source image fetch failed:', e.message);
    broadcastLog(`소스 이미지 로드 실패: ${e.message}`, 'error');
  }
}

// ─── Content script files per platform ───
const CONTENT_SCRIPTS = {
  grok: ['lib/utils.js', 'content/shared-dom.js', 'content/grok.js'],
  whisk: ['lib/utils.js', 'content/shared-dom.js', 'content/whisk.js'],
  flow: ['lib/utils.js', 'content/shared-dom.js', 'content/flow.js']
};

// ─── Inject content scripts if not loaded ───
async function ensureContentScript(tabId, platform) {
  const files = CONTENT_SCRIPTS[platform];
  if (!files) {
    broadcastLog(`알 수 없는 플랫폼: ${platform}`, 'error');
    return;
  }

  // ⚠️ 사이트별로 따로 관리한다. 예전엔 단일 상수였는데 flow.js 만 버전 문자열이 달라
  //    (dbg-2026-05-22-flow-submit-v14-cdp-trusted-enter) 영원히 불일치 → 매 항목마다
  //    "구버전 감지 → 강제 재주입" 이 돌았다. 그런데 flow.js 상단 중복 가드가 두번째 로드를
  //    무시하므로 재주입은 아무 일도 안 하고 2초만 태웠다. 151개면 5분이다. (2026-09-19)
  const EXPECTED_VERSIONS = {
    grok:  'dbg-2026-05-28c',
    whisk: 'dbg-2026-05-28c',
    flow:  'dbg-2026-09-19-flow-ui-migration',
  };
  const EXPECTED_VERSION = EXPECTED_VERSIONS[platform] || 'dbg-2026-05-28c';

  // ─── Grok: MAIN world dedupe (fetch/XHR 중복 POST 차단) — 기존 탭 reload 없이도 적용되도록 항상 주입 ───
  // dedupe 스크립트는 자체 중복 가드 (window.__MANGOAUTO_GROK_DEDUPE_LOADED__) 있어 다회 주입 안전.
  if (platform === 'grok') {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content/grok_dedupe.js'],
        world: 'MAIN',
      });
      broadcastLog(`Grok dedupe (MAIN world) 주입 완료 (tab ${tabId})`, 'info');
    } catch (dedupErr) {
      broadcastLog(`Grok dedupe 주입 실패: ${dedupErr.message}`, 'warn');
    }
  }

  try {
    // Try pinging the content script first
    broadcastLog(`Content script PING 전송 (tab ${tabId})...`, 'info');
    const resp = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    if (resp?.ok) {
      // 버전 체크: 구버전이면 강제 재주입
      if (resp.version !== EXPECTED_VERSION) {
        // 재주입해도 content script 상단 중복 가드가 두번째 로드를 무시하므로 교체가 안 된다.
        // 헛돌지 말고 사용자에게 탭 새로고침을 요구한다 (자동 reload 는 작업 중 위험).
        broadcastLog(
          `⚠️ Content script 가 구버전입니다 (탭=${resp.version||'old'} / 기대=${EXPECTED_VERSION}). ` +
          `해당 탭을 새로고침(F5)한 뒤 다시 시작하세요 — 재주입으로는 교체되지 않습니다.`, 'error');
        return;
      }
      broadcastLog(`Content script 이미 로드됨 (site: ${resp.site}, v=${resp.version})`, 'info');
      return;
    }
  } catch (e) {
    // Content script not loaded - inject it
    broadcastLog(`PING 실패 (${e.message}), content script 주입 중...`, 'warn');
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files
      });
      broadcastLog('Content script 주입 완료!', 'info');

      // 동의함 다이얼로그 자동처리(2초 후) → 네비게이션 발생 가능
      // 충분히 대기: 동의함(2초) + 네비게이션(2초) + 새 페이지 로드(2초)
      await MangoUtils.sleep(7000);

      // 네비게이션으로 content script 사망했을 수 있으므로 재확인
      try {
        const resp2 = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
        if (resp2?.ok) {
          broadcastLog(`동의함 처리 후 content script 정상 (site: ${resp2.site})`, 'info');
          return;
        }
      } catch {
        // 네비게이션으로 죽음 → manifest가 자동 주입했을 수도 있고 아닐 수도
        broadcastLog('동의함 네비게이션 감지 → 재주입', 'warn');
        try {
          await chrome.scripting.executeScript({ target: { tabId }, files });
          broadcastLog('재주입 완료!', 'info');
          await MangoUtils.sleep(3000);
        } catch (e2) {
          broadcastLog(`재주입 실패: ${e2.message}`, 'error');
        }
      }
    } catch (injectErr) {
      broadcastLog(`Content script 주입 실패: ${injectErr.message}`, 'error');
    }
  }
}

// ─── Send message to specific tab ───
async function sendToTab(tabId, msg) {
  if (!tabId) throw new Error('No active tab');

  try {
    const tab = await chrome.tabs.get(tabId);
    broadcastLog(`대상 탭: ${tab.url?.substring(0, 60)} (id=${tabId})`, 'info');
  } catch {
    // Tab doesn't exist, recreate
    broadcastLog('탭이 존재하지 않음, 재생성 중...', 'warn');
    await ensureTargetTabs(sm.platform, concurrentCount);
    await MangoUtils.sleep(3000);
    tabId = activeTabIds[0];
  }

  // Ensure content script is loaded before sending message
  await ensureContentScript(tabId, sm.platform);

  // Fetch source image if needed (for MangoHub mode)
  if (msg.type === 'EXECUTE_PROMPT' && !msg.sourceImageDataUrl) {
    const task = activeTasks.get(tabId);
    if (task?.item?.sourceImageUrl) {
      await fetchSourceImage(task.item);
      if (task.item.sourceImageDataUrl) {
        msg.sourceImageDataUrl = task.item.sourceImageDataUrl;
      }
    }
  }

  // EXECUTE_PROMPT: ensureContentScript에서 동의함 대기 완료됨
  // 최종 PING 확인만 수행
  if (msg.type === 'EXECUTE_PROMPT') {
    try {
      const pingResp = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
      if (!pingResp?.ok) throw new Error('PING 응답 없음');
      broadcastLog(`EXECUTE_PROMPT 전 최종 PING 확인: site=${pingResp.site}`, 'info');
    } catch (pingErr) {
      broadcastLog(`최종 PING 실패: ${pingErr.message} → 재주입`, 'warn');
      await ensureContentScript(tabId, sm.platform);
    }
  }

  broadcastLog(`chrome.tabs.sendMessage 호출 (type=${msg.type})...`, 'info');
  return chrome.tabs.sendMessage(tabId, msg);
}

// ─── Handle generation complete ───
async function handleGenerationComplete(msg, sender) {
  // 중지/완료 후 도착한 완료 메시지 무시
  if (sm.state === AutoState.IDLE || sm.state === AutoState.COMPLETED) {
    MangoUtils.log('info', `Ignoring GENERATION_COMPLETE (state=${sm.state})`);
    return;
  }

  const { mediaDataUrl, mediaUrl, fallbackUrl, uiDownloaded } = msg;
  const senderTabId = sender?.tab?.id;

  // mediaUrl = raw HTTP URL 또는 'ui-download' 마커
  // fallbackUrl = 원본 URL (ui-download 실패 시 폴백)
  // mediaDataUrl = data:// URL (이미지 등 기존 방식)
  // uiDownloaded = true → UI가 이미 PC에 다운로드 완료 (재다운로드/삭제 불필요)
  if (concurrentCount > 1 && activeTasks.size > 0) {
    await handleConcurrentComplete(senderTabId, mediaDataUrl, true, null, mediaUrl, uiDownloaded, fallbackUrl);
  } else {
    await handleSequentialComplete(mediaDataUrl, mediaUrl, uiDownloaded, fallbackUrl, senderTabId);
  }
}

// ─── Handle generation error from content script ───
async function handleGenerationError(msg, sender) {
  // 중지/완료 후 도착한 에러 메시지 무시
  if (sm.state === AutoState.IDLE || sm.state === AutoState.COMPLETED) {
    MangoUtils.log('info', `Ignoring GENERATION_ERROR (state=${sm.state})`);
    return;
  }

  const senderTabId = sender?.tab?.id;

  if (concurrentCount > 1 && activeTasks.size > 0) {
    // 동시(파이프라인) 모드: 파이프라인 핸들러로 처리
    await handleConcurrentComplete(senderTabId, null, false, msg.error);
  } else {
    // 순차 모드: runSequentialLoop에서 sendToTab 응답으로 이미 처리됨
    // 중복 처리 방지 (레이스 컨디션)
    MangoUtils.log('info', `Sequential GENERATION_ERROR ignored (handled inline): ${msg.error}`);
  }
}

// ─── Sequential complete handler ───
async function handleSequentialComplete(mediaDataUrl, mediaUrl, uiDownloaded = false, fallbackUrl = null, senderTabId = null) {
  const item = sm.currentItem;
  sm.markDownloading();

  const filename = generateFilename(sm.currentIndex, sm.platform, sm.mediaType);
  broadcastLog(`handleSequentialComplete: mode=${sm.mode}, mediaType=${sm.mediaType}, hasUrl=${!!mediaUrl}, hasDataUrl=${!!mediaDataUrl}, hasFallback=${!!fallbackUrl}`, 'info');

  // ui-download 마커 처리: chrome.downloads에서 실제 URL 찾기
  let _uiDownloadId = null; // UI 다운로드 ID (나중에 삭제용)
  if (mediaUrl === 'ui-download') {
    if (mediaDataUrl) {
      // dataUrl이 이미 있음 (inject.js blob 캡처) → URL 검색 불필요, downloadId만 찾아서 정리용으로 저장
      // idOnly=true: in_progress여도 즉시 반환 (완료 대기 없음)
      broadcastLog('ui-download + dataUrl 있음 → downloadId 검색 (정리용)...', 'info');
      const dlInfo = await findRecentDownloadUrl(30000, sm.mediaType, 0, true);
      _uiDownloadId = dlInfo?.downloadId || null;
      mediaUrl = null; // dataUrl 사용하므로 mediaUrl 불필요
      broadcastLog(`Flow UI 다운로드 정리 예약: id=${_uiDownloadId}`, 'info');
    } else {
    // 비디오 1080p 업스케일은 서버 처리 시간이 길므로 폴링 대기 (최대 5분)
    const pollTimeout = sm.mediaType === 'video' ? 300000 : 0;
    broadcastLog(`ui-download 감지 (${sm.mediaType}) — chrome.downloads에서 실제 URL 검색${pollTimeout ? ` (업스케일 대기 최대 ${pollTimeout/1000}초)` : ''}...`, 'info');
    const dlInfo = await findRecentDownloadUrl(120000, sm.mediaType, pollTimeout);
    if (dlInfo?.url && !dlInfo.url.startsWith('blob:')) {
      mediaUrl = dlInfo.url;
      _uiDownloadId = dlInfo.downloadId || null;
      broadcastLog(`다운로드 URL 복구: ${mediaUrl.substring(0, 80)}`, 'info');
    } else if (dlInfo?.url?.startsWith('blob:')) {
      // blob: URL → content script 경유 fetch 시도 (SW에서 blob: 직접 접근 불가)
      _uiDownloadId = dlInfo.downloadId || null;
      let fetchedViaContentScript = false;
      if (senderTabId) {
        try {
          broadcastLog(`blob URL 감지 → content script 경유 fetch 시도...`, 'info');
          const result = await chrome.tabs.sendMessage(senderTabId, { type: 'FETCH_BLOB_AS_BASE64', url: dlInfo.url });
          if (result?.ok && result.dataUrl) {
            mediaDataUrl = result.dataUrl;
            mediaUrl = null;
            fetchedViaContentScript = true;
            broadcastLog(`✓ blob fetch 성공 (${Math.round(result.size / 1024)}KB) — 다운로드 파일 직접 사용`, 'info');
          } else {
            broadcastLog(`content script blob fetch 실패: ${result?.error || '알 수 없음'} → 원본 URL 폴백`, 'warn');
          }
        } catch (e) {
          broadcastLog(`content script 연결 실패: ${e.message} → 원본 URL 폴백`, 'warn');
        }
      }
      if (!fetchedViaContentScript) {
        if (fallbackUrl) {
          mediaUrl = fallbackUrl;
          broadcastLog(`폴백: 원본 URL 사용 (${fallbackUrl.substring(0, 60)})`, 'warn');
        } else {
          mediaUrl = null;
          broadcastLog('blob fetch 실패, fallbackUrl 없음 — 업로드 스킵', 'error');
        }
      }
    } else if (fallbackUrl) {
      broadcastLog(`ui-download 타임아웃 → 원본 URL로 폴백: ${fallbackUrl.substring(0, 60)}`, 'warn');
      mediaUrl = fallbackUrl;
      uiDownloaded = false;
    } else {
      broadcastLog('ui-download: 최근 다운로드를 찾을 수 없음 — 업로드 스킵', 'warn');
      mediaUrl = null;
    }
    } // end else (mediaDataUrl 없는 경우)
  }

  // Flow 비디오 품질 업스케일 적용 (UI가 이미 최적 품질로 다운로드한 경우 스킵)
  if (mediaUrl && sm.platform === 'flow' && sm.mediaType === 'video' && !uiDownloaded) {
    const videoQuality = automationSettings?.download?.videoQuality || '720p';
    const originalUrl = mediaUrl;
    mediaUrl = applyFlowVideoQuality(mediaUrl, videoQuality);
    if (mediaUrl !== originalUrl) {
      broadcastLog(`Flow 비디오 품질 적용: ${videoQuality}`, 'info');
    }
  }

  let _uploadBlob = null; // 업로드용 blob (프로젝트 폴더 저장 + 중복 다운로드 방지)
  broadcastLog(`[upload-check] mode=${sm.mode}, projectId=${sm.projectId}, mediaUrl=${!!mediaUrl}, mediaDataUrl=${!!mediaDataUrl}, reviewMode=${reviewModeEnabled}`, 'info');
  if (sm.mode === 'mangohub' && sm.projectId) {
    if (reviewModeEnabled) {
      // 검토 모드: 즉시 업로드하지 않고 검토 큐에 추가
      const reviewItem = {
        id: MangoUtils.generateId(),
        segmentIndex: item.segmentIndex,
        projectId: sm.projectId,
        projectName: sm._config?.projectName || sm._config?.projectId || sm.projectId,
        platform: sm.platform,
        apiType: sm.apiType || 'longform',
        mediaType: sm.mediaType,
        prompt: item.prompt,
        text: item.text,
        mediaUrl: mediaUrl || null,
        mediaDataUrl: (sm.mediaType === 'image' && mediaDataUrl) ? mediaDataUrl : null,
        originalImageUrl: item.sourceImageUrl || null,
        _isThumbnail: !!item._isThumbnail,
        status: 'pending',
        error: null,
        createdAt: Date.now(),
        reviewedAt: null,
        uploadedAt: null
      };
      await addReviewItem(reviewItem);
      sm.markSuccess({ segmentIndex: item.segmentIndex, review: true });
      broadcastState(getExtendedSnapshot());
      broadcastLog(`검토 대기열 추가: ${filename}`, 'info');
    } else {
      // 기존 동작: 즉시 업로드
      sm.markUploading();
      broadcastLog(`업로드 시작: segment=${item.segmentIndex}, mediaDataUrl=${!!mediaDataUrl}, mediaUrl=${!!mediaUrl}`, 'info');
      try {
        let blob;
        if (mediaDataUrl) {
          // dataUrl 있으면 우선 사용 (2K/4K fife URL에서 변환된 경우 포함)
          broadcastLog(`dataUrl → blob 변환 중...`, 'info');
          blob = await fetch(mediaDataUrl).then(r => r.blob());
          broadcastLog(`blob 변환 완료: ${Math.round(blob.size/1024)}KB`, 'info');
        } else if (mediaUrl) {
          blob = await fetchMediaWithCookies(mediaUrl);
        } else {
          throw new Error('No media data available');
        }

        // ─── 영상 사전 검증 — 실패한 Veo 출력 차단 (0초/정지프레임 영상) ───
        // 사용자 보고: Flow 가 가끔 0초 짜리 정지 이미지 같은 mp4 를 반환. 그대로 업로드되면
        // MangoHub 에 쓰레기 파일이 쌓임. duration < 1.5초 거나 size 비정상이면 reject.
        if (!item._isThumbnail && sm.mediaType === 'video') {
          const v = await validateVideoBlob(blob);
          broadcastLog(`영상 검증: ${v.valid ? '✓' : '✗'} duration=${v.duration?.toFixed?.(2) || '?'}s, size=${Math.round(blob.size/1024)}KB${v.reason ? ` (${v.reason})` : ''}`, v.valid ? 'info' : 'warn');
          if (!v.valid) {
            const err = new Error(`영상 손상 — ${v.reason} (duration=${v.duration?.toFixed?.(2) || '?'}s, ${Math.round(blob.size/1024)}KB)`);
            err.errorCode = 'VIDEO_CORRUPTED';
            throw err;
          }
        }

        _uploadBlob = blob; // 프로젝트 폴더 저장용 보관
        _reuploadBlobCache.set(item.segmentIndex, blob); // 재업로드용 캐시
        if (item._isThumbnail) {
          // 썸네일 이미지 업로드
          await MangoHubAPI.uploadThumbnailImage(sm.projectId, item.segmentIndex, blob, filename, sm.apiType);
          broadcastLog(`썸네일 업로드 완료: concept ${item.segmentIndex}`, 'success');
        } else if (sm.mediaType === 'video') {
          await MangoHubAPI.uploadVideo(sm.projectId, item.segmentIndex, blob, filename, sm.apiType, uploadMetaFor(item.segmentIndex, item));
        } else {
          await MangoHubAPI.uploadImage(sm.projectId, item.segmentIndex, blob, filename, sm.apiType, uploadMetaFor(item.segmentIndex, item));
        }
        sm.markSuccess({ segmentIndex: item.segmentIndex, mediaUrl: mediaUrl || null, mediaDataUrl: mediaDataUrl || null, isThumbnail: !!item._isThumbnail });
        broadcastState(getExtendedSnapshot());
        broadcastLog(`업로드 완료: ${filename}`, 'success');
        await checkVerifyNeeded(); // N개마다 서버 검증
        // 업로드 성공 후 Flow UI 다운로드 원본 파일 정리
        if (_uiDownloadId) {
          try {
            await chrome.downloads.removeFile(_uiDownloadId);
            chrome.downloads.erase({ id: _uiDownloadId });
            broadcastLog('UI 다운로드 원본 파일 삭제', 'info');
          } catch (e) { /* 이미 삭제됐거나 접근 불가 */ }
        }
      } catch (err) {
        if (err.message === 'AUTH_EXPIRED') {
          sm.pause();
          broadcastState({ ...getExtendedSnapshot(), authExpired: true });
          return;
        }
        // VIDEO_CORRUPTED — 검증 단계에서 차단된 영상 (0초/정지프레임 등).
        // 업로드 안 함 + 다음 항목으로 (이미 사후 reload 가 아래에서 동작).
        const isCorrupted = err.errorCode === 'VIDEO_CORRUPTED';
        const errLabel = isCorrupted ? '영상 손상 차단' : '업로드 실패';
        broadcastLog(`${errLabel}: ${err.message} → 탭 새로고침 후 다음 항목`, isCorrupted ? 'warn' : 'error');
        sm.results.push({ success: false, index: sm._resultIndex(), segmentIndex: item.segmentIndex, error: err.message, uploadFailed: !isCorrupted, videoCorrupted: isCorrupted, mediaUrl: mediaUrl || null, mediaDataUrl: mediaDataUrl || null, isThumbnail: !!item._isThumbnail });
        // 업로드 실패해도 Flow UI 다운로드 원본 파일 정리 (로컬 저장 후 원본 삭제)
        if (_uiDownloadId) {
          try {
            await chrome.downloads.removeFile(_uiDownloadId);
            chrome.downloads.erase({ id: _uiDownloadId });
            broadcastLog('UI 다운로드 원본 파일 삭제 (업로드 실패 후 정리)', 'info');
          } catch (e) { /* 이미 삭제됐거나 접근 불가 */ }
        }
        // 탭 새로고침 (DOM/전역 상태 오염 방지)
        if (activeTabIds[0]) {
          try {
            await chrome.tabs.reload(activeTabIds[0]);
            await MangoUtils.sleep(5000);
            broadcastLog('탭 새로고침 완료', 'info');
          } catch (e) {
            broadcastLog(`탭 새로고침 실패 (무시하고 계속): ${e.message}`, 'warn');
          }
        }
        sm.transition(AutoState.COOLDOWN);
      }

      // MangoHub 업로드 완료 → 프로젝트 폴더에도 저장
      // UI 다운로드는 Chrome 기본 폴더로 가므로, URL이 있으면 프로젝트 폴더에 별도 저장
      {
        const dlFilename = getDownloadPath(filename, !!item._isThumbnail);
        const saveUrl = (mediaUrl && !mediaUrl.startsWith('blob:')) ? mediaUrl
                      : (fallbackUrl && !fallbackUrl.startsWith('blob:')) ? fallbackUrl
                      : mediaDataUrl;
        if (saveUrl) {
          try {
            await chrome.downloads.download({
              url: saveUrl,
              filename: dlFilename,
              saveAs: false
            });
            broadcastLog(`프로젝트 폴더 저장: ${filename}`, 'info');
          } catch (dlErr) {
            broadcastLog(`프로젝트 폴더 저장 실패: ${dlErr.message}`, 'warn');
          }
        } else {
          broadcastLog('프로젝트 폴더 저장 스킵: 사용 가능한 URL 없음', 'warn');
        }
      }
    }

    // MangoHub 모드에서도 로컬 다운로드 (PC에 작업 내역 보관) — blob 재사용이 안 된 경우
    // _uploadBlob으로 프로젝트 폴더에 이미 저장했으면 중복 다운로드 방지
    if (_uploadBlob) {
      broadcastLog('프로젝트 폴더에 이미 저장됨 — 로컬 재다운로드 건너뛰기', 'info');
    } else if (uiDownloaded && !sm._config?.projectId && (mediaDataUrl || mediaUrl)) {
      // standalone 모드에서만 URL 기반 다운로드 시도
      const saveUrl = mediaDataUrl || mediaUrl;
      try {
        const dlFilename = getDownloadPath(filename, !!item._isThumbnail);
        await chrome.downloads.download({
          url: saveUrl,
          filename: dlFilename,
          saveAs: false
        });
        broadcastLog(`프로젝트 폴더 저장: ${filename}`, 'info');
      } catch (dlErr) {
        broadcastLog(`프로젝트 폴더 저장 실패: ${dlErr.message}`, 'warn');
      }
    } else if (uiDownloaded) {
      // UI가 이미 PC에 다운로드했고 URL도 없음 — 건너뛰기
      broadcastLog('UI 다운로드 완료 상태 — 로컬 재다운로드 건너뛰기', 'info');
    } else {
      try {
        const dlFilename = getDownloadPath(filename, !!item._isThumbnail);
        const downloadUrl = mediaUrl || mediaDataUrl;
        if (downloadUrl) {
          await chrome.downloads.download({
            url: downloadUrl,
            filename: dlFilename,
            saveAs: false
          });
          broadcastLog(`로컬 다운로드: ${filename}`, 'info');
          // UI 다운로드 파일 정리 (중복 방지: 올바른 이름으로 재다운로드했으므로 원본 삭제)
          if (_uiDownloadId) {
            try {
              await chrome.downloads.removeFile(_uiDownloadId);
              chrome.downloads.erase({ id: _uiDownloadId });
              broadcastLog('UI 다운로드 원본 파일 삭제', 'info');
            } catch (e) { /* 이미 삭제됐거나 접근 불가 */ }
          }
        }
      } catch (dlErr) {
        broadcastLog(`로컬 다운로드 실패 (업로드는 완료): ${dlErr.message}`, 'warn');
      }
    }
  } else {
    // Standalone - download locally via chrome.downloads (브라우저 쿠키 자동 포함)
    if (uiDownloaded && (mediaDataUrl || mediaUrl)) {
      // UI가 이미 PC에 다운로드했지만, 프로젝트 폴더에 올바른 이름으로 저장
      const saveUrl = mediaDataUrl || mediaUrl;
      try {
        const dlFilename = getDownloadPath(filename, false);
        await chrome.downloads.download({
          url: saveUrl,
          filename: dlFilename,
          saveAs: false
        });
        sm.markSuccess({ downloaded: filename });
        broadcastState(getExtendedSnapshot());
        broadcastLog(`프로젝트 폴더 저장: ${filename}`, 'success');
      } catch (dlErr) {
        broadcastLog(`프로젝트 폴더 저장 실패: ${dlErr.message}`, 'warn');
        sm.markSuccess({ downloaded: filename, uiDownloaded: true });
        broadcastState(getExtendedSnapshot());
      }
    } else if (uiDownloaded) {
      // UI가 이미 PC에 다운로드했고 URL도 없음 — 건너뛰기
      sm.markSuccess({ downloaded: filename, uiDownloaded: true });
      broadcastState(getExtendedSnapshot());
      broadcastLog(`UI 다운로드 완료 (재다운로드 건너뛰기): ${filename}`, 'success');
    } else {
      try {
        const dlFilename = getDownloadPath(filename, false);
        const downloadUrl = mediaUrl || mediaDataUrl;
        await chrome.downloads.download({
          url: downloadUrl,
          filename: dlFilename,
          saveAs: false
        });
        sm.markSuccess({ downloaded: filename });
        broadcastState(getExtendedSnapshot());
        broadcastLog(`다운로드: ${filename}`, 'success');
        // UI 다운로드 파일 정리 (standalone 모드)
        if (_uiDownloadId) {
          try {
            await chrome.downloads.removeFile(_uiDownloadId);
            chrome.downloads.erase({ id: _uiDownloadId });
            broadcastLog('UI 다운로드 원본 파일 삭제', 'info');
          } catch (e) { /* 이미 삭제됐거나 접근 불가 */ }
        }
      } catch (err) {
        // 다운로드 실패: 기록 후 다음 진행
        broadcastLog(`다운로드 실패: ${err.message} (다음 항목 진행)`, 'error');
        sm.results.push({ success: false, index: sm._resultIndex(), error: err.message });
        sm.transition(AutoState.COOLDOWN);
      }
    }
  }

  // Store result
  allResults.push({
    index: sm._resultIndex(),
    segmentIndex: item.segmentIndex,
    success: true,
    dataUrl: mediaDataUrl || mediaUrl,
    filename
  });

  // Download delay: 순차 모드에서는 스킵, 동시 모드일 때만 적용
  // Flow 이미지는 항상 스킵 (빠른 처리)
  if (concurrentCount > 1) {
    const downloadDelay = (automationSettings?.download?.delay || 2) * 1000;
    if (downloadDelay > 0) {
      broadcastLog(`다운로드 대기 ${Math.round(downloadDelay / 1000)}초...`, 'info');
      await MangoUtils.sleep(downloadDelay);
    }
  }

  // ─── 프레임→영상/이미지 모드: 매 작업 완료 후 자동 reload ───
  // Flow UI 가 이전 소스 이미지를 DOM/내부 state 에 잔존시켜 다음 작업에서:
  //   (a) "이미 업로드됨" 으로 거부 (IMAGE_REJECTED)
  //   (b) 더 위험: 이전 이미지로 새 영상 생성
  // 사용자 확인 시나리오: image-video 65개 큐 중 막판 거부 → 새로고침 → 정상.
  // 판정: item 에 source 이미지(URL or dataUrl) 가 있었으면 image-to-* 모드.
  // 동시 모드 (concurrent>1) 와 thumbnail (탭 별도 처리) 제외.
  const hadSourceImage = !!(item?.sourceImageUrl || item?.sourceImageDataUrl);
  const needPreReload = hadSourceImage
                        && !item._isThumbnail
                        && concurrentCount <= 1
                        && activeTabIds[0];
  if (needPreReload) {
    try {
      // ⚠️ Grok 은 생성 후 URL 이 /imagine/post/<id> (결과 게시물)로 바뀜.
      //    단순 reload 하면 그 post 페이지를 다시 로드 → 업로드 UI 없는 곳에서 멈춤.
      //    따라서 Grok 은 깨끗한 생성 페이지(/imagine)로 명시 이동.
      const tabId = activeTabIds[0];
      let curUrl = '';
      try { const t = await chrome.tabs.get(tabId); curUrl = t?.url || ''; } catch (_) {}
      const isGrok = sm.platform === 'grok' || /grok\.com/i.test(curUrl);
      // 홈 = /imagine 또는 grok.com/ (새 채팅). 둘 다 '깨끗한 생성 페이지' 다 (2026-12-07).
      const onGrokHome = /grok\.com\/(imagine\/?)?($|\?)/i.test(curUrl);
      const driftedAway = isGrok && !onGrokHome; // 홈 외 (/imagine/post, /c/ 등)
      if (isGrok && driftedAway) {
        let grokHome = 'https://grok.com/imagine';
        try { grokHome = (await chrome.storage.local.get('grokHomeUrl')).grokHomeUrl || grokHome; } catch (_) {}
        broadcastLog(`프레임→영상: Grok 결과 페이지(${curUrl.slice(0, 60)}) → 생성 홈(${grokHome})으로 이동`, 'info');
        await chrome.tabs.update(tabId, { url: grokHome });
      } else {
        broadcastLog('프레임→영상/이미지 모드: 다음 작업 전 탭 새로고침 (이전 이미지 잔존 방지)', 'info');
        await chrome.tabs.reload(tabId);
      }
      await MangoUtils.sleep(5000);
      broadcastLog('탭 초기화 완료', 'info');
    } catch (e) {
      broadcastLog(`사전 초기화 실패 (무시하고 계속): ${e.message}`, 'warn');
    }
  }

  await handleCooldownAndNext();
}

// ─── Concurrent complete handler ───
async function handleConcurrentComplete(tabId, mediaDataUrl, success, errorMsg, mediaUrl, uiDownloaded = false, fallbackUrl = null) {
  const task = activeTasks.get(tabId);
  if (!task) {
    MangoUtils.log('warn', 'Received completion from unknown tab:', tabId);
    return;
  }

  // 타임아웃 해제
  if (task.timeoutId) clearTimeout(task.timeoutId);

  task.status = success ? 'completed' : 'failed';
  const item = task.item;
  const itemIndex = task.index;
  // 파일명은 큐 인덱스 기준 (resultIndex가 아닌 실제 큐 위치)
  const filename = generateFilename(task.queueIndex ?? itemIndex, sm.platform, sm.mediaType);

  // ui-download 마커 처리 (concurrent)
  let _uiDownloadId = null;
  if (mediaUrl === 'ui-download') {
    if (mediaDataUrl) {
      // dataUrl 이미 있음 → downloadId만 찾아서 정리용으로 저장 (idOnly=true: 완료 대기 없음)
      broadcastLog('ui-download + dataUrl 있음 (concurrent) → downloadId 검색...', 'info');
      const dlInfo = await findRecentDownloadUrl(30000, sm.mediaType, 0, true);
      _uiDownloadId = dlInfo?.downloadId || null;
      mediaUrl = null;
    } else {
    const pollTimeout = sm.mediaType === 'video' ? 300000 : 0;
    broadcastLog(`ui-download 감지 (concurrent, ${sm.mediaType}) — chrome.downloads에서 실제 URL 검색${pollTimeout ? ` (업스케일 대기 최대 ${pollTimeout/1000}초)` : ''}...`, 'info');
    const dlInfo = await findRecentDownloadUrl(120000, sm.mediaType, pollTimeout);
    if (dlInfo?.url && !dlInfo.url.startsWith('blob:')) {
      mediaUrl = dlInfo.url;
      _uiDownloadId = dlInfo.downloadId || null;
      broadcastLog(`다운로드 URL 복구: ${mediaUrl.substring(0, 80)}`, 'info');
    } else if (dlInfo?.url?.startsWith('blob:')) {
      // blob: URL → content script 경유 fetch 시도 (concurrent)
      _uiDownloadId = dlInfo.downloadId || null;
      let fetchedViaContentScript = false;
      if (tabId) {
        try {
          broadcastLog(`blob URL 감지 (concurrent) → content script 경유 fetch 시도...`, 'info');
          const result = await chrome.tabs.sendMessage(tabId, { type: 'FETCH_BLOB_AS_BASE64', url: dlInfo.url });
          if (result?.ok && result.dataUrl) {
            mediaDataUrl = result.dataUrl;
            mediaUrl = null;
            fetchedViaContentScript = true;
            broadcastLog(`✓ blob fetch 성공 (${Math.round(result.size / 1024)}KB)`, 'info');
          } else {
            broadcastLog(`content script blob fetch 실패: ${result?.error || '알 수 없음'} → 원본 URL 폴백`, 'warn');
          }
        } catch (e) {
          broadcastLog(`content script 연결 실패: ${e.message} → 원본 URL 폴백`, 'warn');
        }
      }
      if (!fetchedViaContentScript) {
        if (fallbackUrl) {
          mediaUrl = fallbackUrl;
          broadcastLog(`폴백: 원본 URL 사용 (${fallbackUrl.substring(0, 60)})`, 'warn');
        } else {
          mediaUrl = null;
        }
      }
    } else if (fallbackUrl) {
      broadcastLog(`ui-download 타임아웃 → 원본 URL로 폴백: ${fallbackUrl.substring(0, 60)}`, 'warn');
      mediaUrl = fallbackUrl;
      uiDownloaded = false;
    } else {
      broadcastLog('ui-download: 최근 다운로드를 찾을 수 없음', 'warn');
      mediaUrl = null;
    }
    } // end else (mediaDataUrl 없는 경우, concurrent)
  }

  // Flow 비디오 품질 업스케일 적용 (concurrent) — UI 다운로드 시 스킵
  if (mediaUrl && sm.platform === 'flow' && sm.mediaType === 'video' && !uiDownloaded) {
    const videoQuality = automationSettings?.download?.videoQuality || '720p';
    const originalUrl = mediaUrl;
    mediaUrl = applyFlowVideoQuality(mediaUrl, videoQuality);
    if (mediaUrl !== originalUrl) {
      broadcastLog(`Flow 비디오 품질 적용: ${videoQuality}`, 'info');
    }
  }

  if (success && (mediaDataUrl || mediaUrl)) {
    let _uploadBlob = null; // blob 재사용 (프로젝트 폴더 저장용)
    if (sm.mode === 'mangohub' && sm.projectId) {
      if (reviewModeEnabled) {
        // 검토 모드: 즉시 업로드하지 않고 검토 큐에 추가
        const reviewItem = {
          id: MangoUtils.generateId(),
          segmentIndex: item.segmentIndex,
          projectId: sm.projectId,
          projectName: sm._config?.projectName || sm._config?.projectId || sm.projectId,
          platform: sm.platform,
          apiType: sm.apiType || 'longform',
          mediaType: sm.mediaType,
          prompt: item.prompt,
          text: item.text,
          mediaUrl: mediaUrl || null,
          mediaDataUrl: (sm.mediaType === 'image' && mediaDataUrl) ? mediaDataUrl : null,
          originalImageUrl: item.sourceImageUrl || null,
          _isThumbnail: !!item._isThumbnail,
          status: 'pending',
          error: null,
          createdAt: Date.now(),
          reviewedAt: null,
          uploadedAt: null
        };
        await addReviewItem(reviewItem);
        broadcastLog(`검토 대기열 추가: ${filename}`, 'info');
        sm.results.push({ success: true, index: itemIndex, segmentIndex: item.segmentIndex, review: true });
      } else {
        // 기존 동작: 즉시 업로드
        try {
          let blob;
          if (mediaDataUrl) {
            blob = await fetch(mediaDataUrl).then(r => r.blob());
          } else if (mediaUrl) {
            blob = await fetchMediaWithCookies(mediaUrl);
          }
          _uploadBlob = blob;
          _reuploadBlobCache.set(item.segmentIndex, blob); // 재업로드/검증용 캐시
          if (item._isThumbnail) {
            await MangoHubAPI.uploadThumbnailImage(sm.projectId, item.segmentIndex, blob, filename, sm.apiType);
            broadcastLog(`썸네일 업로드 완료: concept ${item.segmentIndex}`, 'success');
          } else if (sm.mediaType === 'video') {
            await MangoHubAPI.uploadVideo(sm.projectId, item.segmentIndex, blob, filename, sm.apiType, uploadMetaFor(item.segmentIndex, item));
          } else {
            await MangoHubAPI.uploadImage(sm.projectId, item.segmentIndex, blob, filename, sm.apiType, uploadMetaFor(item.segmentIndex, item));
          }
          broadcastLog(`업로드 완료: ${filename}`, 'success');
          sm.results.push({ success: true, index: itemIndex, segmentIndex: item.segmentIndex, isThumbnail: !!item._isThumbnail, mediaUrl: mediaUrl || null, mediaDataUrl: mediaDataUrl || null });
          await checkVerifyNeeded(); // N개마다 서버 검증
        } catch (err) {
          if (err.message === 'AUTH_EXPIRED') {
            sm.pause();
            broadcastState({ ...getExtendedSnapshot(), authExpired: true });
            return;
          }
          // 🔑 업로드 실패 후 다음 세그먼트 오염 방지 위해 탭 새로고침.
          broadcastLog(`업로드 실패: ${err.message} → 탭 새로고침`, 'error');
          sm.results.push({ success: false, index: itemIndex, error: err.message });
          if (activeTabIds[0]) {
            try {
              await chrome.tabs.reload(activeTabIds[0]);
              await MangoUtils.sleep(5000);
              broadcastLog('탭 새로고침 완료', 'info');
            } catch (e) {
              broadcastLog(`탭 새로고침 실패 (무시하고 계속): ${e.message}`, 'warn');
            }
          }
        }
      }

      // MangoHub 업로드 완료 → 프로젝트 폴더에도 저장 (URL 방식, service worker에서 blob URL 불가)
      const concSaveUrl = (mediaUrl && !mediaUrl.startsWith('blob:')) ? mediaUrl
                        : (fallbackUrl && !fallbackUrl.startsWith('blob:')) ? fallbackUrl
                        : mediaDataUrl;
      if (concSaveUrl) {
        try {
          const dlFilename = getDownloadPath(filename, !!item._isThumbnail);
          await chrome.downloads.download({
            url: concSaveUrl,
            filename: dlFilename,
            saveAs: false
          });
          broadcastLog(`프로젝트 폴더 저장 (concurrent): ${filename}`, 'info');
        } catch (dlErr) {
          broadcastLog(`프로젝트 폴더 저장 실패 (concurrent): ${dlErr.message}`, 'warn');
        }
      }
    } else {
      if (uiDownloaded && (mediaDataUrl || mediaUrl)) {
        // 프로젝트 폴더에 올바른 이름으로 저장
        const saveUrl = mediaDataUrl || mediaUrl;
        try {
          const dlFilename = getDownloadPath(filename, false);
          await chrome.downloads.download({
            url: saveUrl,
            filename: dlFilename,
            saveAs: false
          });
          broadcastLog(`프로젝트 폴더 저장 (concurrent): ${filename}`, 'success');
          sm.results.push({ success: true, index: itemIndex, downloaded: filename });
        } catch (dlErr) {
          broadcastLog(`프로젝트 폴더 저장 실패 (concurrent): ${dlErr.message}`, 'warn');
          sm.results.push({ success: true, index: itemIndex, downloaded: filename, uiDownloaded: true });
        }
      } else if (uiDownloaded) {
        broadcastLog(`UI 다운로드 완료 (재다운로드 건너뛰기, concurrent): ${filename}`, 'success');
        sm.results.push({ success: true, index: itemIndex, downloaded: filename, uiDownloaded: true });
      } else {
        try {
          const dlFilename = getDownloadPath(filename, false);
          const downloadUrl = mediaUrl || mediaDataUrl;
          await chrome.downloads.download({
            url: downloadUrl,
            filename: dlFilename,
            saveAs: false
          });
          broadcastLog(`다운로드: ${filename}`, 'success');
          sm.results.push({ success: true, index: itemIndex, downloaded: filename });
          if (_uiDownloadId) {
            try { await chrome.downloads.removeFile(_uiDownloadId); chrome.downloads.erase({ id: _uiDownloadId }); } catch (e) {}
          }
        } catch (err) {
          broadcastLog(`다운로드 실패: ${err.message}`, 'error');
          sm.results.push({ success: false, index: itemIndex, error: err.message });
        }
      }
    }

    allResults.push({
      index: itemIndex,
      segmentIndex: item.segmentIndex,
      success: true,
      dataUrl: mediaDataUrl || mediaUrl,
      filename
    });

  } else {
    // 실패 → 검열 에러이면 LLM 수정 후 큐에 재삽입
    // 오디오 실패/일시적 오류는 LLM 수정 불필요 (프롬프트 문제 아님)
    const llmCfg = automationSettings?.llm;
    const llmMaxAttempts = llmCfg?.retryCount || 3;
    const llmAttemptsSoFar = item._llmRewriteCount || 0;
    const errorLower = (errorMsg || '').toLowerCase();
    const isAudioFailedPipe = errorLower.includes('audio') && errorLower.includes('failed');
    const isSomethingWrongPipe = errorLower.includes('something went wrong');
    const skipLlmPipe = isAudioFailedPipe || isSomethingWrongPipe;
    const isCensorship = !skipLlmPipe && isCensorshipError(errorMsg, '');

    broadcastLog(`[파이프라인] LLM 조건: enabled=${!!llmCfg?.enabled}, hasKey=${!!llmCfg?.kieApiKey}, isThumbnail=${!!item._isThumbnail}, isCensorship=${isCensorship}, skipLlm=${skipLlmPipe}, attempts=${llmAttemptsSoFar}/${llmMaxAttempts}, error="${(errorMsg||'').substring(0,80)}"`, 'info');

    if (llmCfg?.enabled && llmCfg?.kieApiKey &&
        !item._isThumbnail &&
        isCensorship &&
        llmAttemptsSoFar < llmMaxAttempts) {
      broadcastLog(`검열 에러 [${itemIndex + 1}] → LLM 프롬프트 수정 (${llmAttemptsSoFar + 1}/${llmMaxAttempts})`, 'info');
      const originalPrompt = item._originalPrompt || item.prompt;
      const rewritten = await rewritePromptWithLLM(originalPrompt, llmCfg.kieApiKey);
      if (rewritten) {
        item._originalPrompt = item._originalPrompt || item.prompt;
        item.prompt = rewritten;
        item._llmRewriteCount = llmAttemptsSoFar + 1;
        // 큐 끝에 다시 추가하여 재시도
        sm.queue.push(item);
        broadcastLog(`LLM 수정본 #${llmAttemptsSoFar + 1} 재시도 예약: [${itemIndex + 1}]`, 'info');
      } else {
        sm.results.push({ success: false, index: itemIndex, error: errorMsg || 'Failed' });
      }
    } else {
      broadcastLog(`실패 [${itemIndex + 1}]: ${errorMsg || 'Unknown error'}`, 'error');
      sm.results.push({ success: false, index: itemIndex, error: errorMsg || 'Failed' });
    }
  }

  // 슬롯 해제 및 진행 상황 업데이트
  activeTasks.delete(tabId);
  sm.currentIndex = sm.results.length;
  broadcastState(getExtendedSnapshot());

  // 빈 슬롯에 다음 항목 전송 (전송 간격 적용)
  if (pipelineNextIdx < sm.queue.length) {
    const delay = Math.max(3000, promptDelay);
    broadcastLog(`다음 전송까지 ${Math.round(delay/1000)}초 대기...`, 'info');
    await MangoUtils.sleep(delay);
    await sendNextPipelineItem();
  }
  checkPipelineCompletion();
}

// ─── Generate filename ───
function generateFilename(index, platform, mediaType) {
  // MangoHub: segmentIndex (서버 기준 번호로 중단/재시작 시에도 일관됨)
  // Retry: _originalIndex (원래 대기열 위치)
  // Standalone: 배열 인덱스
  const item = sm.queue[index];
  let displayIndex;
  if (sm.mode === 'mangohub' && item?.segmentIndex !== undefined) {
    // longform/shortform: seg.index는 서버에서 1-based
    // longform-v2/mangomaker/thumbnail: 0-based → +1 필요
    displayIndex = (sm.apiType === 'mangomaker' || sm.apiType === 'longform-v2' || item._isThumbnail)
      ? item.segmentIndex + 1
      : item.segmentIndex;
  } else if (sm._useOriginalIndex && item?._originalIndex !== undefined) {
    displayIndex = item._originalIndex + 1;
  } else {
    displayIndex = index + 1;
  }
  const idx = String(displayIndex).padStart(3, '0');
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const ext = mediaType === 'video' ? 'mp4' : 'png';

  // 썸네일: 날짜_프로젝트명_썸네일_번호.png
  if (item?._isThumbnail) {
    const projectName = sm._config?.projectName || 'project';
    const safeName = String(projectName).replace(/[^a-zA-Z0-9가-힣_-]/g, '_').substring(0, 20);
    return `${date}_${safeName}_썸네일_${idx}.${ext}`;
  }

  const model = getModelName(platform) || platform || 'auto';
  const pattern = automationSettings?.download?.naming || 'idx_model_date';
  switch (pattern) {
    case 'idx_date_model':
      return `${idx}_${date}_${model}.${ext}`;
    case 'idx_prompt_date': {
      const prompt = item?.text?.replace(/[^a-zA-Z0-9가-힣]/g, '_').substring(0, 20) || 'prompt';
      return `${idx}_${prompt}_${date}.${ext}`;
    }
    default:
      return `${idx}_${model}_${date}.${ext}`;
  }
}

// ─── Get specific model name for filename ───
function getModelName(platform) {
  switch (platform) {
    case 'grok': return 'grok';
    case 'flow': return automationSettings?.flowVideo?.model || automationSettings?.veo?.model || 'flow';
    case 'whisk': return automationSettings?.image?.model || 'whisk';
    default: return platform;
  }
}

// ─── Get download path with per-project folder support ───
function getDownloadPath(filename, isThumbnail) {
  if (isThumbnail) {
    return `MangoAuto/썸네일/${filename}`;
  }
  const perProject = automationSettings?.download?.perProject;
  if (perProject && sm._config?.projectId && sm.mode === 'mangohub') {
    const projectName = sm._config?.projectName ||
      sm._config?.projectId ||
      'project';
    const safeName = String(projectName).replace(/[^a-zA-Z0-9가-힣_-]/g, '_').substring(0, 30);
    return `MangoAuto/${safeName}/${filename}`;
  }
  return `MangoAuto/${filename}`;
}

// ─── Cooldown with random range ───
async function handleCooldownAndNext() {
  if (sm.state === AutoState.COOLDOWN) {
    broadcastState(getExtendedSnapshot());
    let min, max;
    if (false) {
      // (구: Flow 짧은 쿨다운 하드코딩 제거 — 사용자 설정값 사용)

    } else {
      min = sm._cooldownMin || 10000;
      max = sm._cooldownMax || 15000;
    }
    const delay = min + Math.random() * (max - min);
    broadcastLog(`쿨다운 ${Math.round(delay / 1000)}초...`, 'info');
    await MangoUtils.sleep(delay);
    sm.next();
    broadcastState(getExtendedSnapshot());
    if (sm.state === AutoState.PREPARING) {
      await runLoop();
    } else if (sm.state === AutoState.COMPLETED && _uploadsSinceVerify > 0) {
      // 자동화 완료 시 남은 업로드 최종 검증
      await verifyAndReuploadMissing();
      broadcastState(getExtendedSnapshot());
    }
  }
}

// ─── Batch server verification (N개마다 서버 검증 + 누락분 자동 재업로드) ───
const VERIFY_INTERVAL = 10; // 업로드 10개마다 서버 검증

async function verifyAndReuploadMissing() {
  if (sm.mode !== 'mangohub' || !sm.projectId) return;

  broadcastLog(`서버 검증 시작 (${_uploadsSinceVerify}개 업로드 후)...`, 'info');
  _uploadsSinceVerify = 0;

  try {
    const project = await MangoHubAPI.getProject(sm.projectId, sm.apiType);

    // 세그먼트 맵 빌드
    let segments;
    if (sm.apiType === 'mangomaker') {
      segments = (project._analysis?.scenes || []).map((asc, i) => {
        const sc = (project.scenes || [])[i] || {};
        return {
          index: i,
          image_url: (sc.bg?.type === 'image') ? sc.bg.value : '',
          video_url: (sc.bg?.type === 'video') ? sc.bg.value : '',
        };
      });
    } else {
      segments = project.segments || [];
    }

    const segMap = new Map();
    for (const seg of segments) segMap.set(seg.index, seg);

    // 썸네일 검증용 맵
    const thumbImages = project.thumbnail_images || {};

    const field = sm.mediaType === 'video' ? 'video_url' : 'image_url';
    let missingCount = 0;
    let reuploadedCount = 0;

    for (const result of sm.results) {
      if (!result.success || result.review) continue;
      const segIdx = result.segmentIndex;
      if (segIdx === undefined) continue;

      // 서버에 실제 존재하는지 확인
      let exists = false;
      if (result.isThumbnail) {
        exists = !!thumbImages[String(segIdx)];
      } else {
        const seg = segMap.get(segIdx);
        // 2026-12-07 서버가 영상 없는 AI 영상 컷에도 그래픽을 먼저 구워 video_url 이 찬다 — 원본 영상이 아직이면 video_wanted=true. 그걸 '영상 있음' 으로 치지 않는다.
        exists = !!(seg && seg[field]) && !(field === 'video_url' && seg.video_wanted === true);
      }

      if (exists) continue;

      // 누락 발견 → 재업로드 시도
      missingCount++;
      broadcastLog(`검증: segment ${segIdx} 서버에 누락 — 재업로드 시도`, 'warn');

      if (!_reuploadBlobCache.has(segIdx)) {
        broadcastLog(`검증: segment ${segIdx} blob 캐시 없음 — 재업로드 불가`, 'error');
        continue;
      }

      try {
        const blob = _reuploadBlobCache.get(segIdx);
        const fname = `verify_seg${String(segIdx).padStart(3, '0')}.${sm.mediaType === 'video' ? 'mp4' : 'png'}`;
        if (result.isThumbnail) {
          await MangoHubAPI.uploadThumbnailImage(sm.projectId, segIdx, blob, fname, sm.apiType);
        } else if (sm.mediaType === 'video') {
          await MangoHubAPI.uploadVideo(sm.projectId, segIdx, blob, fname, sm.apiType, uploadMetaFor(segIdx));
        } else {
          await MangoHubAPI.uploadImage(sm.projectId, segIdx, blob, fname, sm.apiType, uploadMetaFor(segIdx));
        }
        reuploadedCount++;
        broadcastLog(`검증 재업로드 성공: segment ${segIdx}`, 'success');
      } catch (err) {
        broadcastLog(`검증 재업로드 실패: segment ${segIdx} — ${err.message}`, 'error');
      }
    }

    if (missingCount === 0) {
      broadcastLog(`서버 검증 완료: 누락 없음`, 'success');
    } else {
      broadcastLog(`서버 검증 완료: ${missingCount}개 누락, ${reuploadedCount}개 재업로드`, missingCount > reuploadedCount ? 'warn' : 'success');
    }
  } catch (err) {
    broadcastLog(`서버 검증 실패: ${err.message}`, 'error');
  }
}

// 업로드 성공 시 카운터 증가 + 주기 도달 시 검증 실행
async function checkVerifyNeeded() {
  _uploadsSinceVerify++;
  if (_uploadsSinceVerify >= VERIFY_INTERVAL) {
    await verifyAndReuploadMissing();
  }
}

// ─── Re-upload a single item (upload failed or success but server didn't receive) ───
async function reuploadItem(segmentIndex) {
  // 실패 항목 우선, 없으면 성공 항목도 검색 (서버에 실제 안 올라갔을 수 있음)
  let result = sm.results.find(r => r.segmentIndex === segmentIndex && r.uploadFailed);
  if (!result) result = sm.results.find(r => r.segmentIndex === segmentIndex);
  if (!result) return { error: '재업로드 가능한 항목을 찾을 수 없습니다' };
  if (!sm.projectId) return { error: '프로젝트 ID가 없습니다' };

  broadcastLog(`재업로드 시도: segment ${segmentIndex}`, 'info');
  try {
    let blob;
    // 1순위: 메모리 blob 캐시 (URL 만료와 무관하게 항상 사용 가능)
    if (_reuploadBlobCache.has(segmentIndex)) {
      blob = _reuploadBlobCache.get(segmentIndex);
      broadcastLog(`재업로드: blob 캐시 사용 (${Math.round(blob.size/1024)}KB)`, 'info');
    } else if (result.mediaDataUrl) {
      // 2순위: dataUrl (base64)
      blob = await fetch(result.mediaDataUrl).then(r => r.blob());
      broadcastLog(`재업로드: dataUrl → blob 변환 (${Math.round(blob.size/1024)}KB)`, 'info');
    } else if (result.mediaUrl) {
      // 3순위: URL (만료됐을 수 있음)
      broadcastLog(`재업로드: URL fetch 시도 (만료됐을 수 있음)...`, 'warn');
      blob = await fetchMediaWithCookies(result.mediaUrl);
    } else {
      return { error: '미디어 데이터 없음 — blob 캐시도 만료됨 (확장 재시작?)' };
    }
    const filename = generateFilename(segmentIndex - 1, sm.platform, sm.mediaType);
    if (result.isThumbnail) {
      await MangoHubAPI.uploadThumbnailImage(sm.projectId, segmentIndex, blob, filename, sm.apiType);
    } else if (sm.mediaType === 'video') {
      await MangoHubAPI.uploadVideo(sm.projectId, segmentIndex, blob, filename, sm.apiType, uploadMetaFor(segmentIndex));
    } else {
      await MangoHubAPI.uploadImage(sm.projectId, segmentIndex, blob, filename, sm.apiType, uploadMetaFor(segmentIndex));
    }
    result.success = true;
    result.uploadFailed = false;
    delete result.error;
    broadcastState(getExtendedSnapshot());
    broadcastLog(`재업로드 완료: segment ${segmentIndex}`, 'success');
    return { success: true };
  } catch (err) {
    broadcastLog(`재업로드 실패: ${err.message}`, 'error');
    return { error: err.message };
  }
}

// ─── Retry failed items only ───
async function retryFailed() {
  // Collect failed items from results
  const failedResults = sm.results.filter(r => !r.success);
  if (failedResults.length === 0) return { count: 0 };

  // Map failed indices back to original queue items
  const failedItems = [];
  for (const fr of failedResults) {
    const originalItem = sm.queue[fr.index];
    if (originalItem) {
      // Preserve original index for consistent filename numbering
      // LLM 관련 상태 리셋: 재시도 시 LLM이 새로 시도할 수 있도록
      const retryItem = { ...originalItem, _originalIndex: fr.index };
      if (retryItem._llmRewriteCount) {
        retryItem._llmRewriteCount = 0;
        if (retryItem._originalPrompt) {
          retryItem.prompt = retryItem._originalPrompt;  // 원본 프롬프트 복원
          delete retryItem._originalPrompt;
        }
      }
      failedItems.push(retryItem);
    }
  }

  if (failedItems.length === 0) return { count: 0 };

  // Store previous config
  const prevConfig = sm._config;
  const prevCooldownMin = sm._cooldownMin;
  const prevCooldownMax = sm._cooldownMax;
  const prevPlatform = sm.platform;
  const prevMediaType = sm.mediaType;
  const prevMode = sm.mode;
  const prevProjectId = sm.projectId;
  const originalTotalCount = sm._originalTotalCount || sm.queue.length;

  // Remove failed results (keep successful ones)
  const successResults = sm.results.filter(r => r.success);

  // Re-init state machine with only failed items
  const avgCooldown = Math.round((prevCooldownMin + prevCooldownMax) / 2);
  sm.init({
    queue: failedItems,
    mode: prevMode,
    platform: prevPlatform,
    mediaType: prevMediaType,
    projectId: prevProjectId,
    cooldownMs: avgCooldown
  });

  // Restore config and previous successful results
  sm._config = prevConfig;
  sm._cooldownMin = prevCooldownMin;
  sm._cooldownMax = prevCooldownMax;
  sm.results = successResults;
  sm._originalTotalCount = originalTotalCount;

  // Override filename generation and result index to use original indices
  sm._useOriginalIndex = true;

  activeTasks.clear();
  pendingCompletions = 0;
  concurrentCount = automationSettings?.general?.concurrentCount || 1;
  promptDelay = (automationSettings?.general?.promptDelay || 40) * 1000;
  sm.maxRetries = automationSettings?.general?.maxRetries || 3;

  sm.start();

  await ensureTargetTabs(prevPlatform, concurrentCount);
  await MangoUtils.sleep(2000);

  broadcastLog(`실패 ${failedItems.length}개 항목 재시도 시작`, 'info');
  runLoop();

  return { ok: true, count: failedItems.length };
}

// ─── Retry selected items (user-picked indices) ───
async function retrySelected(indices) {
  if (!Array.isArray(indices) || indices.length === 0) return { error: '선택된 항목이 없습니다' };

  // Map indices back to original queue items
  const selectedItems = [];
  for (const idx of indices) {
    const originalItem = sm.queue[idx];
    if (originalItem) {
      // LLM 관련 상태 리셋: 재생성 시 LLM이 새로 시도할 수 있도록
      const retryItem = { ...originalItem, _originalIndex: idx };
      if (retryItem._llmRewriteCount) {
        retryItem._llmRewriteCount = 0;
        if (retryItem._originalPrompt) {
          retryItem.prompt = retryItem._originalPrompt;  // 원본 프롬프트 복원
          delete retryItem._originalPrompt;
        }
      }
      selectedItems.push(retryItem);
    }
  }

  if (selectedItems.length === 0) return { error: '유효한 항목이 없습니다' };

  // Store previous config
  const prevConfig = sm._config;
  const prevCooldownMin = sm._cooldownMin;
  const prevCooldownMax = sm._cooldownMax;
  const prevPlatform = sm.platform;
  const prevMediaType = sm.mediaType;
  const prevMode = sm.mode;
  const prevProjectId = sm.projectId;
  const originalTotalCount = sm._originalTotalCount || sm.queue.length;

  // Keep results for non-selected items, remove selected ones (they'll be regenerated)
  const selectedSet = new Set(indices);
  const keptResults = sm.results.filter(r => !selectedSet.has(r.index));

  // Re-init state machine with selected items
  const avgCooldown = Math.round((prevCooldownMin + prevCooldownMax) / 2);
  sm.init({
    queue: selectedItems,
    mode: prevMode,
    platform: prevPlatform,
    mediaType: prevMediaType,
    projectId: prevProjectId,
    cooldownMs: avgCooldown
  });

  // Restore config and kept results
  sm._config = prevConfig;
  sm._cooldownMin = prevCooldownMin;
  sm._cooldownMax = prevCooldownMax;
  sm.results = keptResults;
  sm._originalTotalCount = originalTotalCount;

  // Use original indices for filename generation and result tracking
  sm._useOriginalIndex = true;

  activeTasks.clear();
  pendingCompletions = 0;
  concurrentCount = automationSettings?.general?.concurrentCount || 1;
  promptDelay = (automationSettings?.general?.promptDelay || 40) * 1000;
  sm.maxRetries = automationSettings?.general?.maxRetries || 3;

  sm.start();

  await ensureTargetTabs(prevPlatform, concurrentCount);
  await MangoUtils.sleep(2000);

  broadcastLog(`선택 ${selectedItems.length}개 항목 재생성 시작`, 'info');
  runLoop();

  return { ok: true, count: selectedItems.length };
}

// ─── Download all results ───
async function downloadAllResults() {
  if (allResults.length === 0) return { error: 'No results to download' };

  const delayMs = (automationSettings?.download?.delay || 2) * 1000;

  for (let i = 0; i < allResults.length; i++) {
    const result = allResults[i];
    if (result.dataUrl) {
      try {
        const dlFilename = getDownloadPath(result.filename);
        await chrome.downloads.download({
          url: result.dataUrl,
          filename: dlFilename,
          saveAs: false
        });
        broadcastLog(`다운로드 ${i + 1}/${allResults.length}: ${result.filename}`, 'info');
      } catch (e) {
        MangoUtils.log('warn', 'Download failed:', result.filename, e.message);
      }
      // Wait between downloads to preserve ordering
      if (i < allResults.length - 1) {
        await MangoUtils.sleep(delayMs);
      }
    }
  }
  return { ok: true, count: allResults.length };
}

// ─── Tab close detection ───
chrome.tabs.onRemoved.addListener((tabId) => {
  const idx = activeTabIds.indexOf(tabId);
  if (idx !== -1) {
    activeTabIds.splice(idx, 1);
    activeTasks.delete(tabId);
    MangoUtils.log('warn', 'Active tab was closed');

    if (sm.state !== AutoState.IDLE && sm.state !== AutoState.COMPLETED) {
      if (activeTabIds.length === 0) {
        sm.pause();
        broadcastLog('모든 탭이 닫혔습니다. 재개하면 탭을 다시 엽니다.', 'error');
      } else {
        broadcastLog('탭 하나가 닫혔습니다.', 'error');
      }
    }
  }
});

// ─── File Injection: Grok (intercept file input click in MAIN world) ───
async function injectFileToGrok(msg, sender) {
  const tabId = sender?.tab?.id;
  if (!tabId) return { error: 'No tab ID' };

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: (imageDataUrl) => {
        // Convert dataURL to File
        const arr = imageDataUrl.split(',');
        const mime = arr[0].match(/:(.*?);/)[1];
        const bstr = atob(arr[1]);
        const u8arr = new Uint8Array(bstr.length);
        for (let i = 0; i < bstr.length; i++) u8arr[i] = bstr.charCodeAt(i);
        const file = new File([u8arr], `image-${Date.now()}.png`, { type: mime });

        // Intercept the next file input click to inject our file
        const origClick = HTMLInputElement.prototype.click;
        let intercepted = false;

        HTMLInputElement.prototype.click = function () {
          if (this.type === 'file' && !intercepted) {
            intercepted = true;
            const dt = new DataTransfer();
            dt.items.add(file);
            this.files = dt.files;
            this.dispatchEvent(new Event('change', { bubbles: true }));
            HTMLInputElement.prototype.click = origClick;
            return;
          }
          return origClick.call(this);
        };

        // Auto-cleanup after 10 seconds
        setTimeout(() => {
          if (!intercepted) HTMLInputElement.prototype.click = origClick;
        }, 10000);
      },
      args: [msg.imageDataUrl]
    });
    return { success: true };
  } catch (err) {
    MangoUtils.log('error', 'Grok file inject failed:', err.message);
    return { error: err.message };
  }
}

// ─── File Injection: Flow (frame upload file input interception) ───
async function injectFileToFlow(msg, sender) {
  const tabId = sender?.tab?.id;
  if (!tabId) return { error: 'No tab ID' };

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: (imageDataUrl) => {
        const arr = imageDataUrl.split(',');
        const mime = arr[0].match(/:(.*?);/)[1];
        const bstr = atob(arr[1]);
        const u8arr = new Uint8Array(bstr.length);
        for (let i = 0; i < bstr.length; i++) u8arr[i] = bstr.charCodeAt(i);
        const file = new File([u8arr], `frame-${Date.now()}.png`, { type: mime });

        const origClick = HTMLInputElement.prototype.click;
        let intercepted = false;

        HTMLInputElement.prototype.click = function () {
          if (this.type === 'file' && !intercepted) {
            intercepted = true;
            const dt = new DataTransfer();
            dt.items.add(file);
            this.files = dt.files;
            this.dispatchEvent(new Event('change', { bubbles: true }));
            HTMLInputElement.prototype.click = origClick;
            return;
          }
          return origClick.call(this);
        };

        setTimeout(() => {
          if (!intercepted) HTMLInputElement.prototype.click = origClick;
        }, 10000);
      },
      args: [msg.imageDataUrl]
    });
    return { success: true };
  } catch (err) {
    MangoUtils.log('error', 'Flow file inject failed:', err.message);
    return { error: err.message };
  }
}

// ─── Fetch media with cookies (for MangoHub upload) ───
async function fetchMediaWithCookies(url) {
  try {
    // 1차: 직접 fetch (host_permissions에 의해 접근 가능할 수 있음)
    const resp = await fetch(url);
    if (resp.ok) {
      broadcastLog('미디어 직접 fetch 성공', 'info');
      return await resp.blob();
    }
    broadcastLog(`직접 fetch 실패 (${resp.status}), 쿠키 포함 재시도...`, 'warn');
  } catch (e) {
    broadcastLog(`직접 fetch 에러: ${e.message}`, 'warn');
  }

  // 2차: 쿠키 포함 fetch
  try {
    const urlObj = new URL(url);
    const cookies = await chrome.cookies.getAll({ domain: urlObj.hostname });
    if (cookies.length === 0) {
      // .grok.com 도메인으로도 시도
      const domainParts = urlObj.hostname.split('.');
      if (domainParts.length >= 2) {
        const baseDomain = '.' + domainParts.slice(-2).join('.');
        const moreCookies = await chrome.cookies.getAll({ domain: baseDomain });
        cookies.push(...moreCookies);
      }
    }
    const cookieStr = cookies.map(c => `${c.name}=${c.value}`).join('; ');
    broadcastLog(`쿠키 ${cookies.length}개 포함 fetch 시도`, 'info');

    const resp = await fetch(url, {
      headers: cookieStr ? { 'Cookie': cookieStr } : {}
    });
    if (resp.ok) {
      broadcastLog('쿠키 포함 fetch 성공', 'info');
      return await resp.blob();
    }
    throw new Error(`HTTP ${resp.status}`);
  } catch (e) {
    broadcastLog(`쿠키 포함 fetch 실패: ${e.message}`, 'error');
  }

  // 3차: imagine-public fallback URL 시도
  if (url.includes('assets.grok.com') || url.includes('grok.com')) {
    // UUID 추출 시도
    const uuidMatch = url.match(/([a-f0-9-]{36})/);
    if (uuidMatch) {
      const fallbackUrl = `https://imagine-public.x.ai/imagine-public/share-videos/${uuidMatch[1]}.mp4`;
      broadcastLog(`Fallback URL 시도: ${fallbackUrl.substring(0, 60)}`, 'info');
      const resp = await fetch(fallbackUrl);
      if (resp.ok) {
        broadcastLog('Fallback URL fetch 성공', 'success');
        return await resp.blob();
      }
    }
  }

  throw new Error(`미디어 다운로드 실패: ${url.substring(0, 60)}`);
}

// ─── Find recent download URL from chrome.downloads (for ui-download fallback) ───
// pollTimeoutMs: 다운로드가 아직 시작되지 않았을 때 폴링 대기 (1080p 업스케일 등)
async function findRecentDownloadUrl(maxAgeMs = 120000, targetMediaType = 'video', pollTimeoutMs = 0, idOnly = false) {
  const searchStartTime = Date.now(); // 최초 호출 시점 기준
  const searchOnce = async () => {
    try {
      const results = await chrome.downloads.search({
        orderBy: ['-startTime'],
        limit: 10
      });
      const now = Date.now();
      // 폴링 중 경과 시간만큼 maxAgeMs 확장 (최초 호출 시점 기준 유지)
      const effectiveMaxAge = maxAgeMs + (now - searchStartTime);
      for (const dl of results) {
        // 최근 다운로드만 확인
        const startTime = new Date(dl.startTime).getTime();
        if (now - startTime > effectiveMaxAge) continue;
        const filename = (dl.filename || '').toLowerCase();
        const url = dl.finalUrl || dl.url || '';
        const mime = dl.mime || '';
        const shortName = filename.substring(filename.lastIndexOf('\\') + 1).substring(filename.lastIndexOf('/') + 1);
        // 디버그: 검토 중인 다운로드 표시
        if (pollTimeoutMs > 0) {
          broadcastLog(`  검토: ${shortName || '(no name)'} | state=${dl.state} | url=${url.substring(0, 50)} | mime=${mime}`, 'info');
        }
        // 미디어 타입에 따라 필터링
        if (targetMediaType === 'image') {
          const isImage = filename.endsWith('.png') || filename.endsWith('.jpg') || filename.endsWith('.jpeg') ||
                          filename.endsWith('.webp') || mime.includes('image') ||
                          url.includes('image') || url.includes('googleapis');
          if (!isImage) continue;
        } else {
          const isVideo = filename.endsWith('.mp4') || filename.endsWith('.webm') ||
                          url.includes('video') || mime.includes('video');
          if (!isVideo) continue;
        }
        // Google Labs / storage.googleapis.com에서 온 다운로드 우선
        const isGoogleDl = url.includes('google') || url.includes('googleapis');
        if (dl.state === 'complete') {
          broadcastLog(`최근 다운로드 발견 (완료): ${filename.substring(filename.length - 40)}`, 'info');
          return { url, filePath: dl.filename, state: 'complete', downloadId: dl.id };
        }
        if (dl.state === 'in_progress') {
          if (idOnly) {
            // cleanup 목적 → 완료 대기 없이 즉시 id 반환
            broadcastLog(`다운로드 진행 중 (id만 반환): ${dl.id}`, 'info');
            return { url, filePath: dl.filename, state: 'in_progress', downloadId: dl.id };
          }
          if (isGoogleDl) {
            // 진행 중이면 완료 대기 (비디오는 최대 5분, 이미지는 60초)
            const waitMs = targetMediaType === 'video' ? 300000 : 60000;
            broadcastLog(`다운로드 진행 중, 완료 대기 (최대 ${waitMs/1000}초): ${dl.id}`, 'info');
            const completedInfo = await waitForDownloadComplete(dl.id, waitMs);
            if (completedInfo) return completedInfo;
          }
        }
      }
      return null;
    } catch (e) {
      broadcastLog(`chrome.downloads.search 실패: ${e.message}`, 'warn');
      return null;
    }
  };

  // 즉시 검색
  const immediate = await searchOnce();
  if (immediate) return immediate;

  // 폴링 모드: 다운로드가 아직 시작 안 됐으면 주기적으로 재검색
  // (1080p 업스케일 등 서버 처리 후 다운로드 시작되는 경우)
  if (pollTimeoutMs > 0) {
    broadcastLog(`다운로드 대기 중 (업스케일 처리, 최대 ${Math.round(pollTimeoutMs/1000)}초)...`, 'info');
    const pollStart = Date.now();
    const pollInterval = 5000; // 5초마다 재검색
    while (Date.now() - pollStart < pollTimeoutMs) {
      await MangoUtils.sleep(pollInterval);
      // maxAgeMs를 경과 시간만큼 늘려서 원래 시점 기준 검색 유지
      const elapsed = Date.now() - pollStart;
      const result = await searchOnce();
      if (result) {
        broadcastLog(`업스케일 다운로드 감지 (${Math.round(elapsed/1000)}초 후)`, 'info');
        return result;
      }
    }
    broadcastLog(`업스케일 다운로드 타임아웃 (${Math.round(pollTimeoutMs/1000)}초)`, 'warn');
  }

  return null;
}

// ─── Wait for a specific download to complete ───
function waitForDownloadComplete(downloadId, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      chrome.downloads.onChanged.removeListener(listener);
      resolve(null);
    }, timeoutMs);
    function listener(delta) {
      if (delta.id !== downloadId) return;
      if (delta.state?.current === 'complete') {
        clearTimeout(timeout);
        chrome.downloads.onChanged.removeListener(listener);
        chrome.downloads.search({ id: downloadId }, (results) => {
          const dl = results?.[0];
          resolve(dl ? { url: dl.finalUrl || dl.url, filePath: dl.filename, state: 'complete', downloadId: dl.id } : null);
        });
      } else if (delta.state?.current === 'interrupted') {
        clearTimeout(timeout);
        chrome.downloads.onChanged.removeListener(listener);
        resolve(null);
      }
    }
    chrome.downloads.onChanged.addListener(listener);
  });
}

// ─── Apply video quality to Flow fifeUrl ───
function applyFlowVideoQuality(url, quality) {
  if (!url || !quality || quality === '720p') return url;

  // Flow/Google Labs fifeUrl만 대상 (storage.googleapis.com 또는 lh3.google)
  const isGoogleUrl = url.includes('storage.googleapis.com') ||
                      url.includes('lh3.google') ||
                      url.includes('labs.google') ||
                      url.includes('flow.google.com');
  if (!isGoogleUrl) return url;

  // 1080p: =w1920 파라미터 추가 (Google fife URL 스타일)
  if (quality === '1080p') {
    // 기존 =xxx 파라미터가 있으면 교체, 없으면 추가
    if (url.includes('=w')) {
      return url.replace(/=w\d+/, '=w1920');
    }
    return url + (url.includes('?') ? '&' : '=') + 'w1920';
  }

  return url;
}

// ─── Download media ───
async function downloadMedia(msg) {
  try {
    const downloadId = await chrome.downloads.download({
      url: msg.url,
      filename: msg.filename || undefined,
      conflictAction: 'uniquify'
    });
    return { success: true, downloadId };
  } catch (err) {
    return { error: err.message };
  }
}

// ─── API Key Export (cross-profile file sharing) ───
async function exportApiKey(apiKey) {
  try {
    const blob = new Blob([apiKey], { type: 'text/plain' });
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
    await chrome.downloads.download({
      url: dataUrl,
      filename: 'MangoAuto/kie_api.key',
      conflictAction: 'overwrite',
      saveAs: false
    });
    return { ok: true };
  } catch (err) {
    MangoUtils.log('error', 'API key export failed:', err.message);
    return { error: err.message };
  }
}

// ─── Inject fetch interceptor into Google Labs pages ───
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' &&
      (tab.url?.includes('labs.google/fx/') || tab.url?.includes('flow.google.com'))) {
    chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['content/inject.js']
    }).catch(() => {
      // May fail if page isn't ready or permission denied
    });
  }
});

// ─── Review Queue Management ───

async function getReviewQueue() {
  const data = await chrome.storage.local.get('mangoauto_review_queue');
  return data.mangoauto_review_queue || [];
}

async function addReviewItem(item) {
  const queue = await getReviewQueue();
  queue.push(item);
  await chrome.storage.local.set({ mangoauto_review_queue: queue });
  try {
    chrome.runtime.sendMessage({ type: 'REVIEW_ITEM_ADDED', item }).catch(() => {});
  } catch (e) { /* popup not open */ }
}

async function updateReviewItemStatus(id, status, error = null) {
  const queue = await getReviewQueue();
  const item = queue.find(i => i.id === id);
  if (!item) return { error: 'Item not found' };
  item.status = status;
  item.reviewedAt = Date.now();
  if (error) item.error = error;
  await chrome.storage.local.set({ mangoauto_review_queue: queue });
  try {
    chrome.runtime.sendMessage({ type: 'REVIEW_ITEM_UPDATED', id, status, error }).catch(() => {});
  } catch (e) {}
  return { ok: true };
}

async function bulkUpdateReviewStatus(fromStatus, toStatus) {
  const queue = await getReviewQueue();
  let count = 0;
  for (const item of queue) {
    if (item.status === fromStatus) {
      item.status = toStatus;
      item.reviewedAt = Date.now();
      count++;
    }
  }
  await chrome.storage.local.set({ mangoauto_review_queue: queue });
  return { ok: true, count };
}

async function uploadApprovedItems() {
  const queue = await getReviewQueue();
  const approved = queue.filter(i => i.status === 'approved');
  if (approved.length === 0) return { ok: true, count: 0 };

  let uploaded = 0;
  for (const item of approved) {
    item.status = 'uploading';
    await chrome.storage.local.set({ mangoauto_review_queue: queue });
    try {
      chrome.runtime.sendMessage({ type: 'REVIEW_ITEM_UPDATED', id: item.id, status: 'uploading' }).catch(() => {});
    } catch (e) {}

    try {
      let blob;
      if (item.mediaDataUrl) {
        blob = await fetch(item.mediaDataUrl).then(r => r.blob());
      } else if (item.mediaUrl) {
        blob = await fetchMediaWithCookies(item.mediaUrl);
      } else {
        throw new Error('미디어 데이터 없음');
      }

      const filename = `${String(item.segmentIndex + 1).padStart(3, '0')}_review_${Date.now()}.${item.mediaType === 'video' ? 'mp4' : 'png'}`;
      if (item._isThumbnail) {
        await MangoHubAPI.uploadThumbnailImage(item.projectId, item.segmentIndex, blob, filename, item.apiType || 'longform');
      } else if (item.mediaType === 'video') {
        await MangoHubAPI.uploadVideo(item.projectId, item.segmentIndex, blob, filename, item.apiType || 'longform');
      } else {
        await MangoHubAPI.uploadImage(item.projectId, item.segmentIndex, blob, filename, item.apiType || 'longform');
      }

      item.status = 'uploaded';
      item.uploadedAt = Date.now();
      uploaded++;
      broadcastLog(`검토 업로드 완료: ${item._isThumbnail ? '썸네일' : '세그먼트'} ${item.segmentIndex + 1}`, 'success');
    } catch (err) {
      if (err.message === 'AUTH_EXPIRED') {
        item.status = 'error';
        item.error = '세션 만료. 다시 로그인 후 재시도하세요.';
        await chrome.storage.local.set({ mangoauto_review_queue: queue });
        broadcastLog('MangoHub 세션 만료', 'error');
        break;
      }
      item.status = 'error';
      item.error = err.message;
      broadcastLog(`검토 업로드 실패 [${item.segmentIndex + 1}]: ${err.message}`, 'error');
    }

    await chrome.storage.local.set({ mangoauto_review_queue: queue });
    try {
      chrome.runtime.sendMessage({ type: 'REVIEW_ITEM_UPDATED', id: item.id, status: item.status, error: item.error }).catch(() => {});
    } catch (e) {}
  }

  return { ok: true, count: uploaded };
}

async function clearCompletedReviewItems() {
  const queue = await getReviewQueue();
  const remaining = queue.filter(i => !['uploaded', 'rejected'].includes(i.status));
  await chrome.storage.local.set({ mangoauto_review_queue: remaining });
  return { ok: true };
}

// ─── Service worker initialized ───
console.log('[MangoAuto] Background service worker started');
