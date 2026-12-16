/**
 * MangoAuto - Grok Imagine Automation
 * Content script for grok.com
 *
 * Workflow (video mode):
 *   1. Ensure main page
 *   2. Attach source image (if provided)
 *   3. Fill prompt in TipTap editor
 *   4. Submit
 *   5. Wait for result page (image generation)
 *   6. Check moderation
 *   7. Apply video settings (duration, resolution, aspect ratio)
 *   8. Enter video prompt in result textarea
 *   9. Click "동영상 만들기"
 *   10. Wait for video, extract URL
 *   11. Go back for next item
 */

(() => {
  // 🔒 인스턴스 토큰 시스템 — 항상 "최신 로드된 인스턴스만 활성".
  // 이전 시스템 (__MANGOAUTO_GROK_LOADED__ 가드) 의 한계:
  //   - 익스텐션 reload 시 isolated world 가 일시 초기화되거나
  //   - executeScript 가 다른 컨텍스트로 주입될 때 가드가 무력화
  //   → 결과: 여러 인스턴스가 동시 활성 → EXECUTE_PROMPT 를 모두 받아
  //     attach/submit 중복 실행 → 영상 2~3개 생성, 생성중 재전송 시도.
  // 새 시스템:
  //   - 인스턴스마다 고유 토큰 생성, window 에 항상 덮어쓰기 (newest wins)
  //   - 모든 message/timer/handler 가 isActive() 체크 — 본인 아니면 즉시 return
  //   - 이전 인스턴스는 자연스럽게 silent 화됨 (변수/closure 살아있어도 작업 X)
  const INSTANCE_KEY = '__MANGOAUTO_GROK_ACTIVE_INSTANCE_ID__';
  const INSTANCE_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  window[INSTANCE_KEY] = INSTANCE_ID;  // 항상 덮어쓰기 — 가장 최근이 활성
  function isActiveInstance() { return window[INSTANCE_KEY] === INSTANCE_ID; }

  console.log('[MangoAuto:Grok] 인스턴스 토큰:', INSTANCE_ID, '(active=', isActiveInstance(), ')');

  const LOG_PREFIX = '[MangoAuto:Grok]';
  let isProcessing = false;
  let shouldStop = false;
  let videoSettingsApplied = false; // 비디오 설정 메인 페이지 적용 여부

  // ─── Navigation Debug: 근본 원인 추적 ───
  // URL 변경 감지 (500ms 폴링) — 비활성 인스턴스는 polling skip
  let _lastUrl = window.location.href;
  setInterval(() => {
    if (!isActiveInstance()) return;  // 새 인스턴스에 자리 넘김 — silent
    const now = window.location.href;
    if (now !== _lastUrl) {
      console.error(LOG_PREFIX, `🚨 URL CHANGED: ${_lastUrl} → ${now}`);
      console.error(LOG_PREFIX, `🚨 URL변경 스택:`, new Error().stack);
      showToast(`🚨 URL변경: ${now.substring(0, 50)}`, 'error');
      _lastUrl = now;
    }
  }, 500);

  // 모든 클릭 이벤트 캡처 (작업 중) — 비활성 인스턴스는 logging skip
  document.addEventListener('click', (e) => {
    if (!isActiveInstance()) return;
    if (!isProcessing) return;
    const el = e.target;
    const tag = el.tagName;
    const text = (el.textContent || '').trim().substring(0, 40);
    const href = el.href || el.closest('a')?.href || '';
    const ariaLabel = el.getAttribute?.('aria-label') || '';
    const isTrusted = e.isTrusted; // true=사용자 클릭, false=코드 클릭

    console.warn(LOG_PREFIX, `🖱️ CLICK [${isTrusted ? 'USER' : 'CODE'}]:`, {
      tag, text, href, ariaLabel,
      isLink: !!el.closest('a'),
      path: e.composedPath().slice(0, 4).map(n =>
        `${n.tagName || 'text'}.${(n.className || '').substring?.(0, 20) || ''}`
      ).join(' > ')
    });

    // 스택 트레이스 (코드 클릭이면 어디서 호출했는지 추적)
    if (!isTrusted) {
      console.warn(LOG_PREFIX, `🖱️ CODE CLICK 스택:`, new Error().stack);
    }

    if (href && grokPathKind(href) === 'other') {
      console.error(LOG_PREFIX, `🚨🚨🚨 외부 네비게이션 클릭! href=${href}`);
      showToast(`🚨 외부 클릭: ${text.substring(0, 20)}`, 'error');
    }
  }, true);

  // history.pushState / replaceState 감시 (차단 아닌 로그만)
  const _origPushState = history.pushState;
  const _origReplaceState = history.replaceState;
  history.pushState = function(...args) {
    console.warn(LOG_PREFIX, `🚨 pushState:`, args[2]);
    console.warn(LOG_PREFIX, `🚨 pushState 스택:`, new Error().stack);
    if (isProcessing) showToast(`🚨 pushState: ${args[2]}`, 'error');
    return _origPushState.apply(this, args);
  };
  history.replaceState = function(...args) {
    console.warn(LOG_PREFIX, `🚨 replaceState:`, args[2]);
    if (isProcessing) {
      console.warn(LOG_PREFIX, `🚨 replaceState 스택:`, new Error().stack);
      showToast(`🚨 replaceState: ${String(args[2]).substring(0, 40)}`, 'error');
    }
    return _origReplaceState.apply(this, args);
  };
  window.addEventListener('popstate', () => {
    console.warn(LOG_PREFIX, `🚨 popstate → ${window.location.href}`);
    if (isProcessing) showToast(`🚨 popstate: ${window.location.href.substring(0, 50)}`, 'error');
  });

  // ─── Visual Debug Toast (화면에 직접 보이는 디버그) ───
  function showToast(message, type = 'info') {
    console.log(LOG_PREFIX, `[${type}]`, message);
    try {
      let container = document.getElementById('mangoauto-debug');
      if (!container) {
        container = document.createElement('div');
        container.id = 'mangoauto-debug';
        container.style.cssText = 'position:fixed;top:10px;right:10px;z-index:999999;max-width:400px;font-family:monospace;font-size:12px;pointer-events:none;';
        document.body.appendChild(container);
      }
      const toast = document.createElement('div');
      const colors = { info: '#2196F3', success: '#4CAF50', error: '#f44336', warn: '#FF9800' };
      toast.style.cssText = `background:${colors[type] || colors.info};color:white;padding:8px 12px;margin-bottom:4px;border-radius:6px;opacity:0.95;word-break:break-all;box-shadow:0 2px 8px rgba(0,0,0,0.3);`;
      toast.textContent = `[MangoAuto] ${message}`;
      container.appendChild(toast);
      // 10초 후 사라짐
      setTimeout(() => { toast.remove(); }, 10000);
      // 최대 8개
      while (container.children.length > 8) container.removeChild(container.firstChild);
    } catch (e) { /* DOM not ready */ }
  }

  // ─── Message Handler ───
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // 🔒 비활성 인스턴스는 어떤 메시지도 처리하지 않음. 새 인스턴스가 모두 받음.
    //    (Chrome 은 모든 등록된 listener 에게 메시지를 broadcast — 따라서 우리가
    //     listener 단위로 활성 체크 안 하면 여러 인스턴스가 동시 실행됨.)
    if (!isActiveInstance()) {
      console.log(LOG_PREFIX, `[inactive ${INSTANCE_ID.slice(-6)}] 메시지 무시: ${msg.type}`);
      return false;
    }
    if (msg.type === 'EXECUTE_PROMPT') {
      showToast(`EXECUTE_PROMPT 수신! mode=${msg.settings?._mode}, hasImage=${!!msg.sourceImageDataUrl}`, 'info');

      // 올바른 페이지인지 먼저 확인 (project 등 엉뚱한 페이지면 즉시 에러 반환)
      //   홈(/imagine 또는 grok.com/ 새 채팅)·결과(/imagine/post, /c/) 는 정상이다.
      //   그 밖(/project 등)일 때만 기억해 둔 홈으로 보낸다. (홈 2곳 — 2026-12-07)
      const url = window.location.href;
      rememberGrokHome();
      if (grokPathKind(url) === 'other') {
        const home = getGrokHomeUrl();
        console.log(LOG_PREFIX, `Wrong page detected: ${url}, navigating to ${home}`);
        showToast(`잘못된 페이지: ${url.substring(0, 40)}... → ${home} 이동`, 'warn');
        sendResponse({ ok: false, error: `WRONG_PAGE: 그록 생성 페이지가 아닙니다 (${home} 로 이동). 재시도 필요.` });
        window.location.href = home;
        return false;
      }

      // Send immediate acknowledgment to prevent channel closure
      sendResponse({ ok: true, started: true });

      // Then process async (results sent via chrome.runtime.sendMessage)
      handleExecutePrompt(msg).catch(err => {
        showToast(`실행 에러: ${err.message}`, 'error');
        console.error(LOG_PREFIX, 'Execution error:', err);
        chrome.runtime.sendMessage({
          type: 'GENERATION_ERROR',
          error: err.message
        });
      });

      return false; // Already sent response synchronously
    }
    if (msg.type === 'STOP_GENERATION') {
      shouldStop = true;
      isProcessing = false;
      videoSettingsApplied = false;
      showToast('중지 명령 수신', 'warn');
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'RESET_SETTINGS') {
      videoSettingsApplied = false;
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'PING') {
      // 🔑 background/background.js 의 EXPECTED_VERSION 과 일치해야 함
      // 일치하지 않으면 background 가 content_script 를 강제 재주입하여
      // 같은 탭에 두 인스턴스가 동시에 EXECUTE_PROMPT 를 처리해서
      // "409 Conflict" + "전송 실패" 연쇄 버그가 재발함.
      sendResponse({ ok: true, site: 'grok', version: 'dbg-2026-05-28c' });
      return false;
    }
  });

  // 🪤 2026-12-16 — 새 채팅 홈(grok.com/)에서 영상이 ★두 개씩★ 만들어지고 크레딧이 두 배로 나갔다.
  //   전송은 이미 됐는데 그 뒤 단계(결과 대기·URL 추출 등)에서 오류가 나면, 백그라운드가
  //   같은 항목을 처음부터 다시 보낸다(기본 재시도 2회 = 정확히 2개). 새 채팅은 결과 화면이
  //   /imagine 과 달라 전송 뒤 단계가 실패하기 쉽고, 전송 뒤 페이지가 다시 로드되면 응답 자체가
  //   끊겨(sendToTab 실패) 역시 재시도로 간다.
  //   → 전송이 확인된 순간 백그라운드에 알린다(GROK_SUBMITTED). 메시지로 먼저 보내 두므로
  //     그 뒤 페이지가 다시 로드돼도 기록은 남는다. 백그라운드는 그 항목을 재생성하지 않는다.
  let _taskSubmitted = false;
  function markGrokSubmitted(how) {
    _taskSubmitted = true;
    try { chrome.runtime.sendMessage({ type: 'GROK_SUBMITTED', how }); } catch (_) {}
  }

  // 검열은 기존 정책(LLM 수정 후 재시도)을 그대로 따른다. 그 외 전송 뒤 실패는 재생성 금지 표시.
  function _grokErrCode(err) {
    if (err instanceof ModerationError) return 'MODERATED';
    return _taskSubmitted ? 'SUBMITTED_NO_RESULT' : '';
  }

  async function handleExecutePrompt(msg) {
    if (isProcessing) {
      // 🔑 새 작업이 오면 이전 작업(zombie)을 먼저 **중단 신호** 로 끊는다.
      //    예전엔 isProcessing 만 강제 리셋해서 이전 run 의 대기 루프가 계속 돌며
      //    같은 페이지에서 재전송/충돌을 일으켰음 (2번째 항목부터 영상 여러개 생성 버그).
      showToast('이전 작업 중단 신호 → 정리 대기...', 'warn');
      shouldStop = true;  // 이전 run 의 waitForVideoReady/대기 루프가 이걸 보고 빠져나감
      // 이전 작업이 실제로 끝나기를 최대 10초 대기
      for (let i = 0; i < 20; i++) {
        await delay(500);
        if (!isProcessing) break;
      }
      if (isProcessing) {
        // 그래도 안 끝나면 강제 리셋 (stuck)
        showToast('이전 작업 강제 리셋', 'warn');
        isProcessing = false;
      }
      await delay(300);
    }
    isProcessing = true;
    shouldStop = false; // 새 작업 시작 시 중지 플래그 리셋 (위 중단 신호 해제)
    _taskSubmitted = false;  // 이번 작업에서 그록에 영상 요청을 보냈는가 (재생성 차단 근거)
    // 🚨 작업 중에는 공용 다이얼로그 자동닫기를 끈다.
    //    shared-dom 의 MangoDialogDismisser 는 4초마다 [role="dialog"]/[class*="modal"] 안의
    //    '확인/계속/닫기/OK/Yes' 포함 버튼을 무조건 클릭한다. 리뉴얼된 그록 UI 에선
    //    생성 중 모달·설정 팝업을 건드려 엉뚱한 동작(페이지 이동/중복 전송)을 일으킬 수 있다.
    //    (flow.js 는 이미 같은 방식으로 꺼둔다.)
    try { window.MangoDialogDismisser?.stop(); } catch (_) {}
    showToast('handleExecutePrompt 시작', 'info');
    // 프로필마다 확장이 별개라 버전 확인에 계속 헛돌았다 → 매 실행 첫 줄에 박는다
    try { grokPopupLog(`content script v${chrome.runtime.getManifest().version}`, 'info'); } catch (_) {}

    try {
      const { prompt, mediaType, sourceImageDataUrl, settings } = msg;
      const mode = settings?._mode || 'text-image';
      const timeoutMs = (settings?.grok?.timeout || 5) * 60000;
      window.__mangoauto_currentSettings = settings;  // 다른 함수에서 해상도 등 참조용

      showToast(`Mode: ${mode} | HasImage: ${!!sourceImageDataUrl} | Prompt: ${(prompt || '').substring(0, 30)}`, 'info');

      // ══════════════════════════════════════════════════
      // 프레임→영상 (image-to-video) 워크플로우 (새 UI)
      // 1. 메인 페이지에서 이미지 첨부 → 결과 페이지 자동 이동
      // 2. 결과 페이지 설정 패널에서 "동영상 만들기" 모드 전환
      // 3. 프롬프트 입력 + 전송 → 영상 생성
      // ══════════════════════════════════════════════════
      if (mode === 'image-video' && sourceImageDataUrl) {
        showToast('=== 프레임→영상 모드 시작 ===', 'info');

        // Step 1: 메인 페이지 확인 + 도달 검증 (결과 페이지 잔여 상태로 새 영상 2개 생성 방지)
        showToast('Step 1: 메인 페이지 확인...', 'info');
        await ensureMainPage();
        // 메인 페이지 도달 확실히 검증 — 안 됐으면 1회 더 시도
        if (!isOnMainPage()) {
          console.warn(LOG_PREFIX, 'Step 1 후에도 메인 페이지 아님 — 1회 재시도');
          await delay(1500);
          await ensureMainPage();
          if (!isOnMainPage()) {
            throw new Error('메인 페이지 이동 실패 — 다음 큐 진행');
          }
        }
        // 메인 페이지 UI 안정화 대기 (editor + file input 로드 시간)
        await delay(1200);
        checkStopped();

        // Step 2: 비디오 모드 전환 + 설정 (새 UI: 하단 바에서 직접, 구 UI: 패널)
        // 새 UI에서는 비디오 모드를 먼저 선택해야 이미지가 프레임으로 처리됨
        //
        // 🔒 skipVideoSettings (기본 ON, 2026-08-09):
        //    리뉴얼된 그록 UI 에서 설정 패널 자동 조작이 엉뚱한 버튼을 눌러 페이지가
        //    이동하는 사고가 반복돼, 사용자가 직접 설정해둔 값을 건드리지 않는 것을 기본으로 한다.
        //    확장은 이미지 첨부 → 프롬프트 → 전송 → 다운로드/업스케일만 담당.
        if (settings?.grok?.skipVideoSettings === false) {
          showToast('Step 2: 비디오 모드 전환 + 설정...', 'info');
          const switched = await switchToVideoMode(settings);
          if (!switched) throw new Error('비디오 모드 전환 실패');
        } else {
          showToast('Step 2: 비디오 설정 자동화 OFF — 현재 설정 그대로 사용', 'info');
          grokPopupLog('Step 2: 설정 자동화 OFF (길이·해상도·비율은 안 건드림)', 'info');
          reportComposerMode();
        }

        // Step 2.5 — 🔑 2026-09-19 그록 업데이트 대응.
        //   이제 ★메인 페이지에서 먼저★ 비디오 모드를 켜야 첨부 이미지가 프레임으로 처리된다.
        //   (첨부 → /imagine/post/{id} 로 이동한 뒤 Step 4.9 에서 ★한 번 더★ 켠다. 총 2회)
        //   길이·해상도·비율은 여전히 안 건드린다 — 모드 하나만이다.
        //   못 찾으면 헤매지 말고 로그만 남기고 진행한다(4.9 가 최종 게이트).
        {
          const modeNow = getComposerMode();
          grokPopupLog(`Step 2.5: 메인 컴포저 모드 = ${modeNow || '판독불가'}`, modeNow === 'video' ? 'info' : 'warn');
          if (modeNow !== 'video') {
            const vb = _findModeIconButton('video');
            if (vb) {
              MangoDom.simulateClick(vb);
              await delay(700);
              const after = getComposerMode();
              grokPopupLog(`Step 2.5: 비디오 아이콘 클릭 → 모드 = ${after || '판독불가'}`,
                           after === 'video' ? 'info' : 'warn');
            } else {
              grokPopupLog('Step 2.5: ⚠️ 메인 페이지에서 비디오 모드 버튼을 못 찾음 — 아래 덤프 참조', 'warn');
              try { dumpComposerButtons(); } catch (_) {}
            }
          }
        }
        checkStopped();

        // Step 3: 이미지 먼저 첨부 (프롬프트보다 먼저 — 단일 업로드 + 업로드 완료 보장)
        // ⚠️ 핵심: 이미지가 1장만 올라가면 @참조 없이 자동으로 시작 프레임 처리됨.
        //    여러 장이면 @ 로 선택해야 전송 활성화 → 그래서 단일 업로드가 관건.
        showToast('Step 3: 이미지 첨부 중...', 'info');
        grokPopupLog('Step 3: 이미지 첨부 시작', 'info');
        const attached = await attachImage(sourceImageDataUrl);
        if (!attached) throw new Error('이미지 첨부 실패');
        // 업로드 완료 대기 (로딩 스피너 사라질 때까지) — 미완료 시 전송 비활성
        await waitForImageUploadComplete(20000);
        // 중복 정리 — 2장 이상이면 1장만 남김 (dedupe 는 attachImage 내부에서도 1회 실행됨)
        let imgCount = countAttachedImages();
        // 🪤 2026-12-09 업로드가 끝난 뒤 두 번째 칩이 늦게 뜨기도 한다 — 전송 전에 다시 세서 정리
        if (imgCount >= 2) imgCount = await dedupeAttachments();
        if (imgCount === 0) throw new Error('이미지 첨부 0장 — 프롬프트만 전송되는 것을 막음');
        showToast(`이미지 첨부 완료! (${imgCount}장)`, 'success');
        grokPopupLog(`Step 3: 첨부 완료 ${imgCount}장 · url=${location.pathname}`, 'info');
        // 🔑 이 시점의 URL 이 '작업 페이지' 다. 드롭이면 /imagine 그대로, file input 이면
        //    /imagine/post/{id}. 둘 다 정상이므로 경로 모양이 아니라 ★변했는지★ 로 판단한다.
        const _workUrl = location.href;
        checkStopped();

        // Step 3.5 — post 페이지 컴포저 활성화 (안내 문구가 떠 있으면 눌러서 필드를 띄운다)
        await activateComposerIfNeeded();
        checkStopped();

        // Step 4: 프롬프트 입력 — 이미지가 여러 장이면 먼저 @참조 로 1장 선택
        if (imgCount > 1) {
          showToast('Step 4: 이미지 여러 장 — @참조로 선택...', 'info');
          await insertImageReference();
          await delay(400);
        }
        if (prompt?.trim()) {
          showToast('Step 4: 비디오 프롬프트 입력...', 'info');
          grokPopupLog('Step 4: 프롬프트 입력', 'info');
          // @참조 칩이 이미 있으면 그 뒤에 프롬프트 append (전체 selectAll+delete 하면 칩도 지워짐)
          await typePromptAppend(withVideoPrefix(prompt, true), imgCount > 1);
          await delay(500);
        }
        checkStopped();

        // Step 4.9: 모드 확인 — 주간 한도 팝업이 뜨면 그록이 비디오 → 이미지로 되돌린다.
        //   그대로 보내면 영상 대신 이미지가 나온다(운영자 보고 2026-08-30).
        grokPopupLog(`Step 4.9: 전송 전 모드 확인 (현재=${getComposerMode() || '판독불가'})`, 'info');
        if (!(await ensureVideoMode())) {
          const notice = detectLimitNotice();
          throw new Error(
            '컴포저가 이미지 모드입니다 — 비디오로 되돌리지 못해 전송을 중단했습니다' +
            (notice ? ` (그록 안내: ${notice})` : ' (주간 한도 팝업 때문일 수 있습니다)')
          );
        }
        checkStopped();

        // Step 5: 전송
        //
        // ⚠️ 2026-08-30 그록 리뉴얼로 바뀐 부분 — 여기가 '전송 버튼을 못 누른다' 의 원인이었다.
        //    예전 UI: 이미지를 첨부하면 그대로 생성이 시작됐다 → '메인 페이지를 벗어남 = 자동 전송됨'.
        //    지금 UI: 이미지를 첨부하면 /imagine/post/{id} 로 ★이동만★ 하고 생성은 시작되지 않는다.
        //            그 페이지에서 프롬프트를 넣고 파란 화살표를 눌러야 한다.
        //    → URL 로 판단하면 전송을 통째로 건너뛰고 영영 안 누른다. 실제로 그랬다.
        //    → URL 이 아니라 ★실제로 생성이 돌고 있는가★ 로만 판단한다.
        //       (중복 전송 방지는 tryClickSubmit 안의 30초 lockout 이 이미 담당한다)
        grokPopupLog('Step 5: 전송 단계 진입', 'info');
        if (isAutoGenerating() || isVideoStillGenerating()) {
          console.warn(LOG_PREFIX, '이미 생성 진행 중 감지 — 전송 skip, 결과 대기로 진행');
          showToast('Step 5: 이미 생성 중 — 전송 skip', 'warn');
          grokPopupLog(`⚠️ Step 5: '이미 생성 중' 으로 판정해 전송을 건너뜀 (auto=${isAutoGenerating()}, video=${isVideoStillGenerating()}) — 오탐이면 여기가 원인`, 'warn');
          window.__mangoauto_lastGrokSubmitMs = Date.now();
          markGrokSubmitted('already-generating');
        } else {
          // 🔑 작업 페이지를 벗어났으면 전송하지 않는다.
          //   예전엔 '/imagine/post/ 가 아니면 중단' 이었는데, 드래그앤드롭 첨부가 도입되면서
          //   메인(/imagine)에 머무는 것이 ★정상 경로★ 가 됐다. 그래서 그 가드가 정상 흐름을
          //   막아버렸다(실측 2026-09-19). 경로 모양이 아니라 첨부 시점 대비 ★변경 여부★ 로 본다.
          if (_workUrl && location.href !== _workUrl) {
            grokPopupLog(`❌ Step 5: 작업 페이지를 벗어남 (${_workUrl} → ${location.pathname}) — 전송하지 않고 실패 처리`, 'error');
            throw new Error(`전송 중단 — 작업 페이지를 벗어났습니다 (${location.pathname})`);
          }
          showToast('Step 5: 전송...', 'info');
          const submitted = await tryClickSubmit();
          if (!submitted) throw new Error('전송 실패 — 파란 화살표(전송) 버튼을 찾지 못했습니다');
          markGrokSubmitted('i2v');
        }
        checkStopped();

        // Step 6: 결과 페이지 대기
        showToast('Step 6: 결과 페이지 대기...', 'info');
        grokPopupLog(`Step 6: 결과 대기 시작 · url=${location.pathname}`, 'info');
        await waitForResultPage(timeoutMs);
        await delay(2000);
        checkStopped();

        // Step 7: 검열 확인
        if (isModerated()) throw new ModerationError();

        // Step 8: 비디오 생성 대기
        const videoResult = await waitForVideoReady(timeoutMs);
        if (videoResult === 'moderated') throw new ModerationError();

        // Step 8.5: 2개 영상 생성 시 선택 처리
        await handleDualVideoSelection();

        // Step 9: 비디오 URL 추출
        showToast('Step 9: 비디오 URL 추출...', 'info');
        let videoUrl = await extractVideoUrl();
        if (!videoUrl) throw new Error('비디오 URL을 찾을 수 없습니다');

        // Step 10: 업스케일 시도 (timeout 60초 — 사용자 정책 2026-06-07)
        const postUrlBeforeUpscale = location.href;
        // 2026-09-19: 기본 미실행으로 바꿈(운영자 요청). 예전엔 `!== false` 라 설정이 없으면 돌았다.
        if (settings?.grok?.autoUpscale === true && videoUrl && !videoUrl.includes('_hd')) {
          showToast('Step 10: 업스케일 시도...', 'info');
          const upscaled = await tryUpscaleVideo(60000);
          if (upscaled === 'already-hd') {
            console.log(LOG_PREFIX, '이미 720p HD — 업스케일 스킵, 현재 URL 그대로 사용');
            // videoUrl 그대로 유지 — 추가 URL 추출 불필요
          } else if (upscaled) {
            const hdUrl = await extractVideoUrl();
            // 🔒 업스케일 결과 채택 조건 — 둘 중 하나라도 만족해야 한다.
            //    (a) 업스케일 전과 같은 post 페이지에 그대로 있다 (정상 경로)
            //    (b) asset 식별자가 업스케일 전과 동일 (같은 생성물의 _hd 버전)
            //    버튼 오클릭으로 다른 post 로 이동한 경우 hdUrl 은 '이전에 만들었던 영상' 이므로 폐기.
            const baseId = assetGenId(videoUrl);
            const samePage = location.href === postUrlBeforeUpscale;
            const sameGen = !!(hdUrl && baseId && assetGenId(hdUrl) === baseId);
            if (hdUrl && (samePage || sameGen)) {
              videoUrl = hdUrl;
            } else if (hdUrl) {
              console.error(LOG_PREFIX, `업스케일 URL 폐기 (다른 post 의 영상) — base=${baseId} got=${assetGenId(hdUrl)} url=${location.href}`);
              showToast('⚠️ 업스케일 중 페이지 이동 — 원본 영상 사용', 'warn');
            }
          }
        }
        checkStopped();

        showToast(`비디오 URL: ${videoUrl.substring(0, 60)}`, 'success');
        chrome.runtime.sendMessage({
          type: 'GENERATION_COMPLETE',
          mediaUrl: videoUrl,
          mediaType: 'video'
        });
        showToast('비디오 URL 전송 완료!', 'success');

      // ══════════════════════════════════════════════════
      // 텍스트→영상 (text-to-video) 워크플로우
      // 메인 페이지에서 비디오 모드+설정 적용 → 프롬프트 → 제출 → 바로 영상 생성
      // ══════════════════════════════════════════════════
      } else if (mediaType === 'video') {
        showToast('=== 텍스트→영상 모드 시작 ===', 'info');

        await ensureMainPage();
        checkStopped();

        // Step 1: 메인 페이지에서 비디오 모드 + 설정 적용
        if (settings?.grok?.skipVideoSettings === false) {
          showToast('Step 1: 비디오 설정 적용 (메인)...', 'info');
          await applySettingsOnMainPage(settings);
          await delay(500);
        } else {
          showToast('Step 1: 비디오 설정 자동화 OFF — 현재 설정 그대로 사용', 'info');
          reportComposerMode();
        }
        checkStopped();

        // Step 2: 프롬프트 입력 + 제출 → 바로 영상 생성
        showToast('Step 2: 프롬프트 입력...', 'info');
        await typePrompt(withVideoPrefix(prompt || '', false));
        await delay(800 + Math.random() * 500);

        const submitted = await tryClickSubmit();
        if (!submitted) throw new Error('제출 실패');
        markGrokSubmitted('t2v');

        await waitForResultPage(timeoutMs);
        await delay(3000);
        checkStopped();

        if (isModerated()) throw new ModerationError();

        // Step 3: 영상 생성 대기 (비디오 모드로 제출했으므로 바로 영상)
        const videoResult = await waitForVideoReady(timeoutMs);
        if (videoResult === 'moderated') throw new ModerationError();

        // 2개 영상 생성 시 선택 처리
        await handleDualVideoSelection();

        let videoUrl = await extractVideoUrl();
        if (!videoUrl) throw new Error('비디오 URL을 찾을 수 없습니다');

        // Step 4: 업스케일 (timeout 60초 — 사용자 정책 2026-06-07)
        const postUrlBeforeUpscale = location.href;
        // 2026-09-19: 기본 미실행으로 바꿈(운영자 요청). 예전엔 `!== false` 라 설정이 없으면 돌았다.
        if (settings?.grok?.autoUpscale === true && videoUrl && !videoUrl.includes('_hd')) {
          showToast('480p 감지 - 업스케일 시도...', 'info');
          const upscaled = await tryUpscaleVideo(60000);
          if (upscaled === 'already-hd') {
            console.log(LOG_PREFIX, '이미 720p HD — 업스케일 스킵');
          } else if (upscaled) {
            const hdUrl = await extractVideoUrl();
            // 🔒 업스케일 결과 채택 조건 — 둘 중 하나라도 만족해야 한다.
            //    (a) 업스케일 전과 같은 post 페이지에 그대로 있다 (정상 경로)
            //    (b) asset 식별자가 업스케일 전과 동일 (같은 생성물의 _hd 버전)
            //    버튼 오클릭으로 다른 post 로 이동한 경우 hdUrl 은 '이전에 만들었던 영상' 이므로 폐기.
            const baseId = assetGenId(videoUrl);
            const samePage = location.href === postUrlBeforeUpscale;
            const sameGen = !!(hdUrl && baseId && assetGenId(hdUrl) === baseId);
            if (hdUrl && (samePage || sameGen)) {
              videoUrl = hdUrl;
            } else if (hdUrl) {
              console.error(LOG_PREFIX, `업스케일 URL 폐기 (다른 post 의 영상) — base=${baseId} got=${assetGenId(hdUrl)} url=${location.href}`);
              showToast('⚠️ 업스케일 중 페이지 이동 — 원본 영상 사용', 'warn');
            }
          }
        }
        checkStopped();

        chrome.runtime.sendMessage({
          type: 'GENERATION_COMPLETE',
          mediaUrl: videoUrl,
          mediaType: 'video'
        });

      // ══════════════════════════════════════════════════
      // 텍스트→이미지 / 이미지→이미지 워크플로우
      // 1. 메인 페이지에서 (이미지 첨부 +) 프롬프트 입력 + 제출
      // 2. 결과 페이지에서 이미지 추출
      // ══════════════════════════════════════════════════
      } else {
        showToast(`=== ${mode} 모드 시작 ===`, 'info');

        await ensureMainPage();

        // 이미지→이미지: 이미지 첨부
        if (sourceImageDataUrl) {
          const attached = await attachImage(sourceImageDataUrl);
          if (!attached) throw new Error('이미지 첨부 실패');
          await delay(2000);
        }

        await typePrompt(prompt || '');
        await delay(800 + Math.random() * 500);

        const submitted = await tryClickSubmit();
        if (!submitted) throw new Error('제출 실패');

        await waitForResultPage(timeoutMs);
        await delay(3000);

        if (isModerated()) throw new ModerationError();

        const imageUrl = await getGeneratedImageUrl();
        if (!imageUrl) throw new Error('생성된 이미지를 찾을 수 없습니다');

        const mediaDataUrl = await MangoDom.fetchAsDataUrl(imageUrl);
        chrome.runtime.sendMessage({
          type: 'GENERATION_COMPLETE',
          mediaDataUrl,
          mediaType: 'image'
        });
      }

      // 다음 아이템을 위해 메인 페이지로 복귀
      // goBack()이 /imagine으로 직접 이동 → 페이지 리로드 → content script 재시작
      try {
        await delay(2000);
        if (!shouldStop) {
          await goBack();
          // goBack()이 location.href 변경하므로 여기까지 올 수도 있고 안 올 수도 있음
        }
      } catch (navErr) {
        console.warn(LOG_PREFIX, 'Post-complete navigation failed (ignored):', navErr.message);
      }

      return { ok: true };
    } catch (err) {
      console.error(LOG_PREFIX, 'Error:', err);
      // 사용자 중지 시에는 에러 메시지를 보내지 않음 (무한 루프 방지)
      if (shouldStop) {
        showToast('사용자 중지로 인해 작업 종료', 'warn');
      } else {
        chrome.runtime.sendMessage({
          type: 'GENERATION_ERROR',
          error: err.message,
          errorCode: _grokErrCode(err)
        });
      }

      // 메인 페이지로 복구 시도
      // goBack()은 browser history에 따라 프로젝트 페이지 등 엉뚱한 곳으로 갈 수 있음
      // /imagine으로 직접 이동
      try {
        if (!isOnMainPage()) {
          console.log(LOG_PREFIX, '메인 페이지로 직접 이동...');
          window.location.href = getGrokHomeUrl();
        }
      } catch (e) {
        console.warn(LOG_PREFIX, 'Recovery failed:', e.message);
      }

      return { error: err.message, errorCode: _grokErrCode(err) };
    } finally {
      isProcessing = false;
      try { window.MangoDialogDismisser?.resume(); } catch (_) {}
    }
  }

  // ─── Moderation Error ───
  class ModerationError extends Error {
    constructor() { super('Content moderated'); }
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function checkStopped() {
    if (shouldStop) throw new Error('사용자에 의해 중지됨');
  }

  // ─── DOM Selectors ───

  // Grok uses TipTap ProseMirror editor (try multiple selectors)
  // 🔑 /imagine 페이지가 리뉴얼되어 <textarea> 로 바뀐 UI 대응 — textarea 도 findEditor()에
  // 매칭되도록 placeholder/aria-label 휴리스틱을 후순위에 둠. TipTap 은 여전히 다른 페이지에서 사용.
  const EDITOR_SELECTORS = [
    '.tiptap.ProseMirror',
    '.ProseMirror',
    '[contenteditable="true"].tiptap',
    '[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]'
  ];

  function findEditor() {
    // 1. TipTap / ProseMirror / contenteditable 기반 (구 UI)
    for (const sel of EDITOR_SELECTORS) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    // 2. 리뉴얼된 /imagine 페이지 <textarea> 대응
    const textareas = Array.from(document.querySelectorAll('textarea'));
    // 2a. placeholder/aria-label 힌트 매칭
    const hints = ['상상', '텍스트를 입력', '프롬프트', 'imagine', 'prompt', 'describe', 'type'];
    for (const ta of textareas) {
      const ph = (ta.getAttribute('placeholder') || '').toLowerCase();
      const aria = (ta.getAttribute('aria-label') || '').toLowerCase();
      if (hints.some(h => ph.includes(h) || aria.includes(h))) {
        return ta;
      }
    }
    // 2b. 첫 번째 visible textarea
    for (const ta of textareas) {
      if (ta.offsetParent !== null && !ta.disabled && !ta.readOnly) return ta;
    }
    return null;
  }

  // Find the drop-zone container (form or wrapper div surrounding editor) for file drop.
  // 리뉴얼된 UI 의 드롭 존은 textarea 주변 wrapper에 있음 — 여러 조상을 후보로 반환.
  function findDropTargets() {
    const targets = new Set();
    const editor = findEditor();
    if (editor) {
      targets.add(editor);
      // 상위로 최대 8레벨까지 form / role="form" / data-slot 계열 wrapper 후보 포함
      let cur = editor.parentElement;
      for (let i = 0; i < 8 && cur; i++) {
        const tag = cur.tagName;
        if (tag === 'FORM' || cur.getAttribute('role') === 'form') {
          targets.add(cur);
          break;
        }
        // drop zone 힌트 (class 에 drop/upload/compose/form 포함)
        const cls = (cur.className || '').toString().toLowerCase();
        if (/\b(drop|upload|compose|form|input)\b/.test(cls)) {
          targets.add(cur);
        }
        cur = cur.parentElement;
      }
    }
    // 보편적 후보
    document.querySelectorAll('form').forEach(f => targets.add(f));
    ['.tiptap', '[contenteditable="true"]', 'main', 'body'].forEach(sel => {
      const el = document.querySelector(sel);
      if (el) targets.add(el);
    });
    return Array.from(targets);
  }

  // 전송 버튼 INCLUDE 키워드 — 이게 라벨에 있으면 EXCLUDE 무시 (오제외 방지).
  const _SUBMIT_INCLUDE_KEYWORDS = [
    // KO
    '제출','전송','보내기','동영상 만들기','동영상만들기','생성',
    // EN
    'submit','send','generate','create video','create',
    // TH
    'ส่ง','สร้าง','สร้างวิดีโอ',
    // VI
    'gửi','tạo','tạo video',
  ];

  // EXCLUDE — 비영어는 substring(글자 자체가 unique), 영어는 word boundary(playback/background 오매치 방지).
  const _SUBMIT_EXCLUDE_NON_EN = [
    // KO
    '저장','북마크','공유','모델','설정','복사','다운로드','좋아요','편집','삭제','닫기','취소',
    '메뉴','더보기','업스케일','프로필','계정','뒤로','재생','일시정지','음소거','볼륨','전체화면','해제',
    // TH
    'บันทึก','แชร์','ใช้ร่วมกัน','โมเดล','การตั้งค่า','คัดลอก','ดาวน์โหลด','ถูกใจ','แก้ไข','ลบ','ปิด',
    'ยกเลิก','เมนู','เพิ่มเติม','โปรไฟล์','บัญชี','ย้อนกลับ','กลับ','เล่น','หยุดชั่วคราว','ปิดเสียง','ระดับเสียง','เต็มจอ',
    // VI
    'lưu','đã lưu','chia sẻ','mô hình','cài đặt','sao chép','tải xuống','tải về','thích','chỉnh sửa','xoá','xóa','đóng',
    'hủy','huỷ','xem thêm','hồ sơ','tài khoản','quay lại','phát','tạm dừng','tắt tiếng','âm lượng','toàn màn hình',
  ];
  const _SUBMIT_EXCLUDE_EN_WORDS = [
    'saved','save','bookmark','share','shared','model','setting','settings','copy','download','like','liked',
    'edit','delete','close','cancel','menu','options','upscale','profile','account','back','play','pause',
    'mute','unmute','volume','sound','fullscreen','full screen',
  ];
  const _SUBMIT_EXCLUDE_NON_EN_RE = new RegExp(
    _SUBMIT_EXCLUDE_NON_EN.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
    'i'
  );
  const _SUBMIT_EXCLUDE_EN_RE = new RegExp(
    '\\b(' + _SUBMIT_EXCLUDE_EN_WORDS.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b',
    'i'
  );

  function _isExcludedSubmitBtn(btn) {
    const al = (btn.getAttribute('aria-label') || '').trim();
    const txt = (btn.textContent || '').trim();
    const alL = al.toLowerCase();
    const txtL = txt.toLowerCase();
    // 1) INCLUDE 우선 — 명확한 전송 라벨이면 절대 제외 안 함
    for (const k of _SUBMIT_INCLUDE_KEYWORDS) {
      const kl = k.toLowerCase();
      if (alL === kl || alL.startsWith(kl) || txtL === kl || txtL.startsWith(kl)) return false;
    }
    // 2) EXCLUDE — 비영어는 substring, 영어는 word boundary
    if (_SUBMIT_EXCLUDE_NON_EN_RE.test(al) || _SUBMIT_EXCLUDE_NON_EN_RE.test(txt)) return true;
    if (_SUBMIT_EXCLUDE_EN_RE.test(al) || _SUBMIT_EXCLUDE_EN_RE.test(txt)) return true;
    return false;
  }

  // 입력바 우측에 붙는 ★부속 버튼★ — 전송이 아니다.
  //
  // 실측 2026-08-30 (운영자 보고): 사용 한도를 78% 넘게 쓰면 전송 버튼 옆에
  // 자동차 계기판 같은 게이지 아이콘이 새로 생긴다. 그게 뜨기 시작하면
  // 확장이 전송 대신 그걸 눌러 팝업만 뜨고 전송은 안 됐다.
  // 게이지·마이크·오디오는 라벨이 확실치 않을 수 있으므로 라벨 필터는 '보조' 이고,
  // 진짜 방어는 아래 _scoreSubmitCandidate 의 구조 점수(채워진 배경 + 원형 + 최우측)다.
  const _COMPOSER_SIDE_RE = /사용량|한도|제한|속도|사용\s*현황|요금|남은|잔여|마이크|음성|받아쓰기|녹음|오디오|소리|음소거|usage|limit|quota|rate|credit|remaining|speed|mic|voice|dictate|speech|audio|sound|mute|volume/i;

  function _isComposerSideBtn(b) {
    const al = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '');
    return _COMPOSER_SIDE_RE.test(al);
  }

  // 전송 버튼다움 점수. 높을수록 전송일 가능성이 크다.
  // 그록의 전송은 ★배경이 채워진 원형(검정/파랑) 버튼★ 이고 입력바 맨 오른쪽에 있다.
  // 게이지·마이크는 배경 없는 고스트 버튼이다.
  function _scoreSubmitCandidate(b) {
    let score = 0;
    const cls = (b.className || '').toString();
    if (/rounded-full/.test(cls)) score += 2;
    try {
      const bg = getComputedStyle(b).backgroundColor || '';
      const m = bg.match(/rgba?\(([^)]+)\)/);
      if (m) {
        const p = m[1].split(',').map(x => parseFloat(x));
        const alpha = p.length > 3 ? p[3] : 1;
        if (alpha > 0.15) score += 3;          // 배경이 실제로 칠해져 있다
      }
    } catch (_) {}
    if (_isComposerSideBtn(b)) score -= 6;      // 게이지·마이크·오디오
    return score;
  }

  // ↑ 화살표(아이콘 전용) 전송 버튼 — 에디터와 같은 입력 바 안 + 위치 기반 선택.
  // "저장됨" 같은 엉뚱한 버튼 오클릭 방지: editor 와 같은 행(수평) + editor 오른쪽에 있는 것만.
  function _findArrowSubmitButton(excludeBtn) {
    const editor = findEditor();
    if (editor) {
      const edRect = editor.getBoundingClientRect();
      const scopes = [];
      const form = editor.closest && editor.closest('form');
      if (form) scopes.push(form);
      let container = editor;
      for (let i = 0; i < 6; i++) { container = container?.parentElement; if (container) scopes.push(container); }

      // 후보 수집 (제외 라벨 제거, 아이콘만 있는 버튼)
      const seen = new Set();
      const candidates = [];
      for (const scope of scopes) {
        for (const b of scope.querySelectorAll('button')) {
          if (b === excludeBtn) continue;
          // ⚠️ disabled 를 여기서 걸러내면 안 된다 (2026-08-30 실측).
          //    이미지 업로드 중에는 전송 버튼이 잠깐 disabled 인데, 그때 걸러 버리면
          //    옆에 있는 ★게이지 버튼★ 이 '가장 오른쪽 후보' 가 되어 그걸 눌렀다.
          //    → 후보로는 받아두고, 활성화될 때까지 기다리는 건 waitForSubmitEnabled 가 한다.
          if (seen.has(b) || _isExcludedSubmitBtn(b) || _isComposerSideBtn(b)) continue;
          seen.add(b);
          const noText = (b.textContent || '').trim().length === 0;
          if (!noText || !b.querySelector('svg')) continue;
          const r = b.getBoundingClientRect();
          if (r.width < 8 || r.width > 72) continue;
          const squareish = Math.abs(r.width - r.height) < 18;
          if (!squareish) continue;
          // editor 의 입력 바 영역 안 (수직으로 editor 와 겹치거나 바로 아래) + editor 오른쪽
          const sameRow = r.top < edRect.bottom + 80 && r.bottom > edRect.top - 20;
          const toRight = r.left >= edRect.left;  // editor 왼쪽 끝보다 오른쪽
          if (sameRow && toRight) {
            candidates.push({ b, r });
          }
        }
      }
      if (candidates.length) {
        // 전송 버튼다움 점수(채워진 배경 + 원형) → 같으면 가장 오른쪽.
        candidates.forEach(x => { x.score = _scoreSubmitCandidate(x.b); });
        candidates.sort((a, c) => (c.score - a.score) || (c.r.right - a.r.right));
        const best = candidates[0].b;
        console.log(LOG_PREFIX,
          `전송 버튼 (점수 ${candidates[0].score}, ${Math.round(candidates[0].r.width)}x${Math.round(candidates[0].r.height)}, ` +
          `disabled=${best.disabled}, aria="${best.getAttribute('aria-label') || ''}") ` +
          `후보 ${candidates.length}개: ` +
          candidates.slice(0, 5).map(x => `[${x.score}|${Math.round(x.r.right)}px|${x.b.getAttribute('aria-label') || '아이콘'}]`).join(' '));
        return best;
      }
    }

    return null;
  }

  // Submit button: 그록 리뉴얼 UI 의 ↑ 화살표 버튼 대응 (2026-05). 다국어(KO/EN/TH/VI) 지원.
  function findSubmitButton(excludeBtn) {
    // 0. ★아이콘 전용 ↑ 화살표 버튼 우선★ (리뉴얼 UI 의 실제 전송 버튼)
    //    왜 맨 앞인가 (2026-08-30 실측): 예전엔 aria-label 정확일치가 먼저였는데,
    //    그 목록에 '동영상 만들기' 가 있어서 컴포저의 ★영상 모드 버튼★ 을 눌러 버렸다.
    //    로그에는 Submit clicked 로 찍히는데 생성은 시작되지 않고 프롬프트만 남았다.
    //    전송 버튼은 글자 없이 아이콘만 있고 입력바 맨 오른쪽의 동그란 버튼이다.
    const _arrow = _findArrowSubmitButton(excludeBtn);
    if (_arrow && _arrow !== excludeBtn) return _arrow;

    // 1. aria-label 기반 (정확 일치). 제외 라벨은 스킵.
    const exactLabels = [
      // KO
      '제출', '전송', '동영상 만들기', '생성', '보내기',
      // EN
      'Submit', 'Send', 'Create video', 'Generate',
      // TH
      'ส่ง', 'สร้างวิดีโอ', 'สร้าง',
      // VI
      'Gửi', 'Tạo video', 'Tạo',
    ];
    for (const label of exactLabels) {
      const btn = document.querySelector(`button[aria-label="${label}"]`);
      if (btn && btn !== excludeBtn && !btn.disabled && !_isExcludedSubmitBtn(btn)) return btn;
    }
    // 부분일치 aria-label
    const allBtns0 = Array.from(document.querySelectorAll('button'));
    const partials = ['submit','send','generate','create video',
                      '보내','전송','제출','생성',
                      'ส่ง','สร้าง',
                      'gửi','tạo'];
    for (const b of allBtns0) {
      if (b === excludeBtn || b.disabled || _isExcludedSubmitBtn(b)) continue;
      const al = (b.getAttribute('aria-label') || '').toLowerCase();
      if (partials.some(k => al.includes(k))) return b;
    }

    // 2. type="submit"
    const typeSubmit = document.querySelector('button[type="submit"]:not([disabled])');
    if (typeSubmit && !_isExcludedSubmitBtn(typeSubmit)) return typeSubmit;

    // 3. 텍스트 기반
    const submitTexts = ['제출', 'Submit', '전송', 'Send'];
    for (const b of allBtns0) {
      if (b.disabled || _isExcludedSubmitBtn(b)) continue;
      const text = (b.textContent || '').trim();
      if (submitTexts.includes(text)) return b;
    }

    return null;
  }



  // ─── Enter 키 전송 fallback — 버튼 못 찾을 때 에디터에 Enter 발사 ───
  async function trySubmitByEnter() {
    const editor = findEditor();
    if (!editor) return false;
    editor.focus();
    await delay(150);
    const fire = (mod = {}) => {
      const opts = { bubbles: true, cancelable: true, composed: true,
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, ...mod };
      editor.dispatchEvent(new KeyboardEvent('keydown', opts));
      editor.dispatchEvent(new KeyboardEvent('keypress', opts));
      editor.dispatchEvent(new KeyboardEvent('keyup', opts));
    };
    fire();                       // plain Enter
    await delay(250);
    fire({ ctrlKey: true });      // Ctrl+Enter (일부 UI)
    await delay(150);
    fire({ metaKey: true });      // Cmd+Enter (mac UI)
    return true;
  }

  // File input for image attachment (may be hidden). 리뉴얼 UI 대응 — 이미지 accept 포함 우선.
  function findFileInput() {
    // 1. accept 에 image/ 포함된 input 우선
    const all = Array.from(document.querySelectorAll('input[type="file"]'));
    const imgInput = all.find(i => (i.accept || '').toLowerCase().includes('image'));
    if (imgInput) return imgInput;
    // 2. name/id 에 image/upload/photo 힌트
    const hinted = all.find(i => {
      const s = ((i.name || '') + ' ' + (i.id || '') + ' ' + (i.className || '')).toLowerCase();
      return /image|upload|photo|attach|file/.test(s);
    });
    if (hinted) return hinted;
    // 3. 최후의 보편 input (숨김 포함)
    return all[0] || null;
  }

  // Upload/attach button for images on the main page
  function findUploadButton() {
    // Strategy 1: aria-label based
    const ariaSelectors = [
      'button[aria-label*="이미지" i]',
      'button[aria-label*="첨부" i]',
      'button[aria-label*="업로드" i]',
      'button[aria-label*="Upload" i]',
      'button[aria-label*="Attach" i]',
      'button[aria-label*="Image" i]',
      'button[aria-label*="Photo" i]',
      'button[aria-label*="사진" i]',
      'button[aria-label*="파일" i]',
      'button[aria-label*="File" i]',
      'button[aria-label*="media" i]',
      'button[aria-label*="미디어" i]'
    ];
    for (const sel of ariaSelectors) {
      const btn = document.querySelector(sel);
      if (btn && !btn.disabled) {
        console.log(LOG_PREFIX, 'Found upload button via aria-label:', sel);
        return btn;
      }
    }

    // Strategy 2: Find buttons near the editor that are NOT submit
    const editor = findEditor();
    if (editor) {
      // Walk up to find the form/container
      let container = editor.parentElement;
      for (let i = 0; i < 5 && container; i++) {
        container = container.parentElement;
      }

      if (container) {
        const submitBtn = findSubmitButton();
        const buttons = container.querySelectorAll('button');
        for (const btn of buttons) {
          if (btn === submitBtn) continue;
          if (btn.disabled) continue;

          // Look for icon buttons (small buttons with SVG or icon)
          const hasSvg = btn.querySelector('svg');
          const hasIcon = btn.querySelector('i, [class*="icon"]');
          if (hasSvg || hasIcon) {
            const label = (btn.getAttribute('aria-label') || '').toLowerCase();
            const text = (btn.textContent || '').trim().toLowerCase();
            // Skip known non-upload buttons
            if (label.includes('제출') || label.includes('submit')) continue;
            if (label.includes('pfp') || label.includes('설정')) continue;
            if (text.includes('제출') || text.includes('submit')) continue;

            // If it has an SVG with a path that looks like a clip/image icon
            if (hasSvg) {
              console.log(LOG_PREFIX, 'Found potential upload button (SVG):', label || text || 'unnamed');
              return btn;
            }
          }
        }
      }
    }

    // Strategy 3: Look for specific icon text patterns
    const allButtons = document.querySelectorAll('button');
    for (const btn of allButtons) {
      const text = (btn.textContent || '').trim();
      // Material icon text patterns for upload/attach
      if (['attach_file', 'add_photo_alternate', 'image', 'photo_camera',
           'upload_file', 'add_a_photo', 'insert_photo'].includes(text)) {
        console.log(LOG_PREFIX, 'Found upload button via icon text:', text);
        return btn;
      }
    }

    return null;
  }

  // Result page textarea (for video prompt)
  function findResultPageTextarea() {
    return document.querySelector('textarea');
  }

  // ─── 결과 페이지: 비디오 모드 전환 + 설정 적용 (새 UI 워크플로우) ───
  // applySettingsOnMainPage()와 동일한 인프라 재사용:
  //   findButtonByTextInArea, findDropdownItem, findDropdownButtons,
  //   clickButtonInList, closeSettingsPanel
  // 워크플로우: 모달열기 → 동영상 만들기 선택 → 설정 적용 → 닫기
  /**
   * 현재 컴포저 설정을 **읽기만** 한다 (클릭 없음).
   * 비디오 설정 자동화를 껐을 때, 사용자가 맞춰둔 상태가 실제로 뭔지 로그로 확인용.
   */
  // ═══════════════════════════════════════════════════
  // ─── 컴포저 모드 가드 (2026-08-30) ───
  //
  // 운영자 보고: 주간 한도 팝업이 뜨면 그록이 컴포저 모드를 ★비디오 → 이미지★ 로
  // 되돌려 버린다. 그 상태로 전송하면 영상이 아니라 이미지가 만들어진다.
  // 큐가 통째로 이미지로 채워지는 사고라, 전송 직전에 모드를 확인한다.
  //
  // 🔒 설정 자동조작은 여전히 하지 않는다(skipVideoSettings 기본 ON).
  //    여기서 손대는 건 ★모드 하나★ 뿐이고, 그것도 '비디오로 되돌리는' 방향뿐이다.
  //    되돌리지 못하면 이미지로 만들지 말고 ★전송을 포기★ 한다.
  // ═══════════════════════════════════════════════════

  // 컴포저 근처에서 텍스트로 버튼 찾기.
  // ⚠️ findButtonByTextInArea() 를 쓰면 안 되는 자리다 — 그건 '화면 하단 200px' 을 가정하는데,
  //    /imagine 랜딩에서는 컴포저가 페이지 ★상단★ 에 있어서 아무것도 못 찾는다 (2026-08-30).
  function _findComposerButtonByText(text) {
    const editor = findEditor();
    const edRect = editor ? editor.getBoundingClientRect() : null;
    let best = null;
    for (const b of document.querySelectorAll('button')) {
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (b.closest('[data-variant="sidebar"], aside, nav, header')) continue;
      const t = (b.textContent || '').trim();
      if (!t || t.length > 12 || !t.includes(text)) continue;
      if (edRect && !(r.top > edRect.top - 60 && r.top < edRect.bottom + 160)) continue;
      if (!best || r.left < best.r.left) best = { b, r };
    }
    return best ? best.b : null;
  }

  // 컴포저의 현재 모드 — 'video' | 'image' | null(판독 실패)
  // 그록은 모드 버튼에 현재 모드 이름을 그대로 쓴다 (예: [🎬 비디오]).
  // popup 로그 패널 직결 — DevTools 없이 진단 (Flow 쪽과 동일 패턴)
  function grokPopupLog(text, level = 'info') {
    try { chrome.runtime.sendMessage({ type: 'CONTENT_LOG', text: `[Grok] ${text}`, level }); } catch (_) {}
  }

  // 컴포저 영역 판정 — 🔑 2026-09-19. 예전엔 findEditor() 기준 밴드만 봤는데,
  //   post 페이지에는 세그먼트 편집기 같은 다른 contenteditable 이 있어 findEditor 가
  //   그걸 잡는다. 그 결과 스캔 범위가 엉뚱해져 덤프에 버튼이 1개(aria-label="편집")만
  //   찍혔다. 컴포저는 항상 화면 ★하단★ 에 있으므로 뷰포트 기준을 함께 쓴다.
  function _inComposerArea(r) {
    const vh = window.innerHeight || 800;
    if (r.top > vh * 0.55) return true;           // 화면 하단 45%
    const editor = findEditor();
    if (editor) {
      const e = editor.getBoundingClientRect();
      if (r.top > e.top - 80 && r.top < e.bottom + 200) return true;
    }
    return false;
  }

  // 컴포저 하단바 버튼을 팝업 로그로 덤프 — 모드 판독 실패 시 원인 파악용
  function dumpComposerButtons() {
    const out = [];
    document.querySelectorAll('button, [role="button"]').forEach(b => {
      const r = b.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return;
      if (b.closest('[data-variant="sidebar"], aside, nav, header')) return;
      if (!_inComposerArea(r)) return;
      const at = [];
      for (const a of b.attributes) {
        if (/^(aria-|data-|title|type)/.test(a.name)) at.push(`${a.name}="${a.value.slice(0, 40)}"`);
      }
      out.push(`${Math.round(r.width)}x${Math.round(r.height)}@${Math.round(r.left)},${Math.round(r.top)} ` +
               `txt="${(b.textContent || '').trim().slice(0, 16)}" ${at.join(' ').slice(0, 160)}`);
    });
    grokPopupLog(`── 컴포저 버튼 ${out.length}개 ──`, 'warn');
    out.slice(0, 14).forEach((l, i) => grokPopupLog(`  C${i}: ${l}`, 'warn'));
    grokPopupLog('── 컴포저 덤프 끝 ──', 'warn');
  }

  // 하단 영역의 ★버튼이 아닌★ 요소까지 덤프 — 컴포저가 통째로 없을 때 무엇이 있는지 본다
  function dumpBottomArea() {
    const vh = window.innerHeight || 800;
    const rows = [];
    document.querySelectorAll('div, section, form, textarea, [contenteditable], [role]').forEach(el => {
      const r = el.getBoundingClientRect();
      if (r.width < 60 || r.height < 12) return;
      if (r.top < vh * 0.55) return;
      if (el.children.length > 6) return;                  // 큰 컨테이너 제외
      const t = (el.textContent || '').trim().slice(0, 28);
      const cls = (el.className || '').toString().slice(0, 40);
      rows.push(`${el.tagName} ${Math.round(r.width)}x${Math.round(r.height)}@${Math.round(r.left)},${Math.round(r.top)} ` +
                `role="${el.getAttribute('role') || ''}" ce="${el.getAttribute('contenteditable') || ''}" ` +
                `cls="${cls}" txt="${t}"`);
    });
    grokPopupLog(`── 하단영역 요소 ${rows.length}개 ──`, 'warn');
    rows.slice(0, 12).forEach((l, i) => grokPopupLog(`  D${i}: ${l}`, 'warn'));
    grokPopupLog('── 하단영역 덤프 끝 ──', 'warn');
  }

  // 아이콘 전용 모드 버튼 찾기 — 신 UI 는 텍스트가 없고 aria-label 만 있다.
  // (+ 옆에 이미지 아이콘, 그 옆에 비디오 아이콘, 오른쪽 끝에 파란 전송 화살표)
  function _findModeIconButton(kind) {
    const want = kind === 'video' ? /동영상|비디오|video/i : /이미지|image/i;
    let best = null;
    document.querySelectorAll('button, [role="button"]').forEach(b => {
      const r = b.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return;
      if (b.closest('[data-variant="sidebar"], aside, nav, header')) return;
      if (!_inComposerArea(r)) return;
      const label = (b.getAttribute('aria-label') || b.getAttribute('title') || '').trim();
      if (!label || !want.test(label)) return;
      // '만들기' 계열은 모드 버튼이다 (전송 버튼은 아이콘 화살표라 라벨이 다름).
      if (!best || r.left < best.r.left) best = { b, r, label };
    });
    return best ? best.b : null;
  }

  // 버튼이 '선택됨' 상태인지 — 속성 여러 개를 훑는다 (프레임워크마다 다름)
  function _isModeButtonActive(btn) {
    if (!btn) return false;
    const ap = btn.getAttribute('aria-pressed');
    if (ap === 'true') return true;
    if (ap === 'false') return false;
    const ac = btn.getAttribute('aria-checked');
    if (ac === 'true') return true;
    if (ac === 'false') return false;
    const ds = (btn.getAttribute('data-state') || btn.getAttribute('data-selected') || '').toLowerCase();
    if (ds === 'active' || ds === 'on' || ds === 'true' || ds === 'selected') return true;
    if (ds === 'inactive' || ds === 'off' || ds === 'false') return false;
    return null;  // 판독 불가
  }

  function getComposerMode() {
    const editor = findEditor();
    const edRect = editor ? editor.getBoundingClientRect() : null;
    let best = null;
    document.querySelectorAll('button').forEach(b => {
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      if (b.closest('[data-variant="sidebar"], aside, nav, header')) return;
      const t = (b.textContent || '').trim();
      if (!/^(비디오|동영상|이미지|video|image)$/i.test(t)) return;
      // 컴포저 근처만 — 에디터와 같은 줄이거나 바로 아래 입력바
      if (!_inComposerArea(r)) return;
      if (!best || r.left < best.r.left) best = { b, r, t };
    });
    if (best) return /이미지|image/i.test(best.t) ? 'image' : 'video';

    // 🔑 2026-09-19 — 신 UI 는 모드 버튼이 ★아이콘 전용★ 이라 textContent 가 비어 있다.
    //    위 텍스트 완전일치 스캔이 전부 탈락 → null 반환 → ensureVideoMode 가
    //    "판독 실패, 확인 없이 진행" 으로 빠져 ★이미지 모드 그대로 전송★ 되었다.
    //    프레임→영상에서 영상 대신 이미지가 나오던 원인.
    const vBtn = _findModeIconButton('video');
    const iBtn = _findModeIconButton('image');
    const vOn = _isModeButtonActive(vBtn);
    const iOn = _isModeButtonActive(iBtn);
    if (vOn === true) return 'video';
    if (iOn === true) return 'image';
    if (vOn === false && iOn === null && vBtn) return 'image';  // 비디오가 꺼져 있음
    return null;
  }

  // 열려 있는 팝업/다이얼로그 닫기 (한도 안내 등). 닫은 게 있으면 true.
  // 🔑 2026-09-19 — 여기가 "메인으로 튕긴다" 의 진범이었다.
  //   grok 의 /imagine/post/{id} 뷰 자체가 [role="dialog"] 로 렌더된다.
  //   그래서 이 함수가 ① 그 뷰의 닫기 버튼을 누르고 ② 다이얼로그가 있다는 이유로
  //   Escape 를 무조건 쏴서 ★작업 페이지를 닫아버렸다★.
  //   콘솔 순서로 확인: "이미지 모드다" → (이 함수) → popstate → /imagine → 그 다음에야 클릭.
  //   여태 클릭 탓으로 봤는데 클릭 전에 이미 튕겨 있었다.
  //
  //   → 본문(post 뷰)으로 보이는 다이얼로그는 건드리지 않는다. 판별 기준 2가지:
  //     · 안에 컴포저(에디터/textarea)가 들어 있다
  //     · 화면의 절반 이상을 차지한다 (안내 팝업은 작다)
  //   → post 페이지에서는 Escape 를 쏘지 않는다.
  function dismissBlockingDialog() {
    const urlBefore = location.href;
    const onPost = /\/imagine\/post\/|\/c\//.test(urlBefore);  // /c/ = 새 채팅 홈의 결과
    const vw = window.innerWidth || 1200, vh = window.innerHeight || 800;
    let closed = false;
    const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
    for (const d of dialogs) {
      const r = d.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;

      if (d.querySelector('[contenteditable="true"], textarea, .query-bar-editor')) {
        console.log(LOG_PREFIX, '다이얼로그 안에 컴포저가 있다 — 본문으로 보고 건드리지 않음');
        continue;
      }
      if (r.width * r.height > vw * vh * 0.5) {
        console.log(LOG_PREFIX, '다이얼로그가 화면 절반 이상 — 본문으로 보고 건드리지 않음');
        continue;
      }

      const txt = (d.textContent || '').replace(/\s+/g, ' ').trim().substring(0, 120);
      console.warn(LOG_PREFIX, `팝업 감지 → 닫는다: "${txt}"`);
      const closeBtn = d.querySelector('button[aria-label*="닫기"], button[aria-label*="Close" i], button[aria-label*="close" i]');
      if (closeBtn) {
        try { closeBtn.click(); closed = true; } catch (_) {}
        if (location.href !== urlBefore) {
          try { grokPopupLog(`❌ 팝업 닫기가 페이지를 이동시킴 (${location.pathname})`, 'error'); } catch (_) {}
          return closed;
        }
      }
    }

    // Escape 는 post 페이지에서 그 페이지를 닫는다 — 쏘지 않는다.
    if (!onPost && dialogs.length) {
      document.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
      closed = true;
    }
    return closed;
  }

  // 한도 안내가 화면에 떠 있나 — 실패 메시지를 정확히 쓰기 위해서만 본다.
  function detectLimitNotice() {
    const nodes = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
    for (const d of nodes) {
      const r = d.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const t = (d.textContent || '').replace(/\s+/g, ' ').trim();
      if (/한도|限度|limit|quota|usage|남은|잔여|초과|upgrade|업그레이드/i.test(t)) {
        return t.substring(0, 160);
      }
    }
    return null;
  }

  // 전송 직전 모드 보증. 비디오면 통과, 이미지면 한 번만 되돌린다. 실패하면 false.
  async function ensureVideoMode() {
    let mode = getComposerMode();
    if (mode === 'video') return true;
    if (mode === null) {
      // 판독 실패 — 아이콘 버튼으로 한 번 더 시도한다.
      // 그래도 못 읽으면 기존 방침대로 진행하되(오탐으로 큐를 세우지 않는다),
      // 원인을 알 수 있게 컴포저 버튼을 팝업 로그로 덤프한다.
      const vb = _findModeIconButton('video');
      if (vb && _isModeButtonActive(vb) !== true) {
        console.warn(LOG_PREFIX, '모드 판독 실패 — 비디오 아이콘 버튼을 눌러 본다');
        grokPopupLog('모드 판독 실패 → 비디오 아이콘 클릭 시도', 'warn');
        MangoDom.simulateClick(vb);
        await delay(700);
        if (getComposerMode() === 'video' || _isModeButtonActive(vb) === true) {
          grokPopupLog('✅ 비디오 모드로 전환됨 (아이콘)', 'info');
          return true;
        }
      }
      console.warn(LOG_PREFIX, '컴포저 모드를 읽지 못했다 — 확인 없이 진행');
      grokPopupLog('⚠️ 컴포저 모드 판독 실패 — 아래 버튼 목록을 개발자에게 전달', 'warn');
      try { dumpComposerButtons(); } catch (_) {}
      return true;
    }

    const notice = detectLimitNotice();
    console.warn(LOG_PREFIX, `⚠️ 컴포저가 ★이미지 모드★ 다 — 비디오로 되돌린다${notice ? ` (팝업: "${notice}")` : ''}`);
    showToast('이미지 모드로 바뀌어 있음 — 비디오로 되돌리는 중', 'warn');

    const _urlPre = location.href;
    dismissBlockingDialog();
    await delay(400);
    if (location.href !== _urlPre) {
      grokPopupLog(`❌ 4.9: 팝업 정리 중 페이지가 이동함 (${location.pathname}) — 전송 중단`, 'error');
      return false;
    }

    // 1) 입력바의 인라인 '비디오' 버튼
    // 🔑 순서 중요 — aria-label 기반 아이콘 탐색을 ★먼저★ 본다.
    //   텍스트 탐색(_findComposerButtonByText)이 하단 영역의 엉뚱한 링크/메뉴를 잡아
    //   클릭 시 메인 페이지로 튕기는 사고가 났다 (2026-09-19 콘솔 로그로 확인).
    let btn = _findModeIconButton('video') ||
              _findComposerButtonByText('비디오') || _findComposerButtonByText('동영상') ||
              _findComposerButtonByText('Video') ||
              findButtonByTextInArea('비디오') || findButtonByTextInArea('Video');
    if (btn) {
      grokPopupLog(`4.9: 비디오 버튼 클릭 → ${_btnDesc(btn)}`, 'info');
      const _urlB = location.href;
      MangoDom.simulateClick(btn);
      await delay(700);
      // 🔑 페이지가 이동했으면 그 클릭은 ★모드 버튼이 아니었다★.
      //   예전엔 이동 후 메인 컴포저가 비디오라는 이유로 "✅ 복구" 를 찍고 넘어갔다(거짓 성공).
      //   그 뒤 전송 단계는 프롬프트도 첨부도 없는 메인에서 엉뚱한 버튼을 눌렀다.
      if (location.href !== _urlB) {
        console.error(LOG_PREFIX, '❌ 모드 클릭이 페이지를 이동시켰다 — 오클릭');
        grokPopupLog(`❌ 4.9: 모드 클릭이 페이지를 이동시킴 (${_urlB} → ${location.pathname}) — 오클릭. 전송 중단`, 'error');
        try { dumpComposerButtons(); } catch (_) {}
        return false;
      }
      const m1 = getComposerMode();
      grokPopupLog(`4.9: 클릭 후 모드 = ${m1 || '판독불가'}`, m1 === 'video' ? 'info' : 'warn');
      if (m1 === 'video') {
        console.log(LOG_PREFIX, '✅ 비디오 모드 복구 (인라인 버튼)');
        showToast('비디오 모드로 되돌림', 'success');
        return true;
      }
    } else {
      grokPopupLog('4.9: ⚠️ 비디오 버튼을 못 찾음 (인라인·아이콘 모두)', 'warn');
    }

    // 2) 모드 드롭다운을 열고 '비디오' 선택
    const trigger = _findComposerButtonByText('이미지') || _findComposerButtonByText('Image') ||
                    findButtonByTextInArea('이미지') || findButtonByTextInArea('Image');
    if (trigger) {
      const _urlT = location.href;
      MangoDom.simulateClick(trigger);
      await delay(600);
      if (location.href !== _urlT) {
        grokPopupLog(`❌ 4.9: 드롭다운 트리거 클릭이 페이지를 이동시킴 — 오클릭. 전송 중단`, 'error');
        return false;
      }
      const item = findDropdownItem('비디오') || findDropdownItem('동영상') || findDropdownItem('Video');
      if (item) {
        MangoDom.simulateClick(item);
        await delay(700);
        if (getComposerMode() === 'video') {
          console.log(LOG_PREFIX, '✅ 비디오 모드 복구 (드롭다운)');
          showToast('비디오 모드로 되돌림', 'success');
          return true;
        }
      }
      document.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
      await delay(300);
    }

    console.error(LOG_PREFIX, '❌ 비디오 모드 복구 실패 — 이미지가 만들어지는 걸 막기 위해 전송하지 않는다');
    grokPopupLog('❌ 4.9: 비디오 모드 복구 실패 → 전송 중단. 아래 덤프 참조', 'error');
    try { dumpComposerButtons(); } catch (_) {}
    return false;
  }

  function reportComposerMode() {
    try {
      grokPopupLog(`컴포저 모드 판독: ${getComposerMode() || '판독불가'}`, 'info');
    } catch (_) {}
    try {
      const found = [];
      document.querySelectorAll('button, [role="tab"], [role="radio"]').forEach(b => {
        const r = b.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;
        if (b.closest('[data-variant="sidebar"], aside, nav, header')) return;
        const t = (b.textContent || '').trim();
        const a = (b.getAttribute('aria-label') || '').trim();
        // 길이(10s) / 해상도(720p) / 비율(16:9) / 모드(비디오·이미지) 로 보이는 것만
        if (/^\d{1,2}\s*(s|초)$/i.test(t) || /^\d{3,4}p$/i.test(t) || /^\d{1,2}\s*:\s*\d{1,2}$/.test(t) ||
            (t.length <= 8 && /^(비디오|동영상|이미지|video|image)$/i.test(t))) {
          const pressed = b.getAttribute('aria-pressed') || b.getAttribute('data-state') || '';
          found.push(`${t || a}${pressed ? `(${pressed})` : ''}`);
        }
      });
      console.log(LOG_PREFIX, `[읽기전용] 현재 컴포저 설정 후보: [${found.join(', ')}]`);
      if (found.length) showToast(`현재 설정: ${found.slice(0, 8).join(' ')}`, 'info');
    } catch (e) {
      console.warn(LOG_PREFIX, 'reportComposerMode 실패 (무시):', e.message);
    }
  }

  async function switchToVideoMode(settings) {
    const grok = settings?.grok || {};
    const { videoDuration, videoResolution, aspectRatio } = grok;

    showToast('비디오 모드 전환 시작...', 'info');
    console.log(LOG_PREFIX, 'switchToVideoMode settings:', {
      duration: videoDuration, resolution: videoResolution, aspectRatio
    });

    // ═══ 새 UI (2026.03~): 하단 바에 인라인 버튼 ═══
    // 하단 바에 "이미지" / "비디오" 탭 + 설정 버튼이 직접 표시
    const inlineVideoBtn = findButtonByTextInArea('비디오') || findButtonByTextInArea('Video');
    if (inlineVideoBtn) {
      console.log(LOG_PREFIX, '새 UI: 하단 바 인라인 버튼 사용');
      MangoDom.simulateClick(inlineVideoBtn);
      await delay(500);
      showToast('비디오 모드 선택 완료', 'info');

      // 하단 바의 모든 설정 버튼 수집
      const barBtns = [];
      document.querySelectorAll('button').forEach(b => {
        const rect = b.getBoundingClientRect();
        const text = (b.textContent || '').trim();
        if (rect.top > window.innerHeight - 150 && text.length > 0 && text.length <= 10) {
          barBtns.push(b);
        }
      });
      const btnTexts = barBtns.map(b => (b.textContent || '').trim());
      console.log(LOG_PREFIX, `하단 바 설정 버튼 ${barBtns.length}개: [${btnTexts.join(', ')}]`);

      if (videoDuration) {
        clickButtonInList(barBtns, [`${videoDuration}s`, `${videoDuration}초`, String(videoDuration)], 'duration');
        await delay(200);
      }
      if (videoResolution) {
        clickButtonInList(barBtns, [videoResolution, videoResolution.replace('p', '')], 'resolution');
        await delay(200);
      }
      if (aspectRatio) {
        clickButtonInList(barBtns, [aspectRatio], 'aspectRatio');
        await delay(300);
        // 비율 버튼은 드롭다운 팝오버를 열 수 있음 → Escape로 닫기
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        await delay(300);
      }

      showToast('비디오 모드 전환 + 설정 완료!', 'success');
      return true;
    }

    // ═══ 구 UI 폴백: 플로팅 패널 방식 ═══
    //
    // 🚨 2026-08-09 리뉴얼 사고 수정:
    //    예전 로직은 트리거 후보를 "하나" 골라 클릭하고, 열린 게 무엇이든 그대로 진행했다.
    //    리뉴얼 후 aria 키워드 매칭이 "Video Generation: Normal Mode" 버튼을 잡았는데
    //    이건 사용량 팝오버(버튼 1개: "사용량 보기")를 여는 버튼이라, 그 뒤로
    //    페이지 전체 버튼을 뒤지는 폴백이 사이드바까지 클릭해 엉뚱한 곳으로 이동했다.
    //
    //    → 후보를 여러 개 모아 하나씩 시도하고, "열린 패널이 진짜 설정 패널인지" 검증한다.
    //      아니면 ESC 로 닫고 다음 후보. 도중에 URL 이 바뀌면 즉시 중단.
    console.log(LOG_PREFIX, '구 UI 폴백: 플로팅 패널 방식 시도');

    const _urlBefore = location.href;
    const navAborted = () => {
      if (location.href === _urlBefore) return false;
      console.error(LOG_PREFIX, `설정 조작 중 페이지 이동 감지 → 중단: ${location.href}`);
      showToast('설정 중 페이지 이동 감지 — 중단', 'error');
      return true;
    };

    // 🚫 눌렀을 때 생성 설정과 무관한 것 (사용량/결제/네비게이션) — 트리거 후보에서 제외
    const TRIGGER_BLACKLIST = /사용량|usage|크레딧|credit|업그레이드|upgrade|구독|subscribe|요금|plan|결제|billing|프로필|profile|계정|account|히스토리|history|프로젝트|project|검색|search|채팅|chat|저장|saved|공유|share|로그인|logout|sign/i;

    function isSafeTrigger(btn) {
      if (!btn) return false;
      try {
        if (btn.closest('a[href]')) return false;                                  // 링크 = 페이지 이동
        if (btn.closest('[data-variant="sidebar"], aside, nav, header')) return false;
        const label = ((btn.getAttribute('aria-label') || '') + ' ' + (btn.textContent || '')).trim();
        if (TRIGGER_BLACKLIST.test(label)) return false;
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch (_) { return false; }
    }

    // 열린 팝오버가 "생성 설정 패널" 인지 검증 — 길이(10s)/해상도(720p)/비율(16:9)/비디오 토큰이 2개 이상.
    function isSettingsPanel(panel) {
      if (!panel) return false;
      const items = panel.querySelectorAll('button, [role="menuitem"], [role="option"]');
      let hits = 0;
      for (const it of items) {
        const t = (it.textContent || '').trim();
        const s = (t + ' ' + (it.getAttribute('aria-label') || '')).trim();
        if (/^\d{1,2}\s*(s|초)$/i.test(t)) hits++;
        else if (/^\d{3,4}p$/i.test(t)) hits++;
        else if (/^\d{1,2}\s*:\s*\d{1,2}$/.test(t)) hits++;
        else if (s.length <= 20 && /동영상|비디오|video/i.test(s)) hits++;
      }
      return hits >= 2;
    }

    // ── 트리거 후보 수집 (신뢰도 순) ──
    const triggerCandidates = [];
    const pushCand = (b, why) => {
      if (b && isSafeTrigger(b) && !triggerCandidates.some(c => c.btn === b)) {
        triggerCandidates.push({ btn: b, why });
      }
    };

    // 1) 컴포저(에디터) 안의 드롭다운 트리거 — 리뉴얼 전후 모두 가장 신뢰도 높음 (예: "16:9" 칩)
    {
      const editor = findEditor();
      if (editor) {
        let container = editor;
        for (let i = 0; i < 6 && container; i++) container = container.parentElement;
        if (container) {
          const submitBtn = findSubmitButton();
          const cands = Array.from(container.querySelectorAll('button'))
            .filter(b => b !== submitBtn && !b.disabled && (b.textContent || '').trim().length <= 10);
          cands.forEach(b => {
            if (b.getAttribute('aria-expanded') !== null || b.getAttribute('aria-haspopup')) {
              pushCand(b, '컴포저 aria-expanded');
            }
          });
          cands.forEach(b => { if (b.querySelector('svg')) pushCand(b, '컴포저 SVG'); });
        }
      }
    }
    // 2) 명시적 모델 선택 / 하단바 모드 버튼
    pushCand(document.querySelector('button[aria-label="모델 선택"]'), 'aria=모델 선택');
    pushCand(findButtonByTextInArea('이미지') || findButtonByTextInArea('Image'), '하단바 이미지');
    // 3) 하단 250px 이내 aria 키워드 버튼 (가장 낮은 신뢰도 — 마지막 후보)
    {
      const ariaKeywords = ['설정', 'setting', '모드', 'mode', '모델'];
      for (const btn of document.querySelectorAll('button[aria-label]')) {
        const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
        if (!ariaKeywords.some(kw => aria.includes(kw))) continue;
        if (btn.getBoundingClientRect().top <= window.innerHeight - 250) continue;
        pushCand(btn, `aria="${btn.getAttribute('aria-label')}"`);
      }
    }

    if (triggerCandidates.length === 0) {
      console.error(LOG_PREFIX, '설정 패널 트리거 버튼 못 찾음');
      showToast('설정 트리거 버튼 없음', 'error');
      console.log(LOG_PREFIX, '=== 하단바 버튼 디버그 ===');
      document.querySelectorAll('button').forEach((b, i) => {
        const rect = b.getBoundingClientRect();
        if (rect.top > window.innerHeight - 250) {
          console.log(LOG_PREFIX, `  btn[${i}]: "${(b.textContent || '').trim().substring(0, 30)}" aria="${b.getAttribute('aria-label') || ''}" top=${Math.round(rect.top)}`);
        }
      });
      return false;
    }
    console.log(LOG_PREFIX, `트리거 후보 ${triggerCandidates.length}개: [${triggerCandidates.map(c => c.why).join(' | ')}]`);

    // ── 후보를 하나씩 열어보고 진짜 설정 패널일 때만 진행 ──
    let panel = null;
    let modelBtn = null;
    for (const cand of triggerCandidates) {
      if (navAborted()) return false;
      showToast(`트리거 시도: ${cand.why}`, 'info');
      MangoDom.simulateClick(cand.btn);
      await delay(800);
      if (navAborted()) return false;

      const opened = findFloatingContainer();
      if (isSettingsPanel(opened)) {
        panel = opened;
        modelBtn = cand.btn;
        console.log(LOG_PREFIX, `✓ 설정 패널 확인 (트리거: ${cand.why})`);
        break;
      }

      if (opened) {
        const names = Array.from(opened.querySelectorAll('button, [role="menuitem"], [role="option"]'))
          .map(b => `"${(b.textContent || '').trim().substring(0, 20)}"`).join(', ');
        console.warn(LOG_PREFIX, `✗ 설정 패널 아님 (트리거: ${cand.why}) — 항목: [${names}] → 닫고 다음 후보`);
      } else {
        console.warn(LOG_PREFIX, `✗ 패널이 안 열림 (트리거: ${cand.why}) → 다음 후보`);
      }
      await closeStrayOverlay();
      await closeSettingsPanel(cand.btn);
      await delay(300);
    }

    if (!panel) {
      console.error(LOG_PREFIX, '설정 패널을 여는 트리거를 찾지 못함 (모든 후보 실패)');
      showToast('설정 패널 못 엶 — 작업 중단', 'error');
      await closeStrayOverlay();
      return false;
    }

    // ── 설정 적용: 반드시 검증된 패널 내부 항목만 사용 (페이지 전역 검색 금지) ──
    const panelItems = Array.from(panel.querySelectorAll('button, [role="menuitem"], [role="option"]'));
    const itemTexts = panelItems.map(b => (b.textContent || '').trim()).filter(t => t && t.length < 20);
    showToast(`패널 항목 ${panelItems.length}개: [${itemTexts.join(', ')}]`, 'info');

    if (videoDuration) {
      clickButtonInList(panelItems, [`${videoDuration}s`, `${videoDuration}초`, String(videoDuration)], 'duration');
      await delay(200);
    }
    if (videoResolution) {
      clickButtonInList(panelItems, [videoResolution, videoResolution.replace('p', '')], 'resolution');
      await delay(200);
    }
    if (aspectRatio) {
      clickButtonInList(panelItems, [aspectRatio], 'aspectRatio');
      await delay(200);
    }
    if (navAborted()) return false;

    // "동영상 만들기" 모드 선택 — 패널 내부에서만 찾는다
    const videoItem = panelItems.find(el => {
      const t = (el.textContent || '').trim();
      return t.length <= 20 && /동영상 만들기|동영상 생성|^동영상$|^비디오$|^video$/i.test(t);
    });
    if (!videoItem) {
      console.warn(LOG_PREFIX, `동영상 만들기 옵션 못 찾음 — 패널 항목: [${itemTexts.join(', ')}]`);
      showToast('동영상 모드 항목 없음 — 작업 중단', 'error');
      await closeSettingsPanel(modelBtn);
      await closeStrayOverlay();
      return false;
    }
    showToast(`"${(videoItem.textContent || '').trim().substring(0, 30)}" 클릭`, 'info');
    MangoDom.simulateClick(videoItem);
    await delay(1000);
    if (navAborted()) return false;

    const editor = findEditor();
    if (editor) {
      const placeholder = editor.getAttribute('data-placeholder') || editor.textContent || '';
      console.log(LOG_PREFIX, `모드 전환 후 placeholder: "${placeholder.substring(0, 40)}"`);
    }

    showToast('비디오 모드 전환 + 설정 완료!', 'success');
    return true;
  }

  // ─── Page Navigation ───

  // 🔑 2026-12-07 — 그록 '생성 홈' 이 두 곳이 됐다.
  //   ① grok.com/imagine          (예전 방식, 결과는 /imagine/post/{id})
  //   ② grok.com/  (일반 새 채팅)  컴포저에 'Video' 칩 → 이미지 첨부 + 프롬프트 → 생성.
  //      결과는 채팅 /c/{id} 로 간다.
  //   계정·시점에 따라 둘 중 한쪽에서만 만들어지는 경우가 있어서 ★한쪽으로 고정하면 안 된다★.
  //   예전엔 /imagine 이 아니면 전부 '잘못된 페이지' 로 보고 /imagine 으로 끌고 갔다 → 새 UI 에서 막힘.
  //   → 사용자가 작업을 시작한 페이지를 '홈' 으로 기억하고, 복귀도 그 홈으로 한다.
  //     (background 가 새 탭을 열 때도 같은 값을 쓰도록 chrome.storage 에도 적는다)
  const GROK_HOME_KEY = 'grokHomeUrl';
  const GROK_HOME_IMAGINE = 'https://grok.com/imagine';
  const GROK_HOME_ROOT = 'https://grok.com/';
  let _grokHomeUrl = null;
  try { _grokHomeUrl = localStorage.getItem('mangoauto_' + GROK_HOME_KEY); } catch (_) {}

  // 현재 경로 종류: imagine-home | root-home | imagine-post | chat | other
  function grokPathKind(href) {
    let u;
    try { u = new URL(href || window.location.href); } catch (_) { return 'other'; }
    if (!/(^|\.)grok\.com$/.test(u.hostname)) return 'other';
    const p = u.pathname.replace(/\/+$/, '') || '/';
    if (p === '/') return 'root-home';
    if (p === '/imagine') return 'imagine-home';
    if (p.startsWith('/imagine/')) return 'imagine-post';   // /imagine/post/{id}, /imagine/{id}
    if (p.startsWith('/c/')) return 'chat';                 // 새 채팅 홈에서 생성한 결과
    return 'other';                                         // /project, /files 등
  }

  function getGrokHomeUrl() {
    return _grokHomeUrl === GROK_HOME_ROOT ? GROK_HOME_ROOT : GROK_HOME_IMAGINE;
  }

  // 지금 홈 페이지에 있으면 그걸 홈으로 기억한다. 홈이 아니면 아무것도 안 바꾼다.
  function rememberGrokHome() {
    const kind = grokPathKind();
    const home = kind === 'root-home' ? GROK_HOME_ROOT : kind === 'imagine-home' ? GROK_HOME_IMAGINE : null;
    if (!home || home === _grokHomeUrl) return;
    _grokHomeUrl = home;
    try { localStorage.setItem('mangoauto_' + GROK_HOME_KEY, home); } catch (_) {}
    try { chrome.storage.local.set({ [GROK_HOME_KEY]: home }); } catch (_) {}
    console.log(LOG_PREFIX, `그록 홈 = ${home}`);
  }

  // 🔑 2026-12-07 — 새 채팅 홈(grok.com/)은 프롬프트만 넣으면 ★이미지★ 가 나온다(운영자 실측).
  //   Video 칩이 켜져 있어도 그렇다. 프롬프트 맨 앞에 영상 지시문을 적어야 영상이 된다.
  //   · 프레임→영상(이미지 첨부): 'create a video from image 720p 10s'  (운영자 지정, v2.11.2)
  //   · 텍스트→영상(첨부 없음)  : 'create a video 720p 10s'  — 첨부가 없는데 'from image' 는 맞지 않아서
  //   /imagine 홈은 모드 버튼으로 영상이 되므로 붙이지 않는다(기존 동작 유지).
  //   이미 'create (a) video' 로 시작하면 중복으로 붙이지 않는다.
  const GROK_CHAT_VIDEO_PREFIX_IMAGE = 'create a video from image 720p 10s';
  const GROK_CHAT_VIDEO_PREFIX_TEXT = 'create a video 720p 10s';
  function withVideoPrefix(prompt, fromImage) {
    const p = String(prompt || '').trim();
    if (getGrokHomeUrl() !== GROK_HOME_ROOT) return p;
    if (/^create\s+(a\s+)?video\b/i.test(p)) return p;
    const prefix = fromImage ? GROK_CHAT_VIDEO_PREFIX_IMAGE : GROK_CHAT_VIDEO_PREFIX_TEXT;
    const out = p ? `${prefix} ${p}` : prefix;
    try { grokPopupLog(`새 채팅 홈 → 프롬프트 앞에 '${prefix}' 붙임`, 'info'); } catch (_) {}
    return out;
  }

  function isOnMainPage() {
    // 홈 2곳 모두 '메인' 이다 (위 주석 참조)
    const k = grokPathKind();
    return k === 'imagine-home' || k === 'root-home';
  }

  function isOnResultPage() {
    const k = grokPathKind();
    return k === 'imagine-post' || k === 'chat';
  }

  async function ensureMainPage() {
    if (isOnMainPage()) {
      rememberGrokHome();
      console.log(LOG_PREFIX, `On home page (${location.pathname}) - ready`);
      await delay(500);
      return;
    }

    const homeUrl = getGrokHomeUrl();
    const homeIsRoot = homeUrl === GROK_HOME_ROOT;

    // 1) SPA 라우팅 우선 시도 — 사이드바 링크 클릭 (페이지 리로드 X, 빠름)
    //    /imagine 홈이면 'Imagine' 링크, 새 채팅 홈이면 '/' 링크(사이드바 '새 채팅')
    const sidebarLinks = homeIsRoot
      ? document.querySelectorAll('a[href="/"], a[href="https://grok.com/"], a[href="https://grok.com"]')
      : document.querySelectorAll('a[href="/imagine"], a[href="https://grok.com/imagine"]');
    for (const a of sidebarLinks) {
      const rect = a.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        console.log(LOG_PREFIX, `SPA 라우팅: 홈 링크 클릭 (${a.getAttribute('href')})`);
        a.click();
        // SPA 라우팅 후 URL 변경 대기 (최대 3초)
        for (let i = 0; i < 30; i++) {
          await delay(100);
          if (isOnMainPage()) {
            console.log(LOG_PREFIX, 'SPA 라우팅 성공 — 메인 페이지 도달');
            await delay(800);  // 메인 페이지 UI 안정화
            return;
          }
        }
        break;
      }
    }

    // 2) SPA 실패 → 헤더 ← 뒤로가기 버튼 시도 (/imagine/post 에만 있다)
    const backBtn = document.querySelector('button[aria-label*="back" i], button[aria-label*="뒤로" i]');
    if (backBtn && grokPathKind() === 'imagine-post') {
      console.log(LOG_PREFIX, '← 뒤로가기 버튼 클릭');
      backBtn.click();
      for (let i = 0; i < 20; i++) {
        await delay(150);
        if (isOnMainPage()) {
          console.log(LOG_PREFIX, '뒤로가기 성공');
          await delay(800);
          return;
        }
      }
    }

    // 3) 최후의 수단 — window.location.href (페이지 리로드, content script 중단됨)
    console.warn(LOG_PREFIX, `SPA / back 모두 실패 — ${homeUrl} 로 직접 이동 (스크립트 재로드 필요)`);
    window.location.href = homeUrl;
    await delay(10000);
    throw new Error(`${homeUrl} 로 이동 중...`);
  }

  // Wait for an element to appear
  async function waitForElement(selector, timeout = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const el = document.querySelector(selector);
      if (el) return el;
      await delay(300);
    }
    return null;
  }

  async function goBack() {
    // history.back()은 채팅(/c/...) 또는 프로젝트 페이지로 갈 수 있으므로 쓰지 않는다.
    //
    // 🔑 2026-08-09: 예전엔 무조건 location.href 하드 리로드였는데,
    //    비디오 설정 자동화를 끄고 사용자가 수동으로 맞춘 모드/해상도를 쓰는 운영에선
    //    하드 리로드가 컴포저 상태를 초기화해버릴 수 있다.
    //    → SPA 라우팅(사이드바 Imagine 링크) 우선, 실패 시에만 하드 이동.
    console.log(LOG_PREFIX, 'goBack: /imagine 으로 복귀 (SPA 우선)');
    try {
      await ensureMainPage();   // 내부에서 SPA → 뒤로가기 → location.href 순으로 시도
    } catch (e) {
      console.warn(LOG_PREFIX, 'goBack: SPA 복귀 실패 → 하드 이동됨:', e.message);
    }
    await delay(1000);
  }

  async function waitForMainPage(timeout = 15000) {
    console.log(LOG_PREFIX, 'Waiting for main page...');
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (isOnMainPage() && findEditor()) {
        console.log(LOG_PREFIX, 'Main page ready');
        await delay(500);
        return true;
      }
      await delay(500);
    }
    // Even if editor not found, if we're on main page, return true
    if (isOnMainPage()) {
      console.warn(LOG_PREFIX, 'Main page but editor not found yet, continuing anyway');
      return true;
    }
    console.warn(LOG_PREFIX, 'Main page wait timeout');
    return false;
  }

  async function waitForResultPage(timeout = 120000) {
    console.log(LOG_PREFIX, 'Waiting for result page...');
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (shouldStop) throw new Error('사용자에 의해 중지됨');  // 새 작업이 오면 즉시 빠져나감
      if (!isOnMainPage()) return true;
      // 새 채팅 홈(grok.com/)은 전송 후 /c/{id} 로 가는 게 보통이지만, 주소가 늦게 바뀌거나
      // 안 바뀔 수도 있다(확인 못 함). 진행률이 보이면 결과 대기로 넘어간다.
      // /imagine 홈에는 적용하지 않는다 — 기존 동작을 바꾸지 않기 위해.
      if (grokPathKind() === 'root-home' && isVideoStillGenerating()) return true;
      await delay(1000);
    }
    throw new Error('Result page navigation timeout');
  }

  // ─── Auto Video Generation Toggle ───
  async function setAutoVideoGeneration(enabled) {
    try {
      // Step 1: Click profile picture button
      const pfpBtn = document.querySelector('img[alt="pfp"]')?.closest('button') ||
                     document.querySelector('button[aria-label="pfp"]');
      if (!pfpBtn) {
        console.log(LOG_PREFIX, 'Profile button not found, skipping auto-video toggle');
        return;
      }

      MangoDom.simulateClick(pfpBtn);
      await delay(500);

      // Step 2: Find and click Settings menu item
      const settingsItem = findMenuItemByText('설정') || findMenuItemByText('Settings');
      if (!settingsItem) {
        // Close the menu
        document.body.click();
        console.log(LOG_PREFIX, 'Settings menu item not found');
        return;
      }
      MangoDom.simulateClick(settingsItem);
      await delay(500);

      // Step 3: Find dialog and Behavior tab
      const dialog = document.querySelector('dialog, [role="dialog"]');
      if (!dialog) {
        console.log(LOG_PREFIX, 'Settings dialog not found');
        return;
      }

      const behaviorTab = findButtonInContainer(dialog, '동작') ||
                          findButtonInContainer(dialog, 'Behavior');
      if (behaviorTab) {
        MangoDom.simulateClick(behaviorTab);
        await delay(300);
      }

      // Step 4: Find auto-video switch
      const switches = dialog.querySelectorAll('[role="switch"]');
      let autoVideoSwitch = null;
      for (const sw of switches) {
        const label = sw.getAttribute('aria-label') || '';
        if (label.includes('자동 비디오 생성') || label.includes('auto video')) {
          autoVideoSwitch = sw;
          break;
        }
      }

      if (!autoVideoSwitch) {
        // Try finding by nearby label text
        const labels = dialog.querySelectorAll('label, span, div');
        for (const lbl of labels) {
          const text = lbl.textContent.trim();
          if (text.includes('자동 비디오 생성') || text.includes('auto video generation')) {
            const sw = lbl.closest('[role="switch"]') ||
                       lbl.parentElement?.querySelector('[role="switch"]') ||
                       lbl.nextElementSibling?.querySelector('[role="switch"]');
            if (sw) { autoVideoSwitch = sw; break; }
          }
        }
      }

      if (autoVideoSwitch) {
        const isChecked = autoVideoSwitch.getAttribute('aria-checked') === 'true';
        if (isChecked !== enabled) {
          MangoDom.simulateClick(autoVideoSwitch);
          console.log(LOG_PREFIX, `Auto video generation: ${enabled ? 'ON' : 'OFF'}`);
          await delay(300);
        }
      }

      // Close dialog
      const closeBtn = dialog.querySelector('button[aria-label="Close"]') ||
                       dialog.querySelector('button[aria-label="닫기"]');
      if (closeBtn) closeBtn.click();
      else document.body.click();
      await delay(300);

    } catch (e) {
      console.warn(LOG_PREFIX, 'Auto video toggle failed:', e.message);
      document.body.click(); // close any open menus
    }
  }

  function findMenuItemByText(text) {
    const items = document.querySelectorAll('[role="menuitem"], [role="option"], li, a');
    for (const item of items) {
      if ((item.textContent || '').trim().includes(text)) return item;
    }
    return null;
  }

  function findButtonInContainer(container, text) {
    const buttons = container.querySelectorAll('button, [role="tab"]');
    for (const btn of buttons) {
      if ((btn.textContent || '').trim().includes(text)) return btn;
    }
    return null;
  }

  // 프롬프트 append — @참조 칩을 보존한 채 뒤에 텍스트 추가 (selectAll+delete 안 함).
  // keepExisting=true 면 커서를 끝으로 옮기고 insertText 만. false 면 일반 typePrompt 위임.
  async function typePromptAppend(text, keepExisting) {
    if (!keepExisting) return typePrompt(text);
    if (!text || !text.trim()) return;
    const editor = findEditor();
    if (!editor) return typePrompt(text);
    editor.focus();
    await delay(150);
    // 커서를 끝으로 이동
    try {
      const sel = window.getSelection();
      sel.removeAllRanges();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);  // 끝으로
      sel.addRange(range);
    } catch (_) {}
    // 칩 뒤에 공백 + 프롬프트
    document.execCommand('insertText', false, ' ' + text);
    editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await delay(200);
    console.log(LOG_PREFIX, '프롬프트 append (@ 칩 보존)');
  }

  // ─── Prompt Input ───
  async function typePrompt(text) {
    if (!text || !text.trim()) {
      console.log(LOG_PREFIX, 'Empty prompt, skipping typePrompt');
      return;
    }

    // Try 1: TipTap/ProseMirror editor (contenteditable)
    const editor = findEditor();
    if (editor) {
      console.log(LOG_PREFIX, 'Editor found:', editor.className);
      editor.focus();
      await delay(100);

      // ── 방법 1: execCommand insertText (TipTap 입력 파이프라인 경유) ──
      document.execCommand('selectAll', false);
      document.execCommand('delete', false);
      await delay(100);
      document.execCommand('insertText', false, text);
      await delay(200);
      if (editor.textContent?.includes(text.substring(0, 20))) {
        console.log(LOG_PREFIX, 'Prompt typed via execCommand insertText');
        return;
      }
      console.log(LOG_PREFIX, 'execCommand insertText 실패, 클립보드 방식 시도');

      // ── 방법 2: 클립보드 copy → paste (크롬 버전 호환성 높음) ──
      try {
        const tmp = document.createElement('textarea');
        tmp.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0';
        tmp.value = text;
        document.body.appendChild(tmp);
        tmp.focus();
        tmp.select();
        document.execCommand('copy');
        document.body.removeChild(tmp);

        editor.focus();
        await delay(100);
        document.execCommand('selectAll', false);
        await delay(50);
        const pasted = document.execCommand('paste');
        if (pasted && editor.textContent?.includes(text.substring(0, 20))) {
          console.log(LOG_PREFIX, 'Prompt typed via clipboard paste');
          return;
        }
        console.log(LOG_PREFIX, `clipboard paste=${pasted}, content="${(editor.textContent||'').substring(0,30)}"`);
      } catch (e) {
        console.log(LOG_PREFIX, 'clipboard paste 에러:', e.message);
      }

      // ── 방법 3: Selection API + insertText ──
      try {
        editor.focus();
        const sel = window.getSelection();
        if (sel) {
          sel.removeAllRanges();
          const range = document.createRange();
          range.selectNodeContents(editor);
          sel.addRange(range);
        }
        document.execCommand('insertText', false, text);
        await delay(200);
        if (editor.textContent?.includes(text.substring(0, 20))) {
          console.log(LOG_PREFIX, 'Prompt typed via Selection API + insertText');
          return;
        }
      } catch (e) {
        console.log(LOG_PREFIX, 'Selection API 에러:', e.message);
      }

      // ── 방법 4: DOM 직접 + InputEvent (최후 수단, TipTap 인식 불확실) ──
      const p = editor.querySelector('p');
      if (p) p.textContent = text;
      else editor.innerHTML = `<p>${text}</p>`;
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      console.log(LOG_PREFIX, 'Prompt typed via DOM fallback (TipTap 인식 불확실)');
      return;
    }

    // Try 2: textarea
    const textarea = document.querySelector('textarea');
    if (textarea) {
      console.log(LOG_PREFIX, 'Using textarea');
      MangoDom.setTextareaValue(textarea, text);
      console.log(LOG_PREFIX, 'Prompt typed via textarea');
      return;
    }

    // Try 3: Any contenteditable or input
    const contentEditable = document.querySelector('[contenteditable="true"]');
    if (contentEditable) {
      console.log(LOG_PREFIX, 'Using contenteditable');
      MangoDom.setContentEditable(contentEditable, text);
      console.log(LOG_PREFIX, 'Prompt typed via contenteditable');
      return;
    }

    console.warn(LOG_PREFIX, 'No input element found - prompt not typed');
  }

  // ─── Submit ───
  // 전송이 ★실제로★ 먹었는지 확인.
  //
  // 왜 필요한가 (2026-08-30 실측): 컴포저의 '동영상 만들기'(모드 버튼)를 눌렀는데
  // 로그에는 "Submit clicked" 로 찍히고 조용히 아무 일도 일어나지 않았다.
  // 버튼을 눌렀다는 사실만으로 성공이라 하면 이런 실패가 안 보인다.
  // 판정 근거 세 가지 — 하나라도 잡히면 전송된 것으로 본다:
  //   ① 생성 진행 표시(취소 버튼 등)  ② URL 이 바뀜  ③ 컴포저의 프롬프트가 비워짐
  //      (그록은 전송하면 입력창을 비운다 → 글이 그대로면 안 나간 것이다)
  // ─── post 페이지 컴포저 활성화 (2026-09-19 그록 업데이트) ───
  // 이미지 첨부 후 /imagine/post/{id} 로 이동하면, 화면에 "Click to select and edit
  // text segments!" 안내만 뜨고 입력·모드·전송 필드가 안 보이는 경우가 있다.
  // 그 안내를 한 번 눌러야 컴포저가 나타난다 (운영자 확인).
  //
  // ⚠️ 좁게 간다 — 문구가 실제로 있을 때만, 그 요소만 누른다. 누른 뒤 URL 이 바뀌면
  //    오클릭이므로 즉시 실패로 돌린다. (예전 사고: 넓은 폴백이 사이드바를 눌러 페이지 이동)
  const _ACTIVATE_HINT = /click to select and edit text segments|텍스트 세그먼트를? 선택/i;

  function _findActivateHint() {
    const els = document.querySelectorAll('div, span, p, button, [role="button"]');
    for (const el of els) {
      if (el.children.length > 2) continue;                 // 잎에 가까운 것만
      const t = (el.textContent || '').trim();
      if (!t || t.length > 80) continue;
      if (!_ACTIVATE_HINT.test(t)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 8) continue;
      return el;
    }
    return null;
  }

  function _composerVisible() {
    return !!(_findModeIconButton('video') || _findModeIconButton('image'));
  }

  async function activateComposerIfNeeded() {
    // ① 먼저 잠깐 기다린다 — 첨부 직후엔 컴포저가 늦게 붙는다.
    //    운영자 확인: 안내 문구가 떴다가 ★사라지는★ 경우가 있어 타이밍 싸움이다.
    for (let i = 0; i < 12; i++) {           // 최대 ~6초
      if (_composerVisible()) {
        grokPopupLog(`3.5: 컴포저 활성 확인 (${(i * 0.5).toFixed(1)}초 대기) — 클릭 불필요`, 'info');
        return true;
      }
      // 기다리는 동안 안내 문구가 보이면 즉시 그걸 누른다
      if (_findActivateHint()) break;
      await delay(500);
    }
    if (_composerVisible()) {
      grokPopupLog('3.5: 컴포저 활성 — 클릭 불필요', 'info');
      return true;
    }

    let target = _findActivateHint();
    if (!target) {
      // 🔑 운영자 확인 (2026-09-19): 안내 문구가 없거나 이미 사라졌어도
      //   ★입력 필드를 한 번 누르면★ 컴포저가 활성화된다.
      //   실측상 컴포저 버튼이 하나도 없는 상태에서도 tiptap 에디터는 DOM 에 있다
      //   (콘솔: "Editor found: tiptap ProseMirror ... query-bar-editor").
      //   그래서 에디터 자체를 클릭 대상으로 쓴다 — 넓은 폴백이 아니라 한 요소만.
      const ed = findEditor();
      if (ed) {
        grokPopupLog(`3.5: 안내 문구 없음 → 입력 필드 클릭 시도 ${_btnDesc(ed)}`, 'info');
        target = ed;
      } else {
        grokPopupLog('3.5: 안내 문구도 입력 필드도 없음. 아래 덤프 참조', 'warn');
        try { dumpComposerButtons(); dumpBottomArea(); } catch (_) {}
        return false;
      }
    }

    const urlB = location.href;
    grokPopupLog(`3.5: 활성화 안내 클릭 → ${_btnDesc(target)}`, 'info');
    MangoDom.simulateClick(target);
    await delay(800);

    if (location.href !== urlB) {
      grokPopupLog(`❌ 3.5: 활성화 클릭이 페이지를 이동시킴 (${location.pathname}) — 중단`, 'error');
      return false;
    }
    let ok = false;
    for (let i = 0; i < 8 && !ok; i++) { ok = _composerVisible(); if (!ok) await delay(400); }
    grokPopupLog(`3.5: 클릭 후 컴포저 ${ok ? '나타남' : '여전히 안 보임'}`, ok ? 'info' : 'warn');
    if (!ok) { try { dumpComposerButtons(); dumpBottomArea(); } catch (_) {} }
    return ok;
  }

  // 클릭한 버튼을 로그에 남기기 위한 요약 — '무엇을 눌렀나' 가 진단의 핵심이다
  function _btnDesc(b) {
    if (!b) return '(없음)';
    const r = b.getBoundingClientRect();
    return `${Math.round(r.width)}x${Math.round(r.height)}@${Math.round(r.left)},${Math.round(r.top)} ` +
           `al="${b.getAttribute('aria-label') || ''}" txt="${(b.textContent || '').trim().slice(0, 16)}"`;
  }

  async function _waitSubmitTookEffect(timeout = 6000, urlBefore = '', textBefore = '') {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (isAutoGenerating() || isVideoStillGenerating()) return 'generating';
      if (urlBefore && location.href !== urlBefore) {
        // 🔑 2026-09-19 — URL 이 바뀌었다고 다 전송 성공이 아니다.
        //   post 페이지에서 ★메인(/imagine)으로 되돌아간 것★ 도 URL 변경이라
        //   'url' 을 리턴해 전송 성공으로 쳤다. 실제로는 엉뚱한 버튼을 눌러 튕긴 것이고,
        //   그 뒤로는 오지 않을 영상을 기다리게 된다. 운영자 보고: "생성 메인페이지로 돌아와버렸어".
        const wasPost = /\/imagine\/post\//.test(urlBefore);
        const isPost  = /\/imagine\/post\//.test(location.href);
        if (wasPost && !isPost) return 'navigated-away';
        return 'url';
      }
      if (textBefore) {
        const ed = findEditor();
        const now = ed ? (ed.value !== undefined ? ed.value : ed.textContent || '').trim() : '';
        if (now.length < Math.max(4, textBefore.length * 0.5)) return 'cleared';
      }
      await delay(400);
    }
    return null;
  }

  // 컴포저의 진짜 전송 버튼 — 2026-09-19 실측 DOM 기준.
  //   aria-label 이 '…만들기'(동영상 만들기/이미지 만들기) 이고 aria-checked 가 없는,
  //   컴포저 영역에서 ★가장 오른쪽★ 버튼. 모드 라디오(aria-checked 보유)는 제외한다.
  function _findComposerSubmit() {
    let best = null;
    document.querySelectorAll('button, [role="button"]').forEach(b => {
      const r = b.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return;
      if (b.closest('[data-variant="sidebar"], aside, nav, header')) return;
      if (!_inComposerArea(r)) return;
      if (b.hasAttribute('aria-checked')) return;                 // 모드 라디오 제외
      if (b.getAttribute('aria-haspopup')) return;                // 해상도/길이 드롭다운 제외
      const al = (b.getAttribute('aria-label') || '').trim();
      if (!/만들기|생성|보내기|send|generate|submit/i.test(al)) return;
      if (!best || r.left > best.r.left) best = { b, r };          // 가장 오른쪽
    });
    return best ? best.b : null;
  }

  async function tryClickSubmit() {
    // 🔒 LOCKOUT: 최근 30초 안에 이미 submit 한 적 있으면 절대 다시 안 누름 (중복 영상 생성 차단).
    //    이전 영상 생성 중인데 또 누르면 그록이 '기존+새' 모드로 인식 → 2개 동시 생성.
    const _LOCKOUT_MS = 30000;
    if (window.__mangoauto_lastGrokSubmitMs && Date.now() - window.__mangoauto_lastGrokSubmitMs < _LOCKOUT_MS) {
      const left = Math.round((_LOCKOUT_MS - (Date.now() - window.__mangoauto_lastGrokSubmitMs)) / 1000);
      console.warn(LOG_PREFIX, `🔒 Submit lockout — 최근 ${Math.round((Date.now()-window.__mangoauto_lastGrokSubmitMs)/1000)}초 전 submit 있음, ${left}초 더 대기 (중복 차단)`);
      showToast(`전송 잠금: ${left}초 대기 (이전 전송 진행 중)`, 'warn');
      grokPopupLog(`⚠️ Step 5: 전송 잠금(lockout) — ${left}초 남음. 직전 전송으로부터 30초가 안 지났다`, 'warn');
      return true;  // 이미 진행 중이라는 의미로 success
    }

    // 이미 생성 진행 중이면 skip + 성공으로 처리
    if (isAutoGenerating() || isVideoStillGenerating()) {
      console.log(LOG_PREFIX, 'Auto-generating already in progress — skip submit, treat as success');
      window.__mangoauto_lastGrokSubmitMs = Date.now();  // 진행 중 표시 (lockout 갱신)
      return true;
    }

    // 클릭 전 상태 스냅샷 — 클릭이 실제로 먹었는지 판정하는 기준이 된다
    const urlBefore = location.href;
    // 🪤 2026-12-16 — 새 채팅 홈은 전송 뒤 /c/{id} 로 바뀌는 게 /imagine 보다 늦을 수 있다.
    //   6초 안에 흔적을 못 보면 아래에서 ★다른 버튼을 한 번 더★ 누르는데, 그게 실제로는
    //   두 번째 요청이 된다. 새 채팅 홈에서는 첫 판정을 15초까지 기다린다.
    const _firstWaitMs = grokPathKind() === 'root-home' ? 15000 : 6000;
    const _composerSubmit = _findComposerSubmit();
    if (_composerSubmit) {
      grokPopupLog(`Step 5: 컴포저 전송 버튼 확보 → ${_btnDesc(_composerSubmit)}`, 'info');
    } else {
      grokPopupLog('⚠️ Step 5: 컴포저 전송 버튼을 못 찾음 → 점수 탐색으로 폴백 (최대 30초 대기). 아래 덤프 참조', 'warn');
      try { dumpComposerButtons(); } catch (_) {}
    }
    const _ed0 = findEditor();
    const textBefore = _ed0 ? ((_ed0.value !== undefined ? _ed0.value : _ed0.textContent) || '').trim() : '';

    // Wait for submit button to be enabled (이미지 업로드 중 disabled일 수 있으므로 30초 대기)
    // 컴포저 전송 버튼을 찾았으면 점수 기반 탐색보다 ★그걸 우선★ 쓴다.
    // 점수 탐색은 '에이전트'·'이미지'·'업로드' 를 같은 점수로 뽑아 오클릭을 냈다(실측).
    const btn = _composerSubmit || await waitForSubmitEnabled(30000);
    if (!btn) {
      grokPopupLog('❌ Step 5: 전송 버튼을 끝내 찾지 못함 (점수 탐색 30초 타임아웃)', 'error');
      try { dumpComposerButtons(); } catch (_) {}
    }
    if (!btn) {
      // 디버그: 전송 버튼 못 찾은 이유 파악.
      // 그록 UI 가 또 바뀌면 여기 로그만 보고 셀렉터를 고칠 수 있어야 한다 —
      // 브라우저에서 직접 확인할 수 없으니 위치·아이콘까지 다 찍는다.
      console.error(LOG_PREFIX, '전송 버튼 못 찾음! 컴포저 버튼 목록 (URL=' + location.pathname + '):');
      const editor = findEditor();
      const scope = findComposerRoot() || (editor && editor.parentElement) || document.body;
      const edRect = editor ? editor.getBoundingClientRect() : null;
      scope.querySelectorAll('button').forEach((b, i) => {
        const r = b.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;   // 안 보이는 버튼은 생략
        const text = (b.textContent || '').trim().substring(0, 20);
        const aria = b.getAttribute('aria-label') || '';
        const svg  = b.querySelector('svg');
        const path = svg ? (svg.querySelector('path')?.getAttribute('d') || '').substring(0, 32) : '';
        const side = edRect ? (r.left >= edRect.right - 8 ? '에디터오른쪽' : (r.top > edRect.bottom ? '에디터아래' : '기타')) : '';
        console.log(LOG_PREFIX,
          `  btn[${i}] "${text}" aria="${aria}" disabled=${b.disabled} type=${b.type || ''}` +
          ` cls="${(b.className || '').toString().substring(0, 40)}" ${side}` +
          ` pos=(${Math.round(r.left)},${Math.round(r.top)}) ${Math.round(r.width)}x${Math.round(r.height)}` +
          (path ? ` svgPath="${path}…"` : ' (svg없음)'));
      });
      // 버튼 못 찾음 → Enter 키 fallback
      console.warn(LOG_PREFIX, '전송 버튼 못 찾음 — Enter 키 fallback 시도');
      const ok = await trySubmitByEnter();
      if (ok) {
        await delay(1200);
        // Enter 후 페이지 전환됐으면 성공
        if (!isOnMainPage() || isAutoGenerating()) {
          console.log(LOG_PREFIX, 'Enter fallback 으로 전송 성공');
          return true;
        }
      }
      return false;
    }

    // ⚠️ 제출 버튼은 **native click() 만 단독 발사**.
    // 근본 원인: simulateClick({singleClick}) 도 사전에 mousedown/mouseup/pointerup 발사.
    // 그록 React 가 onClick + onPointerUp(또는 form onSubmit) 양쪽 핸들러를 걸어두면
    //   mouseup/pointerup → POST 1 + click → POST 2 → 영상 2개 생성 (두번째 task부터 빈발).
    // → focus + scrollIntoView 만 수동으로 하고 el.click() 만 호출 → 합성 이벤트 0개.
    try { btn.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    try { btn.focus({ preventScroll: true }); } catch (_) {}
    try { btn.click(); } catch (clickErr) {
      // 만약 native click() 가 throw 하면 (extremely rare) 합성 click 1개로 폴백
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window, button: 0, detail: 1 }));
    }
    window.__mangoauto_lastGrokSubmitMs = Date.now();  // 🔒 lockout 마킹
    console.log(LOG_PREFIX, `Submit clicked (native only): aria="${btn.getAttribute('aria-label') || ''}" text="${(btn.textContent || '').trim().substring(0, 20)}"`);
    // 🔑 2026-09-19 실측 덤프로 판별 기준이 확정됐다. 예전 함정(#3)은 구 UI 기준이었고
    //   신 UI 에서는 반대다 — 'aria-label=\"동영상 만들기\"' 가 ★진짜 전송 버튼★ 이다.
    //     모드 버튼: aria-checked 를 가진 라디오 (이미지/비디오/에이전트, 42x36)
    //     전송 버튼: aria-checked 없음, 컴포저 맨 오른쪽 (40x40 @x=1081)
    //   → 차단 기준을 라벨이 아니라 ★aria-checked 보유 여부★ 로 바꾼다.
    const _al = (btn.getAttribute('aria-label') || '').trim();
    if (btn.hasAttribute('aria-checked') || /^(이미지|비디오|에이전트|image|video|agent)$/i.test(_al)) {
      grokPopupLog(`❌ Step 5: '${_al}' 는 모드 선택 버튼(aria-checked) — 전송 아님. 중단`, 'error');
      try { dumpComposerButtons(); } catch (_) {}
      return false;
    }
    grokPopupLog(`Step 5: 전송 클릭 → ${_btnDesc(btn)}`, 'info');

    // 클릭이 실제로 먹었는지 확인한다. 안 먹었으면 ★다른 버튼으로 1회만★ 재시도.
    // 중복 생성 위험은 낮다 — 첫 클릭이 아무 효과도 없었다는 걸 확인한 뒤에만 누른다
    // (프롬프트가 컴포저에 그대로 남아 있고, 생성 표시도 URL 변경도 없는 상태).
    const eff = await _waitSubmitTookEffect(_firstWaitMs, urlBefore, textBefore);
    if (eff === 'navigated-away') {
      console.error(LOG_PREFIX, '❌ 전송이 아니라 메인 페이지로 튕겼다 — 잘못된 버튼을 눌렀다');
      grokPopupLog(`❌ 전송 클릭이 메인으로 튕김 — 누른 버튼: ${_btnDesc(btn)}`, 'error');
      try { dumpComposerButtons(); } catch (_) {}
      return false;
    }
    if (eff) {
      console.log(LOG_PREFIX, `전송 확인됨 (${eff})`);
      grokPopupLog(`Step 5: 전송 확인됨 (${eff}) · 누른 버튼: ${_btnDesc(btn)}`, 'info');
      return true;
    }
    // 전송 흔적이 없을 때 팝업이 떠 있으면 그게 원인이다 — 로그에 남긴다
    const _lim = detectLimitNotice();
    if (_lim) console.warn(LOG_PREFIX, `전송이 막힌 이유로 보이는 팝업: "${_lim}"`);
    console.warn(LOG_PREFIX, '⚠️ 버튼을 눌렀는데 전송 흔적이 없다 — 모드/게이지 버튼을 눌렀을 가능성. 대체 버튼 1회 재시도');
    showToast('전송 반응 없음 — 다른 버튼으로 재시도', 'warn');
    // 잘못 누른 버튼이 팝업을 열었으면 그게 다음 클릭을 막는다 → Escape 로 닫고 간다.
    // 🔑 2026-09-19 — 단, post 페이지에서는 Escape 가 ★그 페이지를 닫고 메인으로 되돌린다★.
    //   실측 콘솔: Submit 클릭 → 효과 없음 → Escape → popstate → /imagine 로 튕김.
    //   여태 "버튼을 잘못 눌러서 튕겼다" 고 봤는데 실제 범인은 이 Escape 였다.
    //   post 페이지에서는 팝업이 있을 때만, 그것도 URL 을 확인하며 쏜다.
    if (!/\/imagine\/post\//.test(location.href)) {
      try {
        document.body.dispatchEvent(new KeyboardEvent('keydown',
          { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
        await delay(400);
      } catch (_) {}
    } else {
      const hasDialog = !!document.querySelector('[role="dialog"], [role="alertdialog"]');
      if (hasDialog) {
        const _u = location.href;
        try {
          document.body.dispatchEvent(new KeyboardEvent('keydown',
            { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
          await delay(400);
        } catch (_) {}
        if (location.href !== _u) {
          grokPopupLog('❌ Escape 가 post 페이지를 닫아버렸다 — 중단', 'error');
          return false;
        }
      } else {
        grokPopupLog('Step 5: post 페이지 — 팝업 없음, Escape 생략(페이지 닫힘 방지)', 'info');
      }
    }
    const alt = findSubmitButton(btn);
    if (!alt) {
      console.error(LOG_PREFIX, '대체 전송 버튼 없음 — Enter fallback');
      await trySubmitByEnter();
      const eff2 = await _waitSubmitTookEffect(5000, urlBefore, textBefore);
      if (eff2) { console.log(LOG_PREFIX, `Enter 로 전송됨 (${eff2})`); return true; }
      return false;
    }
    try { alt.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    try { alt.focus({ preventScroll: true }); } catch (_) {}
    try { alt.click(); } catch (_) {}
    console.log(LOG_PREFIX, `대체 버튼 클릭: aria="${alt.getAttribute('aria-label') || ''}" text="${(alt.textContent || '').trim().substring(0, 20)}"`);
    const eff3 = await _waitSubmitTookEffect(6000, urlBefore, textBefore);
    if (eff3 === 'navigated-away') {
      grokPopupLog(`❌ 대체 버튼도 메인으로 튕김 — ${_btnDesc(alt)}`, 'error');
      return false;
    }
    if (eff3) {
      console.log(LOG_PREFIX, `전송 확인됨 (${eff3})`);
      grokPopupLog(`Step 5: 대체 버튼으로 전송됨 (${eff3}) · ${_btnDesc(alt)}`, 'info');
      return true;
    }
    console.error(LOG_PREFIX, '❌ 두 번 눌렀는데도 전송 흔적 없음');
    return false;
  }

  function isAutoGenerating() {
    // 영상 생성 중 표시 버튼 — 명확한 라벨만 (단독 '취소'/'Cancel' 제외, 모달/사이드바 false positive 방지).
    // 다국어로도 'video'/'동영상'/'비디오'/'generation'/'생성' 같은 구체적 키워드 필수.
    const cancelLabels = [
      '동영상 취소', '비디오 취소', '생성 취소',
      'Cancel video', 'Cancel generation', 'Cancel creation',
      'ยกเลิกวิดีโอ', 'ยกเลิกการสร้าง',
      'Hủy video', 'Huỷ video', 'Hủy tạo', 'Huỷ tạo',
    ];
    const lowerSet = new Set(cancelLabels.map(s => s.toLowerCase()));
    const buttons = document.querySelectorAll('button');
    for (const btn of buttons) {
      // visible 버튼만 (display:none, hidden DOM 제외)
      if (!btn.offsetParent && btn.offsetWidth === 0 && btn.offsetHeight === 0) continue;
      const text = (btn.textContent || '').trim().toLowerCase();
      if (lowerSet.has(text)) return true;
    }
    return false;
  }

  async function waitForSubmitEnabled(timeout = 5000) {
    // ⚠️ 폴링마다 findSubmitButton() 을 새로 부르면 안 된다 (2026-08-30 실측).
    //    전송 버튼이 잠깐 disabled 인 동안 옆의 게이지 버튼이 대신 뽑혀 눌렸다.
    //    → 버튼을 ★한 번 고르고★, 그 버튼이 활성화될 때까지 기다린다.
    //      (DOM 에서 사라진 경우에만 다시 고른다)
    const start = Date.now();
    let btn = findSubmitButton();
    let logged = false;
    while (Date.now() - start < timeout) {
      if (!btn || !btn.isConnected) btn = findSubmitButton();
      if (btn && !btn.disabled) return btn;
      if (btn && !logged) {
        console.log(LOG_PREFIX, `전송 버튼 비활성 — 활성화 대기 (aria="${btn.getAttribute('aria-label') || '아이콘'}")`);
        logged = true;
      }
      await delay(300);
    }
    if (btn) console.warn(LOG_PREFIX, '전송 버튼이 끝까지 비활성 상태였음');
    return null;
  }

  // ═══════════════════════════════════════════════════
  // ─── Image Attachment ───
  // ═══════════════════════════════════════════════════
  // 🎯 React + preventDefault 핸들러 까지 확실히 통과시키는 강화 drop 시퀀스.
  // dragenter → dragover(여러번, window+target) → drop → dragleave.
  // DataTransfer 에 items + files 모두 세팅.
  async function dispatchRobustDrop(target, file) {
    const dt = new DataTransfer();
    dt.items.add(file);
    // 일부 사이트는 effectAllowed/dropEffect 를 보고 필터하므로 정상값 세팅 시도
    try { dt.effectAllowed = 'all'; } catch (_) {}

    const makeEvt = (type) => {
      const evt = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        dataTransfer: dt,
      });
      return evt;
    };

    // React 가 window/document 에서도 drag 이벤트 리스닝하는 케이스 대응
    const rect = target.getBoundingClientRect ? target.getBoundingClientRect() : null;
    const clientX = rect ? Math.round(rect.left + rect.width / 2) : 100;
    const clientY = rect ? Math.round(rect.top + rect.height / 2) : 100;

    // dragenter
    target.dispatchEvent(makeEvt('dragenter'));
    await delay(60);
    // dragover × 3 (React batched state 업데이트용)
    for (let i = 0; i < 3; i++) {
      const over = new DragEvent('dragover', {
        bubbles: true, cancelable: true, composed: true,
        dataTransfer: dt, clientX, clientY,
      });
      target.dispatchEvent(over);
      await delay(50);
    }
    // drop
    const dropEvt = new DragEvent('drop', {
      bubbles: true, cancelable: true, composed: true,
      dataTransfer: dt, clientX, clientY,
    });
    target.dispatchEvent(dropEvt);
    await delay(100);
    // dragleave (일부 페이지는 이걸로 hover 상태 해제 후 파일 처리)
    try { target.dispatchEvent(makeEvt('dragleave')); } catch (_) {}
  }

  // 첨부 성공 후 중복 이미지 정리 — 2장 이상이면 마지막 1장만 남기고 삭제.
  // 2번째 이미지가 업로드 완료 후 1~2초 늦게 나타날 수 있어 2초간 폴링하며 감지.
  async function dedupeAttachments() {
    let cnt = 0;
    // 최대 2.5초 폴링 — 늦게 뜨는 중복 잡기
    for (let i = 0; i < 5; i++) {
      await delay(500);
      cnt = countAttachedImages();
      if (cnt >= 2) break;
    }
    if (cnt <= 1) {
      console.log(LOG_PREFIX, `[dedupe] 첨부 ${cnt}장 — 정상`);
      return cnt;
    }
    console.warn(LOG_PREFIX, `⚠️ 중복 첨부 감지 (${cnt}장) → 초과분 삭제 시도`);
    // 초과분 (cnt-1)개 삭제 — 여러 패스로 확실히
    for (let pass = 0; pass < 4; pass++) {
      const now = countAttachedImages();
      if (now <= 1) break;
      const btns = findAttachmentRemoveButtons();
      if (!btns.length) break;
      // 첫번째 삭제 버튼만 (보통 먼저 들어온 중복) 클릭 후 재확인 — 한 번에 하나씩만 지워 0장이 되지 않게
      try { MangoDom.simulateClick(btns[0]); await delay(700); } catch (_) {}
    }
    const left = countAttachedImages();
    console.log(LOG_PREFIX, `중복 정리 후 ${left}장`);
    grokPopupLog(`Step 3: 중복 첨부 ${cnt}장 → 정리 후 ${left}장`, left === 1 ? 'info' : 'warn');
    return left;
  }

  // 외부 진입점 — 내부 첨부 후 중복 정리까지 보장.
  async function attachImage(imageDataUrl) {
    const ok = await _attachImageInner(imageDataUrl);
    if (ok) {
      let left = 1;
      try { left = await dedupeAttachments(); } catch (_) {}
      // 🪤 정리하다 0장이 되면 프롬프트만 전송돼 '이미지 없는 영상' 요청이 된다 — 차라리 실패로 멈춘다
      if (left === 0 && isOnMainPage()) {
        grokPopupLog('Step 3: 중복 정리 뒤 첨부 0장 — 전송하지 않고 실패 처리', 'error');
        return false;
      }
    }
    return ok;
  }

  async function _attachImageInner(imageDataUrl) {
    try {
      console.log(LOG_PREFIX, '=== 이미지 첨부 시작 ===');

      // Remove any existing attachment first
      await removeExistingAttachment();
      await delay(500);

      const file = MangoDom.dataUrlToFile(imageDataUrl, `image-${Date.now()}.png`);
      console.log(LOG_PREFIX, `파일 생성: ${file.name}, 크기: ${file.size}`);

      // ── Strategy -1: Drag-and-drop 우선 (2026-09-19) ──
      // 🔑 운영자 실측: 손으로 ★드래그 앤 드롭★ 하면 메인 페이지에 그대로 머물고,
      //    거기서 프롬프트 입력 → 파란 화살표로 바로 영상이 만들어진다.
      //    반면 file input 경로는 업로드와 동시에 /imagine/post/{id} 로 이동해버리고,
      //    그 post 뷰가 [role=dialog] 라서 팝업 정리·Escape·모드 초기화 같은 문제가 줄줄이 생겼다.
      //    → post 페이지로 아예 안 가는 게 근본 해결이므로 드롭을 먼저 시도한다.
      //    실패하면 기존 Strategy 0(file input) 으로 그대로 폴백한다.
      console.log(LOG_PREFIX, 'Strategy -1: Drag-and-drop 우선 (post 페이지 이동 회피)');
      grokPopupLog('Step 3: 드래그앤드롭 우선 시도 (메인 페이지 유지 목적)', 'info');
      try {
        const preTargets = findDropTargets();
        for (const target of preTargets.slice(0, 4)) {
          await dispatchRobustDrop(target, file);
          // 업로드가 늦게 칩으로 뜬다 — 2.5초 통으로 기다리지 말고 폴링해서 붙는 즉시 다음 대상에 또 떨구지 않게
          for (let w = 0; w < 10 && !checkImageAttached(); w++) await delay(300);
          if (checkImageAttached()) {
            const stayed = isOnMainPage();
            console.log(LOG_PREFIX, '✅ Strategy -1 (drop) 첨부 성공');
            grokPopupLog(`Step 3: 드롭으로 첨부 성공 · 메인 유지=${stayed ? 'O' : 'X'} · url=${location.pathname}`, 'info');
            return true;
          }
          if (!isOnMainPage()) {   // 드롭이 이동을 유발했으면 더 시도하지 않는다
            grokPopupLog(`Step 3: 드롭 후 페이지 이동됨 (${location.pathname})`, 'warn');
            return true;
          }
        }
        // 늦게 뜬 칩까지 한 번 더 — 여기서 놓치면 붙여넣기가 두 번째 칩을 만든다
        await delay(1500);
        if (checkImageAttached()) {
          grokPopupLog(`Step 3: 드롭 첨부 늦게 확인 · url=${location.pathname}`, 'info');
          return true;
        }
        grokPopupLog('Step 3: 드롭 실패 → file input 으로 폴백', 'warn');
      } catch (e) {
        console.warn(LOG_PREFIX, 'Strategy -1 (drop) 실패:', e.message);
        grokPopupLog(`Step 3: 드롭 예외 (${e.message}) → file input 폴백`, 'warn');
      }

      // ── Strategy -0.5: ClipboardEvent paste 우선 (2026-09-19) ──
      // 운영자 실측: Ctrl+C/V 붙여넣기도 드래그앤드롭과 똑같이 ★메인 페이지에 머문다★.
      // 합성 drop 은 사이트가 OS 드래그를 요구하면 막히지만, paste 는 clipboardData 를
      // 읽는 구현이면 합성 이벤트로도 통하는 경우가 많다. 드롭 다음, file input 앞에 둔다.
      if (!checkImageAttached() && isOnMainPage()) {
        console.log(LOG_PREFIX, 'Strategy -0.5: ClipboardEvent paste 우선');
        grokPopupLog('Step 3: 붙여넣기 시도 (메인 페이지 유지 목적)', 'info');
        try {
          const ed = findEditor();
          if (ed) {
            ed.focus();
            await delay(200);
            const dt = new DataTransfer();
            dt.items.add(file);
            ed.dispatchEvent(new ClipboardEvent('paste', {
              bubbles: true, cancelable: true, clipboardData: dt
            }));
            await delay(3000);
            if (checkImageAttached()) {
              const stayed = isOnMainPage();
              console.log(LOG_PREFIX, '✅ Strategy -0.5 (paste) 첨부 성공');
              grokPopupLog(`Step 3: 붙여넣기로 첨부 성공 · 메인 유지=${stayed ? 'O' : 'X'} · url=${location.pathname}`, 'info');
              return true;
            }
            if (!isOnMainPage()) {
              grokPopupLog(`Step 3: 붙여넣기 후 페이지 이동됨 (${location.pathname})`, 'warn');
              return true;
            }
            grokPopupLog('Step 3: 붙여넣기 미확인 → file input 으로 폴백', 'warn');
          } else {
            grokPopupLog('Step 3: 에디터를 못 찾아 붙여넣기 생략', 'warn');
          }
        } catch (e) {
          console.warn(LOG_PREFIX, 'Strategy -0.5 (paste) 실패:', e.message);
          grokPopupLog(`Step 3: 붙여넣기 예외 (${e.message}) → file input 폴백`, 'warn');
        }
      }

      // ── Strategy 0: file input (가장 결정적 — 정확히 1개 파일만 업로드) ──
      // 🔑 클립보드 paste 가 에디터에 인라인 이미지를 삽입 → 멈춘 blob 으로 2장처럼 보이는
      //    문제(2026-05 로그 규명) 회피. file input 은 dt.files 에 1개만 세팅 → 단일 업로드.
      //    file input 이 없으면 "업로드" 버튼을 클릭해 hidden input 을 생성시킨 뒤 세팅.
      console.log(LOG_PREFIX, 'Strategy 0: file input (단일 업로드 우선)');
      const setFileInput = (fi) => {
        const dt0 = new DataTransfer();
        dt0.items.add(file);
        const proto = Object.getPrototypeOf(fi);
        const desc = Object.getOwnPropertyDescriptor(proto, 'files') ||
                     Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files');
        if (desc && desc.set) desc.set.call(fi, dt0.files);
        else fi.files = dt0.files;
        fi.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        fi.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      };
      try {
        let fileInput = findFileInput();
        // file input 없으면 업로드 버튼 클릭해서 생성 시도
        if (!fileInput) {
          const upBtn = findUploadButton();
          if (upBtn) {
            console.log(LOG_PREFIX, '업로드 버튼 클릭 → file input 생성 시도');
            // label[for] 또는 내부 input 이면 클릭 시 파일창 뜨므로, 직접 input 찾기 우선
            MangoDom.simulateClick(upBtn);
            await delay(600);
            fileInput = findFileInput();
          }
        }
        if (fileInput) {
          console.log(LOG_PREFIX, `file input 발견: accept=${fileInput.accept || '(none)'}`);
          setFileInput(fileInput);
          await delay(3500);
          if (checkImageAttached() || !isOnMainPage()) {
            console.log(LOG_PREFIX, '✅ Strategy 0 (file input) 단일 첨부 성공');
            return true;
          }
          console.log(LOG_PREFIX, 'Strategy 0 미확인, 다음 방식 시도');
        } else {
          console.log(LOG_PREFIX, 'file input 없음 — Strategy 1 로');
        }
      } catch (e) {
        console.warn(LOG_PREFIX, 'Strategy 0 (file input) 실패:', e.message);
      }

      // 이미 첨부됐으면 중단 (중복 paste 방지)
      if (checkImageAttached() || !isOnMainPage()) {
        console.log(LOG_PREFIX, '✅ Strategy 0 이후 첨부 확인됨');
        return true;
      }

      // ── Strategy 1: Clipboard Paste on TipTap editor (구 UI) ──
      // ⚠️ 주의: ProseMirror 에디터 paste 는 이미지를 prose 안에 인라인 삽입 → 멈춘 blob 유발.
      //    Strategy 0(file input) 이 성공하면 여기 도달 안 함. file input 이 정말 없을 때만 최후로.
      console.log(LOG_PREFIX, 'Strategy 1: Clipboard Paste (TipTap/contenteditable 한정)');
      try {
        const editor = findEditor();
        const isPasteCapable = editor && (
          editor.classList?.contains('tiptap') ||
          editor.classList?.contains('ProseMirror') ||
          editor.getAttribute?.('contenteditable') === 'true'
        );
        if (isPasteCapable) {
          editor.focus();
          await delay(200);

          const dt = new DataTransfer();
          dt.items.add(file);
          const pasteEvent = new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: dt
          });
          editor.dispatchEvent(pasteEvent);
          console.log(LOG_PREFIX, 'Paste 이벤트 디스패치 완료');
          await delay(4000);

          if (checkImageAttached() || !isOnMainPage()) {
            console.log(LOG_PREFIX, '✅ Clipboard Paste로 첨부 성공');
            return true;
          }
          console.log(LOG_PREFIX, 'Paste 디스패치했으나 미확인, 다음 방식 시도');
        } else {
          console.log(LOG_PREFIX, 'Paste-capable 에디터 없음 (리뉴얼된 textarea UI), Strategy 3 직행');
        }
      } catch (e) {
        console.warn(LOG_PREFIX, 'Clipboard Paste 실패:', e.message);
      }

      // 이미 첨부됐으면 중단
      if (checkImageAttached() || !isOnMainPage()) {
        console.log(LOG_PREFIX, '✅ Strategy 1 이후 첨부 확인됨');
        return true;
      }

      // ── Strategy 2: Real Clipboard Write + Paste ──
      // 실제 시스템 클립보드에 이미지를 쓴 후 paste 이벤트 발생
      console.log(LOG_PREFIX, 'Strategy 2: 시스템 클립보드 Write + Paste');
      try {
        const editor = findEditor();
        if (editor) {
          // data URL → Blob
          const arr = imageDataUrl.split(',');
          const mime = arr[0].match(/:(.*?);/)[1];
          const bstr = atob(arr[1]);
          const u8arr = new Uint8Array(bstr.length);
          for (let i = 0; i < bstr.length; i++) u8arr[i] = bstr.charCodeAt(i);
          const blob = new Blob([u8arr], { type: mime });

          // 시스템 클립보드에 이미지 쓰기
          await navigator.clipboard.write([
            new ClipboardItem({ [mime]: blob })
          ]);
          console.log(LOG_PREFIX, '시스템 클립보드에 이미지 기록 완료');

          editor.focus();
          await delay(300);

          // 클립보드에서 읽어서 paste 이벤트 생성
          const clipItems = await navigator.clipboard.read();
          if (clipItems.length > 0) {
            const dt2 = new DataTransfer();
            for (const item of clipItems) {
              for (const type of item.types) {
                if (type.startsWith('image/')) {
                  const b = await item.getType(type);
                  const f = new File([b], `image-${Date.now()}.png`, { type });
                  dt2.items.add(f);
                }
              }
            }
            const pasteEvent2 = new ClipboardEvent('paste', {
              bubbles: true,
              cancelable: true,
              clipboardData: dt2
            });
            editor.dispatchEvent(pasteEvent2);
            console.log(LOG_PREFIX, '시스템 클립보드 paste 이벤트 디스패치 완료');
            await delay(4000);
          }

          if (checkImageAttached() || !isOnMainPage()) {
            console.log(LOG_PREFIX, '✅ 시스템 클립보드 Paste로 첨부 성공');
            return true;
          }
        }
      } catch (e) {
        console.warn(LOG_PREFIX, '시스템 클립보드 Paste 실패:', e.message);
      }

      // 이미 첨부됐으면 중단
      if (checkImageAttached() || !isOnMainPage()) {
        console.log(LOG_PREFIX, '✅ Strategy 2 이후 첨부 확인됨');
        return true;
      }

      // ── Strategy 3: Drag-and-drop on editor + wrapper candidates (리뉴얼 UI 대응) ──
      console.log(LOG_PREFIX, 'Strategy 3: Drag-and-drop (확장된 타겟 헌팅)');
      try {
        const dropTargets = findDropTargets();
        console.log(LOG_PREFIX, `드롭 후보 ${dropTargets.length}개`);

        for (const target of dropTargets) {
          if (checkImageAttached() || !isOnMainPage()) {
            console.log(LOG_PREFIX, '✅ Drag-and-drop 중 첨부 확인됨');
            return true;
          }
          const tag = target.tagName || '';
          const cls = (target.className || '').toString().substring(0, 40);
          console.log(LOG_PREFIX, `드래그 대상: ${tag}.${cls}`);
          await dispatchRobustDrop(target, file);
          await delay(3000);
          if (checkImageAttached() || !isOnMainPage()) {
            console.log(LOG_PREFIX, '✅ Drag-and-drop 첨부 성공');
            return true;
          }
        }
      } catch (e) {
        console.warn(LOG_PREFIX, 'Drag-and-drop 실패:', e.message);
      }

      // 이미 첨부됐으면 중단
      if (checkImageAttached() || !isOnMainPage()) {
        console.log(LOG_PREFIX, '✅ Strategy 3 이후 첨부 확인됨');
        return true;
      }

      // ── Strategy 4: DataTransfer on file input (React-compatible setter) ──
      console.log(LOG_PREFIX, 'Strategy 4: DataTransfer (file input, React setter)');
      try {
        const fileInput = findFileInput();
        if (fileInput) {
          console.log(LOG_PREFIX, `file input 발견: accept=${fileInput.accept || '(none)'}`);
          const dt = new DataTransfer();
          dt.items.add(file);
          // React 가 value 변경 감지하려면 native prototype setter 호출 필요
          const proto = Object.getPrototypeOf(fileInput);
          const desc = Object.getOwnPropertyDescriptor(proto, 'files') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files');
          if (desc && desc.set) {
            desc.set.call(fileInput, dt.files);
          } else {
            fileInput.files = dt.files;
          }
          fileInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          fileInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          await delay(3000);
          if (checkImageAttached() || !isOnMainPage()) {
            console.log(LOG_PREFIX, '✅ DataTransfer + React setter 첨부 성공');
            return true;
          }
        } else {
          console.log(LOG_PREFIX, 'file input 을 찾을 수 없음');
        }
      } catch (e) {
        console.warn(LOG_PREFIX, 'DataTransfer 실패:', e.message);
      }

      console.error(LOG_PREFIX, '❌ 모든 이미지 첨부 방식 실패');
      return false;
    } catch (e) {
      console.error(LOG_PREFIX, '❌ 이미지 첨부 에러:', e);
      return false;
    }
  }

  // ─── 이미지 업로드 완료 대기 (로딩 스피너 사라질 때까지) ───
  // 그록은 첨부 직후 썸네일에 로딩 스피너를 표시 → 완료돼야 @ 참조 가능.
  async function waitForImageUploadComplete(timeoutMs = 20000) {
    const start = Date.now();
    await delay(800);
    while (Date.now() - start < timeoutMs) {
      // 첨부 영역 안 로딩 인디케이터 (스피너/progress) 검사
      const loaders = document.querySelectorAll(
        '[class*="attach"] [class*="spin"], [class*="attach"] [class*="load"], ' +
        '[class*="preview"] [class*="spin"], [class*="upload"] [class*="progress"], ' +
        '[role="progressbar"], svg[class*="animate-spin"], [class*="animate-spin"]'
      );
      // 로딩 인디케이터가 첨부 썸네일 근처에 없으면 완료로 판단
      let stillLoading = false;
      for (const ld of loaders) {
        const r = ld.getBoundingClientRect();
        // 화면 하단 입력바 영역 (대략 아래쪽 절반) 의 로더만 카운트
        if (r.width > 0 && r.top > window.innerHeight * 0.4) { stillLoading = true; break; }
      }
      if (!stillLoading) {
        console.log(LOG_PREFIX, '이미지 업로드 완료 (로더 사라짐)');
        return true;
      }
      await delay(500);
    }
    console.warn(LOG_PREFIX, '이미지 업로드 완료 대기 타임아웃 — 계속 진행');
    return false;
  }

  // ─── @ 참조 워크플로우 — 첨부 이미지를 프롬프트에 @Image 참조로 삽입 ───
  // 그록 프레임→영상: @ 입력 → 드롭다운에서 이미지 선택 → @Image 1 칩 → 그래야 전송 활성화.
  async function insertImageReference() {
    const editor = findEditor();
    if (!editor) { console.warn(LOG_PREFIX, '@참조: 에디터 없음'); return false; }
    editor.focus();
    await delay(200);

    // 1) 기존 내용 비우고 "@" 입력
    document.execCommand('selectAll', false);
    document.execCommand('delete', false);
    await delay(150);
    // "@" 를 실제 키 입력처럼 — execCommand insertText 로 트리거
    document.execCommand('insertText', false, '@');
    // beforeinput/input 이벤트도 발생시켜 드롭다운 트리거 보강
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: '@', inputType: 'insertText' }));
    await delay(900);  // 드롭다운 등장 대기

    // 2) 드롭다운에서 이미지 항목 찾기 (썸네일 + "Image N" 텍스트)
    //    role=option / li / [class*=mention] / [class*=suggestion] 안에서 이미지 항목 탐색
    const start = Date.now();
    let picked = null;
    while (Date.now() - start < 4000 && !picked) {
      const candidates = document.querySelectorAll(
        '[role="option"], [role="menuitem"], [class*="mention"] li, [class*="suggestion"] li, ' +
        '[class*="popover"] button, [class*="dropdown"] button, [class*="menu"] [role="option"], ul li'
      );
      for (const c of candidates) {
        const txt = (c.textContent || '').trim();
        const hasImg = !!c.querySelector('img');
        const r = c.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        // "Image" / "이미지" 텍스트를 포함하거나 썸네일 이미지가 있는 항목
        if (hasImg || /image\s*\d|이미지\s*\d|^image|^이미지/i.test(txt)) {
          picked = c;
          break;
        }
      }
      if (!picked) await delay(300);
    }

    if (!picked) {
      console.warn(LOG_PREFIX, '@참조: 드롭다운에서 이미지 항목 못 찾음');
      return false;
    }
    console.log(LOG_PREFIX, `@참조: 이미지 항목 선택 "${(picked.textContent || '').trim().slice(0, 20)}"`);
    MangoDom.simulateClick(picked);
    await delay(600);
    return true;
  }

  // 🪤 2026-12-09 그록 새 채팅 UI 의 첨부 칩은 `aria-label="image-123.png 제거"` 버튼만 있다 —
  //    '삭제' 글자도, attach/preview/thumb 클래스도 없고 썸네일은 업로드 뒤 https 주소라 blob 검사에도 안 걸린다.
  //    그래서 checkImageAttached 가 드롭 성공을 못 보고(대상 4곳 × 2.5초 = 12초 뒤 '드롭 실패') 붙여넣기로 한 장을 더 넣었고,
  //    dedupe 도 칩을 못 세 '1장 — 정상' 으로 두 장째 전송 → 영상 생성 실패. 칩은 ★파일 이름이 든 제거 버튼★ 으로 센다.
  const _CHIP_RE = /\.(png|jpe?g|webp|gif)\b.*(제거|삭제|remove)|(제거|삭제|remove).*\.(png|jpe?g|webp|gif)\b/i;
  function findAttachChipRemoveButtons() {
    return Array.from(document.querySelectorAll('button[aria-label]'))
      .filter(b => _CHIP_RE.test(b.getAttribute('aria-label') || '') && b.getBoundingClientRect().width > 0);
  }

  // 첨부된 이미지 미리보기의 삭제(X) 버튼들을 모두 찾기 — 리뉴얼 UI 의 X 아이콘 포함.
  function findAttachmentRemoveButtons() {
    const chips = findAttachChipRemoveButtons();
    if (chips.length) return chips;   // 새 UI — 칩 버튼이 정확하다(아래 휴리스틱은 근처 img 가 없으면 놓친다)
    const out = [];
    const buttons = Array.from(document.querySelectorAll('button'));
    for (const btn of buttons) {
      const text = (btn.textContent || '').trim();
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      // 텍스트 "삭제" / aria-label remove·delete·삭제·제거·close·첨부 취소
      const isRemoveLabel = text === '삭제' ||
        aria.includes('remove') || aria.includes('delete') || aria.includes('삭제') ||
        aria.includes('제거') || aria.includes('첨부') || aria.includes('attachment');
      if (!isRemoveLabel) continue;
      // 이 버튼이 이미지 썸네일 근처에 있는지 확인 (오탐 방지)
      const near = btn.closest('[class*="attach"],[class*="preview"],[class*="thumb"],[class*="image"],[class*="upload"]')
                   || (btn.parentElement && btn.parentElement.querySelector('img'));
      if (near || text === '삭제') out.push(btn);
    }
    return out;
  }

  async function removeExistingAttachment() {
    // 모든 첨부 삭제 버튼 클릭 (X 아이콘 포함) — 중복 누적 방지
    let removed = 0;
    for (let pass = 0; pass < 5; pass++) {
      const btns = findAttachmentRemoveButtons();
      if (!btns.length) break;
      for (const btn of btns) {
        try { MangoDom.simulateClick(btn); removed++; await delay(400); } catch (_) {}
      }
      await delay(400);
    }
    if (removed) console.log(LOG_PREFIX, `이전 첨부 이미지 ${removed}개 삭제`);

    // Clear file input
    const fileInput = findFileInput();
    if (fileInput) {
      fileInput.value = '';
      const emptyDt = new DataTransfer();
      fileInput.files = emptyDt.files;
    }
  }

  // 첨부된 이미지 개수 카운트 (중복 감지용)
  // 컴포저(입력 바) 루트 — 에디터에서 위로 올라가며 전송 버튼까지 품는 가장 가까운 조상.
  //
  // ⚠️ 왜 필요한가 (2026-08-30, 그록 리뉴얼 후 실제로 물림):
  //    이미지를 첨부하면 그 즉시 /imagine/post/{id} 로 이동한다. 그 페이지엔 생성된 프레임
  //    썸네일이 잔뜩 깔려 있어서, 문서 전체에서 blob/data 이미지를 세면 93장 같은 값이 나온다.
  //    → '여러 장' 으로 오판해 @참조 경로로 새고, dedupe 가 엉뚱한 삭제 버튼을 누를 뻔했다.
  //    첨부 개수는 반드시 컴포저 안에서만 센다.
  function findComposerRoot() {
    const editor = findEditor();
    if (!editor) return null;
    const form = editor.closest && editor.closest('form');
    if (form) return form;
    let node = editor;
    for (let i = 0; i < 8; i++) {
      node = node && node.parentElement;
      if (!node) break;
      if (node.querySelector('button[aria-label], button[type="submit"]')) return node;
    }
    return editor.parentElement || editor;
  }

  function countAttachedImages() {
    let n = 0;
    const fileInput = findFileInput();
    if (fileInput && fileInput.files) n = Math.max(n, fileInput.files.length);

    // 미리보기 썸네일 — 다양한 셀렉터 (그록 새 UI 변경 대응)
    const seen = new Set();
    const collect = (selector) => {
      document.querySelectorAll(selector).forEach(img => {
        const src = img.src || '';
        if ((src.startsWith('blob:') || src.startsWith('data:')) && !seen.has(src)) {
          seen.add(src);
        }
      });
    };
    // 1) class 이름 기반 (구 UI)
    collect('[class*="attach" i] img[src^="blob:"]');
    collect('[class*="attach" i] img[src^="data:"]');
    collect('[class*="preview" i] img[src^="blob:"]');
    collect('[class*="preview" i] img[src^="data:"]');
    collect('[class*="thumb" i] img[src^="blob:"]');
    collect('[class*="thumb" i] img[src^="data:"]');
    // 2) ★컴포저 안★ 의 blob/data 이미지 (새 UI — 첨부 영역이 클래스 이름 없는 div 일 때)
    //    ⚠️ 예전엔 document 전체를 뒤졌다. 결과 페이지(/imagine/post/…)에서는 생성된 프레임
    //       썸네일까지 세어 93장이 나왔다. 반드시 컴포저로 한정한다.
    const editor = findEditor();
    const scope = findComposerRoot() || document;
    scope.querySelectorAll('img[src^="blob:"], img[src^="data:"]').forEach(img => {
      if (editor && editor.contains(img)) return;  // 에디터 인라인 제외 (paste 잔재)
      // 너무 작은 아바타·아이콘 제외
      const rect = img.getBoundingClientRect();
      if (rect.width < 16 || rect.height < 16) return;
      const src = img.src || '';
      if (src && !seen.has(src)) seen.add(src);
    });
    n = Math.max(n, seen.size);
    // 새 UI 첨부 칩 — 같은 파일이 두 칩으로 들어가도(드롭+붙여넣기) 칩 수로 잡힌다(썸네일 src 로는 1장으로 보였다)
    n = Math.max(n, findAttachChipRemoveButtons().length);
    // 사니티: 컴포저에 10장 넘게 잡히면 스코프가 틀린 것이다. file input 개수로 되돌린다.
    // (이 값이 틀리면 @참조 경로로 새고 dedupe 가 엉뚱한 버튼을 누른다 — 실제로 물렸다)
    if (n > 10) {
      const fi = findFileInput();
      const fn = (fi && fi.files) ? fi.files.length : 0;
      console.warn(LOG_PREFIX, `첨부 개수 비정상(${n}장) — 컴포저 스코프 실패로 보고 ${fn || 1}장으로 보정`);
      n = fn || 1;
    }
    // 반대 방향 보정: 첨부는 됐는데 0장으로 세는 경우.
    // 그록은 업로드 후 file input 을 비우고 썸네일을 컴포저 밖에 그리기도 한다.
    // 0장으로 두면 로그가 거짓말을 하고 '여러 장' 분기 판단도 못 한다.
    if (n === 0 && checkImageAttached()) n = 1;
    return n;
  }

  function checkImageAttached() {
    // Check 1: file input already has files
    const fileInput = findFileInput();
    if (fileInput && fileInput.files && fileInput.files.length > 0) {
      console.log(LOG_PREFIX, 'checkImageAttached: file input has', fileInput.files.length, 'files');
      return true;
    }

    // Check 1.5: 새 UI 첨부 칩(파일 이름 + 제거)
    if (findAttachChipRemoveButtons().length > 0) return true;

    // Check 2: delete/remove button (appears when image is attached)
    const buttons = document.querySelectorAll('button');
    for (const btn of buttons) {
      const text = (btn.textContent || '').trim();
      if (text === '삭제') return true;
    }

    // Check 3: blob/data images — 단, **에디터 안 인라인 이미지는 제외** (ProseMirror paste 잔재).
    // 에디터 밖(첨부 영역)의 blob/data 이미지만 진짜 첨부로 인정.
    const editor = findEditor();
    const blobImgs = Array.from(document.querySelectorAll('img[src^="blob:"], img[src^="data:"]'));
    for (const img of blobImgs) {
      if (editor && editor.contains(img)) continue;  // 에디터 인라인 → 무시 (오탐 방지)
      return true;
    }

    // Check 4: thumbnail/preview images near the editor (첨부 영역)
    const previewImgs = document.querySelectorAll('[class*="preview"] img, [class*="thumb"] img, [class*="attach"] img');
    if (previewImgs.length > 0) return true;

    return false;
  }

  // ═══════════════════════════════════════════════════
  // ─── Video Settings (메인 페이지 "모델 선택" 방식 - 참고자료) ───
  // ═══════════════════════════════════════════════════

  /**
   * 메인 페이지에서 "모델 선택" 버튼을 통해 비디오 설정 적용 (참고자료 방식).
   * Grok UI는 [role="menu"]를 사용하지 않을 수 있으므로
   * 플로팅 팝오버/드롭다운을 다양한 셀렉터로 탐색.
   */
  async function applySettingsOnMainPage(settings) {
    const grok = settings?.grok || {};
    const { videoDuration, videoResolution, aspectRatio } = grok;

    console.log(LOG_PREFIX, 'Applying video settings on main page:', {
      duration: videoDuration, resolution: videoResolution, aspectRatio
    });

    // Step 1: "모델 선택" 버튼 찾기 (하단바의 모델 드롭다운 트리거)
    const modelBtn = document.querySelector('button[aria-label="모델 선택"]') ||
                     findButtonByTextInArea('비디오') ||
                     findButtonByTextInArea('이미지');
    if (!modelBtn) {
      showToast('모델 선택 버튼 없음, 설정 건너뜀', 'warn');
      return;
    }
    showToast(`모델 버튼 찾음: "${(modelBtn.textContent || '').trim().substring(0, 20)}"`, 'info');

    // Step 2: 패널 열기
    MangoDom.simulateClick(modelBtn);
    await delay(600);

    // Step 3: "비디오" 모드 선택
    const videoItem = findDropdownItem('비디오');
    if (videoItem) {
      const itemText = (videoItem.textContent || '').trim();
      MangoDom.simulateClick(videoItem);
      showToast(`"${itemText}" 선택`, 'info');
      await delay(500);
    }

    // Step 4: 패널이 닫혔는지 확인 → 닫혔으면 다시 열기
    let dropdownBtns = findDropdownButtons();
    if (dropdownBtns.length === 0) {
      showToast('패널 닫힘 감지 → 다시 열기', 'info');
      MangoDom.simulateClick(modelBtn);
      await delay(600);
      dropdownBtns = findDropdownButtons();
    }

    const btnTexts = dropdownBtns.map(b => (b.textContent || '').trim()).filter(t => t.length < 20);
    showToast(`패널 버튼 ${dropdownBtns.length}개: [${btnTexts.join(', ')}]`, 'info');

    // Step 5: 재생시간 설정
    if (videoDuration) {
      const durationLabels = [`${videoDuration}s`, `${videoDuration}초`, String(videoDuration)];
      if (!clickButtonInList(dropdownBtns, durationLabels, 'duration')) {
        showToast(`duration 미적용: ${videoDuration}`, 'warn');
      }
      await delay(200);
    }

    // Step 6: 해상도 설정
    if (videoResolution) {
      const resLabels = [videoResolution, videoResolution.replace('p', '')];
      if (!clickButtonInList(dropdownBtns, resLabels, 'resolution')) {
        showToast(`resolution 미적용: ${videoResolution}`, 'warn');
      }
      await delay(200);
    }

    // Step 7: 종횡비 설정
    if (aspectRatio) {
      const arLabels = [aspectRatio];
      if (!clickButtonInList(dropdownBtns, arLabels, 'aspectRatio')) {
        showToast(`aspect ratio 미적용: ${aspectRatio}`, 'warn');
      }
      await delay(200);
    }

    // Step 8: 패널 닫기 (여러 방법 시도)
    await closeSettingsPanel(modelBtn);

    showToast('비디오 설정 적용 완료!', 'success');
    console.log(LOG_PREFIX, `설정 적용 완료: ${videoDuration}, ${videoResolution}, ${aspectRatio}`);
  }

  /**
   * 설정 패널(팝오버/드롭다운) 닫기
   */
  async function closeSettingsPanel(triggerBtn) {
    // 방법1: Escape 키 (메뉴 요소에 직접 dispatch)
    const panel = findFloatingContainer();
    if (panel) {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await delay(300);
    } else {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await delay(300);
    }

    // 방법2: 트리거 버튼 재클릭 (토글)
    if (findFloatingContainer() && triggerBtn) {
      console.log(LOG_PREFIX, '패널 아직 열림 → 트리거 버튼 재클릭');
      MangoDom.simulateClick(triggerBtn);
      await delay(400);
    }

    // 방법3: 에디터 영역 클릭 (팝오버 외부 클릭 효과)
    if (findFloatingContainer()) {
      const editor = findEditor();
      if (editor) {
        console.log(LOG_PREFIX, '패널 아직 열림 → 에디터 영역 클릭');
        editor.click();
        await delay(300);
      }
    }

    // 방법4: 패널을 DOM에서 숨기기 (최후 수단)
    const stillOpen = findFloatingContainer();
    if (stillOpen) {
      console.log(LOG_PREFIX, '패널 아직 열림 → display:none으로 강제 숨김');
      stillOpen.style.display = 'none';
      await delay(100);
    }
  }

  /**
   * 하단바 입력 영역 근처에서 텍스트로 버튼 찾기
   */
  function findButtonByTextInArea(text) {
    const buttons = document.querySelectorAll('button');
    for (const btn of buttons) {
      const btnText = (btn.textContent || '').trim();
      if (btnText.includes(text) && btnText.length < 30) {
        // 하단바 버튼: 화면 하단 200px 이내
        const rect = btn.getBoundingClientRect();
        if (rect.top > window.innerHeight - 200) {
          return btn;
        }
      }
    }
    return null;
  }

  /**
   * 현재 열린 드롭다운/팝오버에서 항목 찾기.
   * [role="menu"], [role="menuitem"] 뿐만 아니라
   * 다양한 팝오버 컨테이너 검색.
   */
  function findDropdownItem(text) {
    // 1. [role="menuitem"] (참고자료 방식)
    const menuItems = document.querySelectorAll('[role="menuitem"]');
    for (const item of menuItems) {
      if ((item.textContent || '').trim().includes(text)) return item;
    }

    // 2. 팝오버/드롭다운 내부의 클릭 가능 요소
    const container = findFloatingContainer();
    if (container) {
      const elements = container.querySelectorAll('button, div[role], span[role], a, li, [tabindex]');
      for (const el of elements) {
        const elText = (el.textContent || '').trim();
        if (elText.includes(text) && elText.length < 30) return el;
      }
    }

    // 3. 전체 페이지에서 짧은 텍스트의 클릭 요소
    const allClickable = document.querySelectorAll('button, [role="option"], [role="radio"]');
    for (const el of allClickable) {
      const elText = (el.textContent || '').trim();
      if (elText === text || (elText.includes(text) && elText.length < 20)) return el;
    }

    return null;
  }

  /**
   * 현재 열린 플로팅 컨테이너(팝오버/드롭다운/메뉴) 찾기
   */
  function findFloatingContainer() {
    const selectors = [
      '[role="menu"]',
      '[role="dialog"]:not([class*="settings"])',
      '[role="listbox"]',
      '[data-radix-popper-content-wrapper]',
      '[data-floating-ui-portal]',
      '[class*="popover" i]',
      '[class*="dropdown" i]',
      '[class*="floating" i]',
      '[class*="overlay" i]',
      '[class*="popup" i]'
    ];

    for (const sel of selectors) {
      const els = document.querySelectorAll(sel);
      for (const el of els) {
        // 사이드바 제외 (사이드바를 패널로 착각하는 문제 방지)
        if (el.closest('[data-variant="sidebar"]') ||
            el.closest('[data-side]') ||
            (el.className || '').toLowerCase().includes('sidebar')) {
          continue;
        }

        // 보이는 요소만
        if (el.offsetParent !== null || el.style.display !== 'none') {
          const rect = el.getBoundingClientRect();
          // 팝업/드롭다운은 보통 뷰포트 절반보다 작음 (사이드바 = 넓음)
          if (rect.width > 50 && rect.height > 50 && rect.width < window.innerWidth * 0.6) {
            console.log(LOG_PREFIX, `Floating container found: ${sel} (${Math.round(rect.width)}x${Math.round(rect.height)})`);
            return el;
          }
        }
      }
    }

    return null;
  }

  /**
   * 드롭다운 내부의 모든 버튼 수집
   */
  function findDropdownButtons() {
    const buttons = new Set();

    // 1. 특정 컨테이너 내부 버튼
    const container = findFloatingContainer();
    if (container) {
      container.querySelectorAll('button').forEach(b => buttons.add(b));
    }

    // 2. [role="menu"] 내부 버튼
    const menu = document.querySelector('[role="menu"]');
    if (menu) {
      menu.querySelectorAll('button').forEach(b => buttons.add(b));
    }

    // 3. 컨테이너를 못 찾으면 페이지 전체에서 짧은 텍스트 버튼 수집
    if (buttons.size === 0) {
      console.log(LOG_PREFIX, '드롭다운 컨테이너 못 찾음, 페이지 전체 검색');
      document.querySelectorAll('button').forEach(b => {
        const text = (b.textContent || '').trim();
        // 짧은 텍스트 (설정 버튼: "6s", "10s", "480p", "720p", "16:9" 등)
        if (text.length > 0 && text.length <= 10 && b.offsetParent !== null) {
          buttons.add(b);
        }
      });
    }

    return [...buttons];
  }

  /**
   * 버튼 리스트에서 레이블 매칭하여 클릭
   */
  function clickButtonInList(buttons, labels, settingName) {
    // 🛡️ 안전 필터 — 링크/사이드바/네비게이션 버튼은 절대 클릭하지 않는다.
    //    (2026-08-09: 패널을 못 찾으면 페이지 전체 버튼을 후보로 삼는 폴백이 있어
    //     사이드바의 '검색/채팅/프로젝트/히스토리' 를 눌러 페이지가 이동하는 사고가 있었다.)
    buttons = (buttons || []).filter(b => {
      try {
        if (!b || !b.getBoundingClientRect) return false;
        if (b.closest('a[href]')) return false;
        if (b.closest('[data-variant="sidebar"], aside, nav, header')) return false;
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      } catch (_) { return false; }
    });

    // 1차: 정확 매칭 (텍스트)
    for (const label of labels) {
      for (const btn of buttons) {
        const text = (btn.textContent || '').trim();
        if (text && text === label) {
          MangoDom.simulateClick(btn);
          console.log(LOG_PREFIX, `Setting [${settingName}] clicked (exact): "${text}"`);
          return true;
        }
      }
    }

    // 2차: aria-label 매칭 (종횡비 등 아이콘 버튼)
    for (const label of labels) {
      const labelLower = label.toLowerCase();
      for (const btn of buttons) {
        const ariaLabel = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
        if (ariaLabel && (ariaLabel.includes(labelLower) || labelLower.includes(ariaLabel))) {
          MangoDom.simulateClick(btn);
          console.log(LOG_PREFIX, `Setting [${settingName}] clicked (aria-label): "${ariaLabel}" for "${label}"`);
          return true;
        }
      }
    }

    // 3차: 부분 매칭 (짧은 텍스트만, 빈 문자열 무시)
    for (const label of labels) {
      const labelLower = label.toLowerCase();
      for (const btn of buttons) {
        const text = (btn.textContent || '').trim();
        if (!text || text.length > 15) continue;
        const textLower = text.toLowerCase();
        if (textLower.includes(labelLower) || labelLower.includes(textLower)) {
          MangoDom.simulateClick(btn);
          console.log(LOG_PREFIX, `Setting [${settingName}] clicked (partial): "${text}" for "${label}"`);
          return true;
        }
      }
    }

    console.warn(LOG_PREFIX, `Setting [${settingName}] not found for: ${labels.join(', ')}`);
    return false;
  }

  // ─── Result Page: Prompt + Create Video ───
  async function typeOnResultTextarea(textarea, text) {
    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype, 'value'
    )?.set;

    if (nativeSetter) {
      nativeSetter.call(textarea, text);
    } else {
      textarea.value = text;
    }
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.dispatchEvent(new Event('change', { bubbles: true }));
    console.log(LOG_PREFIX, 'Result page prompt set');
  }

  // ─── 2개 영상 생성 시 자동 선택 ───
  // 그록이 2개 영상을 만들면 사용자에게 선택하라고 함
  // 자동화에서는 첫 번째 영상을 선택하고 진행
  async function handleDualVideoSelection() {
    const allVideos = document.querySelectorAll('video[src]');
    const visibleVideos = Array.from(allVideos).filter(v => {
      const rect = v.getBoundingClientRect();
      const src = v.src || '';
      return rect.width > 50 && rect.height > 30 && src.startsWith('http') && !src.startsWith('blob:');
    });

    if (visibleVideos.length < 2) return false; // 2개 아니면 패스

    console.log(LOG_PREFIX, `2개 영상 감지 (${visibleVideos.length}개) — 첫 번째 영상 선택 시도`);
    showToast('2개 영상 감지 — 첫 번째 선택...', 'info');

    // 첫 번째 비디오 클릭 (선택)
    const firstVideo = visibleVideos[0];
    const clickTarget = firstVideo.closest('div[class]') || firstVideo;
    MangoDom.simulateClick(clickTarget);
    await delay(2000);

    // 선택 확인 버튼이 있으면 클릭 (예: "이 영상 사용", "Select" 등)
    const confirmKeywords = ['사용', '선택', 'select', 'use', 'choose', 'pick'];
    const buttons = document.querySelectorAll('button');
    for (const btn of buttons) {
      const text = (btn.textContent || '').trim().toLowerCase();
      if (text.length > 0 && text.length < 30 && confirmKeywords.some(kw => text.includes(kw))) {
        // 비디오 관련 선택 버튼인지 확인 (너무 일반적인 버튼 제외)
        console.log(LOG_PREFIX, `영상 선택 확인 버튼 클릭: "${text}"`);
        MangoDom.simulateClick(btn);
        await delay(2000);
        break;
      }
    }

    console.log(LOG_PREFIX, '영상 선택 완료, 업스케일 진행');
    return true;
  }

  // ─── Wait for Video Ready ───
  // 참고자료 방식: video[src]에 UUID가 포함된 URL이 나타날 때까지 대기
  // 3초 간격 폴링, 5분 타임아웃
  // 영상이 아직 생성 중인지 감지 — visible 진행률 % element 직접 검사 (가장 정확).
  // 2개 영상 동시 생성 패턴 (43%, 52% 썸네일 + "생성 중 52% | 취소") 모두 감지.
  // 생성 감지 근거를 팝업에 남긴다. 폴링 루프에서 불리므로 10초 스로틀.
  // 어느 분기가 참을 냈고 무엇을 잡았는지 모르면 오탐을 영영 못 잡는다 (2026-09-19).
  let _genDetectLastLog = 0;
  function _genDetectLog(msg) {
    const now = Date.now();
    if (now - _genDetectLastLog < 10000) return;
    _genDetectLastLog = now;
    try { grokPopupLog(`[생성감지] ${msg}`, 'warn'); } catch (_) {}
  }

  function isVideoStillGenerating() {
    // 1) visible 진행률 % 텍스트 element 검사 (가장 강한 신호)
    //    "43%", "52%", "29 %" 같은 짧은 텍스트가 visible 이면 진행 중.
    //    영상 컨트롤의 재생률 (79%) 과 구별 — 시간 패턴 (NN:NN) 옆에 있으면 영상 컨트롤로 간주 제외.
    const percentEls = document.querySelectorAll('span, div, p, button, b, strong');
    for (const el of percentEls) {
      const text = (el.textContent || '').trim();
      if (text.length === 0 || text.length > 30) continue;
      // % 패턴 매치 (단독 "43%" 또는 "생성 중 52%" 또는 "Generating 60%")
      if (!/\b\d{1,3}\s*%/.test(text)) continue;
      // 시간 컨트롤 제외 (예: "0:02 / 0:10")
      if (/\d+:\d+/.test(text)) continue;
      // 비디오 컨트롤 안인지 — closest video 또는 video-control 클래스
      if (el.closest('video, [class*="player-control" i], [class*="video-control" i], [class*="volume" i]')) continue;

      // 🔑 2026-09-19 실측 — 사이드바 채팅 제목 "Hail Mary 32% Hail Mary" 를 진행률로 잡았다.
      //   제목에 % 가 들어간 대화가 하나만 있어도 전 작업이 "이미 생성 중" 으로 막힌다.
      //   ① 사이드바·내비 안이면 제외  ② 화면 왼쪽 끝(x<280) 이면 제외
      if (el.closest('[data-variant="sidebar"], aside, nav, header')) continue;
      const _r0 = el.getBoundingClientRect();
      if (_r0.left < 280) continue;

      // ③ 진행률 표시는 퍼센트가 ★주인공★ 이다 ("43%", "생성 중 52%").
      //    퍼센트를 떼고도 글자가 많이 남으면 그건 제목·문장이지 진행률이 아니다.
      const _rest = text.replace(/\d{1,3}\s*%/g, '').replace(/[\s·,.\-–—|]/g, '');
      if (_rest.length > 6) continue;
      // visible 검사 (display:none, hidden 제외)
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;

      // 🔑 2026-09-19 — 줌 컨트롤 오탐 제외.
      //   post 페이지 상단에 "− 100% +" 줌 표시가 있는데 이게 진행률로 잡혔다.
      //   그 결과 전송도 안 했는데 "이미 생성 진행 중" 으로 판정해 Step 5 를 skip 하고,
      //   오지 않을 영상을 무한정 기다렸다 (실측 콘솔 로그).
      const vh = window.innerHeight || 800;
      if (rect.top < vh * 0.15) continue;                       // 상단 툴바 영역
      const near = el.parentElement;
      if (near) {
        const sibText = (near.textContent || '');
        // 줌 컨트롤은 +/− 와 붙어 있다
        if (/[−–—-]\s*\d{1,3}\s*%\s*\+/.test(sibText.replace(/\s+/g, ' '))) continue;
        if (near.querySelector('[aria-label*="zoom" i], [aria-label*="확대"], [aria-label*="축소"]')) continue;
      }

      // OK — 진행률 표시 element 확정
      console.log(LOG_PREFIX, `[gen] 진행률 표시 감지: "${text}" @${Math.round(rect.top)}`);
      _genDetectLog(`①퍼센트: "${text}" ${Math.round(rect.width)}x${Math.round(rect.height)}@${Math.round(rect.left)},${Math.round(rect.top)} tag=${el.tagName}`);
      return true;
    }

    // 2) "생성 중" / "Generating" / "Creating" 텍스트 (visible element 안에서)
    const inProgressKeywords = [
      '생성 중', '생성중', 'Generating', 'Creating video', 'Creating',
      '동영상 생성', '비디오 생성',
    ];
    for (const el of percentEls) {
      const text = (el.textContent || '').trim();
      if (text.length === 0 || text.length > 60) continue;
      if (!inProgressKeywords.some(kw => text.includes(kw))) continue;
      if (el.closest('[data-variant="sidebar"], aside, nav, header')) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.left < 280) continue;
      _genDetectLog(`②키워드: "${text.slice(0, 40)}" @${Math.round(rect.top)} tag=${el.tagName}`);
      return true;
    }

    // 3) "취소" 버튼이 visible 이면서 영상 만들 때 흔히 같이 뜨는 패턴
    const buttons = document.querySelectorAll('button');
    for (const btn of buttons) {
      const text = (btn.textContent || '').trim().toLowerCase();
      if (text === '취소' || text === 'cancel') {
        const rect = btn.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          // body 어디든 % 진행률 함께 있으면 진행 중 확정
          // ⚠️ 이 분기는 매우 헐렁하다 — '취소' 버튼 하나 + 페이지 어딘가의 NN% 면 참이 된다.
          //    줌 표시(100%)·사용량(76%) 같은 것과 겹치면 바로 오탐이다.
          // ⚠️ 예전엔 document.body.textContent 전체를 봤다 → 사이드바 제목의 % 까지 잡혔다.
          //    본문 영역(사이드바 밖)만 본다.
          let mainText = '';
          document.querySelectorAll('main, [role="main"]').forEach(n => { mainText += n.textContent || ''; });
          if (!mainText) {
            // main 이 없으면 사이드바를 뺀 나머지를 근사
            document.querySelectorAll('body > *').forEach(n => {
              if (n.closest('[data-variant="sidebar"], aside, nav, header')) return;
              mainText += n.textContent || '';
            });
          }
          const m = mainText.match(/\b\d{1,3}\s*%/);
          if (m) {
            _genDetectLog(`③취소버튼+퍼센트: 버튼@${Math.round(rect.top)} / 본문에서 찾은 값 "${m[0]}" ← 오탐 의심 1순위`);
            return true;
          }
        }
      }
    }

    // 4) progressbar / progress 태그
    const progressEl = document.querySelector('[role="progressbar"], progress[value]');
    if (progressEl) {
      const rect = progressEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        _genDetectLog(`④progressbar: ${Math.round(rect.width)}x${Math.round(rect.height)}@${Math.round(rect.top)} cls="${(progressEl.className||'').toString().slice(0,40)}"`);
        return true;
      }
    }
    return false;
  }

  // 그록이 720p 한도 도달 시 자동으로 480p 로 전환했는지 감지.
  function detectAutoSwitchTo480p() {
    // 화면 상단/하단 toast 형태로 "480p로 전환했습니다" / "switched to 480p" 메시지 등장.
    try {
      const all = document.body.innerText || '';
      if (/480p\s*로?\s*전환|switched to 480p|480p 로 변경/i.test(all)) return true;
    } catch (_) {}
    return false;
  }

  async function waitForVideoReady(timeout = 300000) {
    // 해상도별 최소 대기 (사용자 실측 2026-06-05):
    //   480p: ~30-35초 → 20초 후부터 완성 감지 시작
    //   720p: ~50-60초 → 40초 후
    //   1080p: ~80-90초 → 60초 후
    // 그록이 720p 한도 도달 → 480p 자동 전환한 경우엔 480p 기준으로 동작.
    let MIN_WAIT_MS = 40000;
    let resTier = '720p';
    try {
      const _res = (window.__mangoauto_currentSettings?.grok?.videoResolution || '720p').toLowerCase();
      if (_res.includes('480'))      { MIN_WAIT_MS = 20000; resTier = '480p'; }
      else if (_res.includes('720')) { MIN_WAIT_MS = 40000; resTier = '720p'; }
      else if (_res.includes('1080')){ MIN_WAIT_MS = 60000; resTier = '1080p'; }
    } catch (_) {}
    showToast(`영상 생성 대기 중... (최소 ${Math.round(MIN_WAIT_MS/1000)}초, ${resTier})`, 'info');
    await delay(5000);  // 초기 5초

    const start = Date.now();
    const checkInterval = 3000;
    let autoSwitched480 = false;  // 그록이 480p 로 강제 전환했는지

    let idleSinceMs = null;  // 진행 중 신호 없이 + result 페이지도 아닌 idle 시작 시점
    while (Date.now() - start < timeout) {
      if (shouldStop) throw new Error('사용자에 의해 중지됨');
      if (isModerated()) return 'moderated';

      const elapsed = Date.now() - start;
      const elapsedSec = Math.round(elapsed / 1000);

      // 🔑 그록 자동 480p 전환 감지 — 한 번만 적용
      if (!autoSwitched480 && resTier !== '480p' && detectAutoSwitchTo480p()) {
        autoSwitched480 = true;
        MIN_WAIT_MS = 20000;
        console.log(LOG_PREFIX, `그록이 ${resTier} → 480p 자동 전환 감지 — MIN_WAIT 20초로 단축`);
        showToast(`그록 자동 480p 전환 감지 → 최소 20초로 단축`, 'info');
      }

      // 🔑 검열/실패 자동 감지: 영상 생성 시작 후 메인 페이지로 강제 이동되면 검열 또는 실패
      if (elapsed > 15000 && isOnMainPage()) {
        console.warn(LOG_PREFIX, `메인 페이지로 강제 이동됨 (${elapsedSec}초 경과) — 검열/실패 추정`);
        showToast('영상 생성 실패 (메인 페이지 복귀) — 검열/오류 추정', 'warn');
        return 'moderated';
      }

      // 진행 중 명확 신호가 있으면 무조건 계속 대기
      const stillGenerating = isVideoStillGenerating();

      // 🔑 idle timeout — result 페이지인데 진행 신호 없는 상태가 90초 이상이면 실패로 판단
      if (!stillGenerating && isOnResultPage()) {
        if (idleSinceMs === null) idleSinceMs = Date.now();
        else if (Date.now() - idleSinceMs > 90000 && elapsed > 60000) {
          const vurl = getVideoUrl();
          if (!vurl) {
            console.warn(LOG_PREFIX, `idle 90초 + video 없음 (${elapsedSec}초) — 실패로 판단`);
            showToast('영상 생성 idle 90초 — 실패 판단', 'warn');
            return 'timeout';
          }
        }
      } else {
        idleSinceMs = null;
      }

      // 🔑 EARLY EXIT — 모든 강한 완성 신호가 있으면 MIN_WAIT 무시하고 즉시 반환:
      //    - 진행 신호 없음 + 비-blob assets.grok.com URL + duration > 0 + readyState >= 3 (Future)
      //    이 조건은 "비디오가 실제로 재생 준비 완료" 를 의미 → 더 기다릴 필요 없음.
      if (!stillGenerating) {
        const allVideos = document.querySelectorAll('video');
        for (const v of allVideos) {
          const rect = v.getBoundingClientRect();
          if (rect.width < 100 || rect.height < 60) continue;
          const src = v.src || v.currentSrc || '';
          // assets.grok.com 같은 영구 URL (blob: 제외) — 진짜 완성된 파일
          if (!src || src.startsWith('blob:')) continue;
          if (!/^https?:\/\//.test(src)) continue;
          if (!v.duration || v.duration <= 0 || isNaN(v.duration)) continue;
          if (v.readyState < 3) continue;  // FUTURE 이상 — 충분히 로드됨
          showToast(`영상 완성! (${elapsedSec}초, dur=${v.duration.toFixed(1)}s, 강한 신호)`, 'success');
          await delay(1500);
          return 'ready';
        }
      }

      // 일반 완성 판정 — 최소 대기 경과 후
      if (!stillGenerating && elapsed >= MIN_WAIT_MS) {
        const videoUrl = getVideoUrl();
        if (videoUrl) {
          const allVideos = document.querySelectorAll('video');
          let completedVideo = null;
          for (const v of allVideos) {
            const rect = v.getBoundingClientRect();
            if (rect.width < 100 || rect.height < 60) continue;
            if (!v.duration || v.duration <= 0 || isNaN(v.duration)) continue;
            if (v.readyState < 2) continue;
            completedVideo = v;
            break;
          }
          if (completedVideo) {
            showToast(`영상 완성! (${elapsedSec}초, dur=${completedVideo.duration.toFixed(1)}s)`, 'success');
            await delay(2000);
            return 'ready';
          }
        }
      }

      // 진행 상태 로그 (15초마다)
      if (elapsedSec > 0 && elapsedSec % 15 === 0) {
        const stat = stillGenerating ? '생성 중' : '대기';
        showToast(`영상 ${stat} (${elapsedSec}초 경과 / 최소 ${Math.round(MIN_WAIT_MS/1000)}초)`, 'info');
      }

      await delay(checkInterval);
    }

    // 타임아웃: 마지막으로 확인
    const lastChance = getVideoUrl();
    if (lastChance && !isVideoStillGenerating()) {
      showToast('타임아웃 직전 영상 발견!', 'warn');
      return 'ready';
    }
    return 'timeout';
  }

  // ─── 480p → 720p Upscale (... 메뉴 → 동영상 업스케일) ───
  // 사용자 정책 (2026-06-07): 업스케일 자체는 ~30-50초에 끝나므로 timeout 60초로 충분.
  // 또한 720p 로 만들어진 영상은 메뉴에 "업스케일" 항목 자체가 없으므로 — 그 경우 'already-hd' 반환.
  // 결과 페이지 구조: 비디오 오른쪽에 세로 아이콘 버튼들, 맨 아래가 "..." 버튼
  // "..." 클릭 → 팝업 메뉴: 좋아요 / 싫어요 / 동영상 업스케일
  // 🛡️ MangoAuto 자체 UI(디버그 토스트 등) 를 페이지 요소로 오인하지 않도록 판별.
  //    사고 사례(2026-07-30): 토스트 "[MangoAuto] Step 10: 업스케일 시도..." 가
  //    업스케일 메뉴 항목 전체검색(방법 3)에 매칭돼 자기 토스트를 클릭했다.
  function isOwnUiEl(el) {
    try {
      if (!el || !el.closest) return false;
      if (el.closest('#mangoauto-debug, [data-mangoauto]')) return true;
      return (el.textContent || '').trim().startsWith('[MangoAuto]');
    } catch (_) { return false; }
  }

  /**
   * 잘못 클릭해서 열린 오버레이(라이트박스/모달/메뉴)를 닫는다.
   * 🚨 2026-08-09: 리뉴얼 UI 에서 "Expand video" 를 오클릭해 전체화면 모달이 열린 채
   *    남으면 다음 작업의 에디터/전송 버튼 탐색이 전부 실패해 큐가 멈췄다.
   */
  async function closeStrayOverlay() {
    // ⛔️ Escape 키는 절대 쓰지 않는다 (2026-08-09 사고):
    //    1) document 에 dispatch 하면 그록 핸들러가 e.target.closest() 를 호출하다
    //       "t.closest is not a function" 로 죽는다 (document 에는 closest 가 없음).
    //    2) 그록 post 페이지에서 ESC = 뒤로가기. 결과 페이지에서 눌리면 history 를 거슬러
    //       예전 post 로 이동해버려, 작업이 완료 신호를 못 보내고 통째로 재시도된다.
    //    → 진짜 모달이 열려 있을 때, 그 모달 안의 닫기 버튼만 클릭한다.
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) return;
    const closeBtn = dialog.querySelector(
      'button[aria-label*="close" i], button[aria-label*="닫기"], button[aria-label*="Dismiss" i]'
    );
    if (closeBtn) {
      console.log(LOG_PREFIX, '열린 모달 닫기 버튼 클릭');
      try { closeBtn.click(); } catch (_) {}
      await delay(400);
      return;
    }
    console.warn(LOG_PREFIX, '모달이 열려있으나 닫기 버튼 없음 — 건드리지 않고 진행');
  }

  async function tryUpscaleVideo(timeout = 60000) {  // 5분 → 1분 (실제 업스케일 ~30-50초)
    const upscaleKeywords = ['업스케일', 'upscale'];
    // 🔒 업스케일 도중 다른 post 로 페이지가 이동했는지 감시하기 위한 기준 URL.
    const _upscaleStartUrl = location.href;
    const _navChanged = () => {
      if (location.href === _upscaleStartUrl) return false;
      console.error(LOG_PREFIX, `업스케일 중단 — 페이지가 다른 post 로 이동: ${location.href}`);
      showToast('업스케일 중단 (페이지 이동 감지) — 원본 영상 유지', 'warn');
      return true;
    };

    // Step 1: 비디오 요소 등장 대기 (페이지 전환 후 DOM에 video 태그 로드 시간 필요)
    // 새 UI 는 결과 페이지 라우팅 후 video 태그 마운트까지 2~10초 걸림.
    let video = null;
    const _videoWaitStart = Date.now();
    const _videoWaitMax = 20000;  // 최대 20초 대기
    while (Date.now() - _videoWaitStart < _videoWaitMax && !video) {
      const allVids = document.querySelectorAll('video');
      for (const v of allVids) {
        const rect = v.getBoundingClientRect();
        if (rect.width > 50 && rect.height > 30) {
          video = v;
          break;
        }
      }
      if (!video) {
        // 보이는 거 없으면 일단 첫 video 태그라도
        if (allVids.length > 0 && Date.now() - _videoWaitStart > 5000) {
          video = allVids[0];
          break;
        }
        await delay(800);
      }
    }

    const allVideos = document.querySelectorAll('video');
    let moreBtn = null;

    if (!video) {
      console.warn(LOG_PREFIX, `업스케일: 비디오 요소 없음 (${Math.round((Date.now()-_videoWaitStart)/1000)}초 대기 후)`);
      showToast('업스케일 실패: 비디오 요소 없음', 'warn');
      return false;
    }
    console.log(LOG_PREFIX, `업스케일 대상 비디오: ${video.src?.substring(0, 60)}, 총 ${allVideos.length}개`);

    // 🔑 비디오 위로 호버 트리거 — video 태그 자체에만 (부모 dispatch 제거: 페이지 이동 위험)
    try {
      video.scrollIntoView({ behavior: 'instant', block: 'center' });
      await delay(150);
      const vRect = video.getBoundingClientRect();
      const cx = vRect.left + vRect.width / 2;
      const cy = vRect.top + vRect.height / 2;
      // video 태그에만 호버 (부모 chain 까지 dispatch 하면 잘못된 핸들러 트리거 가능)
      video.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: cx, clientY: cy }));
      video.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, clientX: cx, clientY: cy }));
      video.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: cx, clientY: cy }));
      await delay(300);
    } catch (_) {}

    // 비디오 부모를 올라가며 "..." 버튼 찾기
    // 비디오 플레이어 컨트롤(음소거/재생/전체화면)과 구별해야 함. 다국어(KO/EN/TH/VI).
    const videoControlLabels = [
      // EN
      'mute', 'unmute', 'volume', 'sound', 'play', 'pause', 'fullscreen', 'full screen',
      // 🚨 2026-08-09 리뉴얼: 영상 옆에 "Expand video" (확대/라이트박스) 버튼이 생겼다.
      //    이게 폴백 후보로 잡혀 클릭되면 전체화면 모달이 열리고 이후 모든 단계가 깨진다.
      'expand', 'collapse', 'enlarge', 'zoom', 'minimize', 'maximize',
      'picture in picture', 'picture-in-picture', 'pip',
      'seek', 'speed', 'caption', 'subtitle', 'replay', 'restart', 'settings',
      // 💸 "프레임에서 연장 / Extend from frame" — 누르면 새 영상이 생성돼 크레딧이 나간다. 절대 클릭 금지.
      'extend', 'continue video',
      // KO
      '음소거', '재생', '일시정지', '전체화면', '볼륨', '해제',
      '확대', '축소', '크게', '전체 화면', '자막', '설정', '다시 재생', '연장',
      // TH
      'ปิดเสียง', 'เปิดเสียง', 'ระดับเสียง', 'เล่น', 'หยุดชั่วคราว', 'เต็มจอ',
      // VI
      'tắt tiếng', 'bật tiếng', 'âm lượng', 'phát', 'tạm dừng', 'toàn màn hình',
    ];

    function isVideoControlBtn(btn) {
      const ariaLabel = (btn.getAttribute('aria-label') || '').toLowerCase();
      const textContent = (btn.textContent || '').trim().toLowerCase();
      if (videoControlLabels.some(l => ariaLabel.includes(l) || textContent.includes(l))) return true;
      // 시간 표시 "0:02 / 0:10" / 퍼센트 "79%" 도 컨트롤로 간주
      if (/\d+:\d+\s*\/\s*\d+:\d+/.test(textContent)) return true;
      if (/^\d+%$/.test(textContent)) return true;
      const parent = btn.closest('video, [class*="player-control" i], [class*="video-control" i]');
      if (parent) return true;
      return false;
    }

    function isThreeDotsBtn(btn) {
      // aria-label / title 기반 (다국어)
      const ariaLabel = (btn.getAttribute('aria-label') || '').toLowerCase();
      const title = (btn.getAttribute('title') || '').toLowerCase();
      // 🚫 BLACKLIST — 비슷한 SVG 패턴 (작은 사각 + viewBox 24 + 2~4 shapes) 을 가진
      //    다른 액션 버튼들 (공유/좋아요/다운로드/팔로우/X/북마크 등) 을 명시적 제외.
      //    이전 버그: "공유 링크 만들기" 가 SVG 휴리스틱 폴백 (lines 2567-2574) 에 걸려 ... 로 잘못 인식.
      const excludeKeys = [
        'share', 'copy', 'like', 'download', 'upload', 'follow', 'unfollow',
        'comment', 'reply', 'retweet', 'repost', 'bookmark', 'pin', 'save',
        'twitter', 'x ', 'post to x',
        '공유', '복사', '좋아요', '다운로드', '업로드', '팔로우', '댓글',
        '북마크', '저장', '게시', '내보내기',
        '공유 링크', 'share link', '링크 복사',
        // 태국어/베트남어 같은 액션
        'แชร์', 'คัดลอก', 'ดาวน์โหลด', 'ถูกใจ',
        'chia sẻ', 'sao chép', 'tải xuống', 'thích',
      ];
      if (excludeKeys.some(k => ariaLabel.includes(k) || title.includes(k))) return false;
      const moreKeys = [
        'more', 'options', 'additional', 'menu',
        '더보기', '옵션', '추가', '메뉴',
        'เพิ่มเติม', 'ตัวเลือก', 'เมนู',
        'thêm', 'xem thêm', 'tùy chọn', 'tuỳ chọn',
      ];
      if (moreKeys.some(k => ariaLabel.includes(k) || title.includes(k))) return true;
      // data-testid / id / class 기반 (2026-07-30 새 UI — aria-label 이 비어있는 케이스)
      const testId = (btn.getAttribute('data-testid') || btn.id || '').toLowerCase();
      if (/(^|[-_])(more|menu|options?|ellipsis|overflow|kebab)([-_]|$)/.test(testId)) return true;
      // 라벨 자체가 점 문자인 케이스
      if (['...', '⋯', '⋮', '…'].includes((ariaLabel || title).trim())) return true;
      // SVG에 circle 3개 (점 세 개 패턴)
      const svg = btn.querySelector('svg');
      if (svg) {
        const circles = svg.querySelectorAll('circle');
        if (circles.length === 3) return true;
        // SVG 텍스트 (...) 패턴
        const svgText = (svg.textContent || '').trim();
        if (svgText === '...' || svgText === '⋯' || svgText === '⋮') return true;
        // SVG path 3개 (각 점이 path 일 때) + 작은 정사각형 버튼
        const paths = svg.querySelectorAll('path, rect');
        const rect = btn.getBoundingClientRect();
        const squareish = Math.abs(rect.width - rect.height) < 8 && rect.width >= 20 && rect.width <= 56;
        if (paths.length === 3 && squareish) return true;
        // viewBox 24x24 + 작은 사각 버튼 + 빈 텍스트 + 비디오 컨트롤 아님 → 점 3개 메뉴 가능성 높음
        const viewBox = svg.getAttribute('viewBox') || '';
        if (squareish && (viewBox === '0 0 24 24' || viewBox === '0 0 20 20' || viewBox === '0 0 16 16')) {
          const noText = (btn.textContent || '').trim().length === 0;
          if (noText) {
            // ellipse / horizontal-dots SVG 일 가능성 — 마지막 확인: 모든 도형이 horizontal 한 줄에 배치?
            const shapes = svg.querySelectorAll('circle, rect, ellipse');
            if (shapes.length >= 2 && shapes.length <= 4) return true;
          }
        }
      }
      return false;
    }

    // 🔑 위치 기반 필터 — 영상 근처 (오른쪽 사이드 / 위 오버레이) 버튼만 후보로.
    //    페이지 전체의 다른 점세개 (사이드바·헤더·프로젝트 메뉴) 매치 방지.
    const vRect = video.getBoundingClientRect();
    function isNearVideo(btn) {
      const r = btn.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      // 영상 오른쪽 사이드 (right edge ~ +200px, 수직으로 영상과 겹침)
      const nearRightSide = r.left >= vRect.right - 10 && r.left <= vRect.right + 200
                          && r.top < vRect.bottom + 40 && r.bottom > vRect.top - 40;
      // 영상 위 오버레이 (영상 bbox 안)
      const insideVideo = r.left >= vRect.left - 10 && r.right <= vRect.right + 10
                       && r.top >= vRect.top - 10 && r.bottom <= vRect.bottom + 10;
      // 영상 바로 아래 (좁은 화면) — 영상 하단 ~ +120px, 수평으로 영상과 겹침
      const justBelow = r.top >= vRect.bottom - 10 && r.top <= vRect.bottom + 120
                     && r.left < vRect.right + 40 && r.right > vRect.left - 40;
      return nearRightSide || insideVideo || justBelow;
    }

    // 1차: depth 0~6 까지만 (페이지 전역 X) — isThreeDotsBtn + 위치 가까운 것
    let container = video.parentElement;
    for (let depth = 0; depth < 6 && container; depth++) {
      const btns = Array.from(container.querySelectorAll('button'));
      // isThreeDotsBtn + 위치 필터 둘 다 통과
      const dotBtn = btns.find(b => isThreeDotsBtn(b) && isNearVideo(b) && !isVideoControlBtn(b));
      if (dotBtn) {
        moreBtn = dotBtn;
        const r = dotBtn.getBoundingClientRect();
        console.log(LOG_PREFIX, `"..." 버튼 발견 (depth=${depth}, x=${Math.round(r.left)}, y=${Math.round(r.top)}): aria="${moreBtn.getAttribute('aria-label') || 'N/A'}"`);
        break;
      }
      container = container.parentElement;
    }

    function isBlacklistedIcon(b) {
      const al = (b.getAttribute('aria-label') || '').toLowerCase();
      const tt = (b.getAttribute('title') || '').toLowerCase();
      const blackKeys = [
        'share', 'copy', 'like', 'dislike', 'download', 'upload', 'follow', 'unfollow',
        'comment', 'reply', 'bookmark', 'pin', 'save', 'twitter', 'post to x',
        'upvote', 'downvote', 'thumbs', 'favorite', 'report', 'delete', 'regenerate', 'extend',
        '공유', '복사', '좋아요', '싫어요', '다운로드', '업로드', '팔로우', '북마크', '저장', '링크 복사',
        '신고', '삭제', '연장', '재생성', '프리셋',
      ];
      return blackKeys.some(k => al.includes(k) || tt.includes(k));
    }

    // ── 2차: 액션 바 앵커 방식 (2026-08-09 리뉴얼 대응) ──
    //
    // 리뉴얼된 post 페이지는 ⋯ 가 **영상 옆이 아니라 오른쪽 패널 최하단 액션 줄**로 옮겼다.
    //   [👍 👎]        [♡ 𝕏 ⬇ ⋯]   ← 영상보다 한참 아래(y≈950), 오른쪽 끝
    // 그래서 "영상 근처" 조건으로는 영영 못 찾는다 (로그: 근처 버튼 = Expand/일시정지/음소거/연장 뿐).
    // → 확실히 아는 버튼(다운로드/공유/좋아요)을 앵커로 그 '줄'을 찾고,
    //   같은 줄에서 블랙리스트에 안 걸리는 가장 오른쪽 아이콘 버튼 = ⋯ 로 본다.
    function findActionBarMoreBtn() {
      const ANCHOR = /download|다운로드|share|공유|like|좋아요|post to x|repost/i;
      const anchors = Array.from(document.querySelectorAll('button')).filter(b => {
        const s = ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).trim();
        if (!ANCHOR.test(s)) return false;
        if (b.closest('[data-variant="sidebar"], aside, nav, header')) return false;
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      for (const anchor of anchors) {
        const aTop = anchor.getBoundingClientRect().top;
        let row = anchor.parentElement;
        for (let d = 0; d < 3 && row; d++, row = row.parentElement) {
          // 앵커와 같은 가로줄에 있는 보이는 버튼들
          const sibs = Array.from(row.querySelectorAll('button')).filter(b => {
            const r = b.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return false;
            return Math.abs(r.top - aTop) <= 20;
          });
          if (sibs.length < 3) continue;   // 액션 줄은 보통 아이콘 4개 이상
          const cands = sibs.filter(b =>
            !isBlacklistedIcon(b) && !isVideoControlBtn(b) && !isOwnUiEl(b) &&
            (b.textContent || '').trim().length <= 2 && !b.closest('a[href]')
          );
          if (!cands.length) continue;
          cands.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
          const picked = cands[cands.length - 1];   // 줄의 가장 오른쪽 = ⋯
          const pr = picked.getBoundingClientRect();
          console.log(LOG_PREFIX, `액션바 앵커로 ⋯ 후보 발견 (앵커="${anchor.getAttribute('aria-label') || (anchor.textContent || '').trim()}", 줄 버튼 ${sibs.length}개): aria="${picked.getAttribute('aria-label') || ''}" @${Math.round(pr.left)},${Math.round(pr.top)}`);
          return picked;
        }
      }
      return null;
    }
    if (!moreBtn) moreBtn = findActionBarMoreBtn();

    // 3차 폴백: depth 0~6, 위치 가까운 버튼 중 BLACKLIST 제외 후 가장 아래 (= 구 UI 사이드 패널 ⋯)
    if (!moreBtn) {
      console.log(LOG_PREFIX, 'isThreeDotsBtn 매칭 실패 — 위치기반 폴백 검색...');
      container = video.parentElement;
      for (let depth = 0; depth < 6 && container; depth++) {
        const btns = Array.from(container.querySelectorAll('button'));
        // 영상 근처 + 비디오 컨트롤 아님 + BLACKLIST 제외 + 아이콘 버튼 (텍스트 짧음)
        const nearIconBtns = btns.filter(b => {
          if (!isNearVideo(b)) return false;
          if (isVideoControlBtn(b)) return false;
          if (isBlacklistedIcon(b)) return false;  // 공유/좋아요/다운로드 등 제외
          if (isOwnUiEl(b)) return false;          // MangoAuto 자체 오버레이 제외
          const t = (b.textContent || '').trim();
          if (t.length > 6) return false;
          if (b.querySelector('textarea, input')) return false;
          // 🚨 2026-07-30: 새 UI 에서 '게시물 카드' 버튼이 폴백에 걸려 클릭 → 다른 post 로 페이지 이동,
          //    그 결과 이전에 만든 영상 URL 을 받아오는 사고가 있었다. 카드류를 구조적으로 배제한다.
          if (b.tagName === 'A' || b.hasAttribute('href') || b.closest('a[href]')) return false;  // 링크 = 이동
          if (b.querySelector('video, img, canvas, picture')) return false;                       // 카드 썸네일
          const al = (b.getAttribute('aria-label') || '').trim();
          if (al.length > 24) return false;   // 카드 aria-label = 프롬프트 전문 (⋯ 은 '더보기' 수준의 짧은 라벨)
          const rb = b.getBoundingClientRect();
          const squareish = Math.abs(rb.width - rb.height) < 10 && rb.width >= 16 && rb.width <= 64;
          if (!squareish) return false;       // ⋯ 는 작은 정사각 아이콘 버튼
          return true;
        });
        if (nearIconBtns.length >= 1) {
          // BLACKLIST 제외 후 마지막 y-좌표 = ⋯ (사이드 패널 최하단)
          nearIconBtns.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
          moreBtn = nearIconBtns[nearIconBtns.length - 1];
          const btnTexts = nearIconBtns.map(b => {
            const label = b.getAttribute('aria-label') || (b.textContent || '').trim().substring(0, 10);
            return `"${label}"`;
          }).join(', ');
          console.log(LOG_PREFIX, `폴백: 영상 근처 BLACKLIST 제외 ${nearIconBtns.length}개 후보 (depth=${depth}): [${btnTexts}] → 최하단 선택`);
          break;
        }
        container = container.parentElement;
      }
    }

    // 못 찾으면 디버그
    // ⚠️ trial&verify 자동 폴백 비활성화 (2026-05-27 — 페이지 이동 위험).
    //   그록 UI 의 정확한 점세개 aria-label / SVG 패턴 파악 전까지 보수적 운영.
    //   업스케일 못 찾으면 480p 로 진행 (안전).
    const TRIAL_VERIFY_ENABLED = false;
    if (!moreBtn && TRIAL_VERIFY_ENABLED) {
      console.log(LOG_PREFIX, '점세개 패턴 매치 실패 — trial&verify: 영상 근처 아이콘 차례 클릭');
      const candidates = [];
      let cc = video.parentElement;
      for (let depth = 0; depth < 6 && cc; depth++) {
        for (const b of cc.querySelectorAll('button')) {
          if (candidates.includes(b)) continue;
          if (!isNearVideo(b)) continue;
          if (isVideoControlBtn(b)) continue;
          const t = (b.textContent || '').trim();
          if (t.length > 6) continue;
          if (b.querySelector('textarea, input, video')) continue;
          // 명백한 다른 액션(다운로드/공유/좋아요/X공유) 사전 제외
          const aria = (b.getAttribute('aria-label') || '').toLowerCase();
          if (/download|share|like|favorite|좋아요|공유|다운로드|x\.com|twitter|post on x|favorite|back|navigate|home|profile/i.test(aria)) continue;
          // <a> 태그를 감싸는 버튼은 페이지 이동 가능성 — 제외
          if (b.closest('a[href]')) continue;
          candidates.push(b);
        }
        cc = cc.parentElement;
      }
      candidates.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      console.log(LOG_PREFIX, `trial 후보 ${candidates.length}개 — URL 변경 안전망 + 차례 클릭`);

      const urlBeforeAll = window.location.href;
      for (const cand of candidates) {
        const urlBefore = window.location.href;
        cand.scrollIntoView({ behavior: 'instant', block: 'center' });
        await delay(100);
        cand.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        cand.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        cand.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        // URL 변경 빠른 감지 (50ms·150ms·400ms 체크)
        let urlChanged = false;
        for (const wait of [50, 100, 250]) {
          await delay(wait);
          if (window.location.href !== urlBefore) {
            urlChanged = true;
            break;
          }
        }
        if (urlChanged) {
          console.warn(LOG_PREFIX, `⚠️ trial click → URL 변경 (${window.location.href.substring(0, 80)}) — history.back() 으로 복귀`);
          try { window.history.back(); } catch (_) {}
          await delay(800);
          // 원래 URL 복귀 확인
          if (window.location.href !== urlBeforeAll) {
            console.warn(LOG_PREFIX, '복귀 실패 — trial 중단');
            break;
          }
          continue;  // 다음 후보 시도
        }
        // URL 안 바뀜 — 메뉴 검사
        await delay(450);
        const menuItems = document.querySelectorAll('[role="menuitem"], [role="menu"] button, [data-radix-popper-content-wrapper] button, [data-radix-popper-content-wrapper] [role="menuitem"]');
        let foundUpscale = false;
        for (const mi of menuItems) {
          const mt = (mi.textContent || '').trim().toLowerCase();
          if (mt.length < 30 && (mt.includes('업스케일') || mt.includes('upscale'))) {
            foundUpscale = true;
            break;
          }
        }
        if (foundUpscale) {
          moreBtn = cand;
          console.log(LOG_PREFIX, `✓ trial&verify 성공 — 점세개 발견: aria="${cand.getAttribute('aria-label') || ''}"`);
          // 메뉴 닫고 정상 menuAttempt 루프로
          document.body.click();
          await delay(400);
          break;
        } else {
          // 메뉴 닫기
          document.body.click();
          await delay(250);
        }
      }
    }

    if (!moreBtn) {
      console.warn(LOG_PREFIX, '=== UPSCALE: 비디오 근처 "..." 버튼 못 찾음 (모든 폴백 실패) ===');
      // 비디오 주변 버튼들 상세 로그
      let dbgContainer = video.parentElement;
      for (let d = 0; d < 6 && dbgContainer; d++) {
        const btns = dbgContainer.querySelectorAll('button');
        if (btns.length > 0) {
          console.log(LOG_PREFIX, `  depth=${d}: 버튼 ${btns.length}개`);
          btns.forEach((b, i) => {
            const t = (b.textContent || '').trim().substring(0, 30);
            const aria = b.getAttribute('aria-label') || '';
            const r = b.getBoundingClientRect();
            const near = isNearVideo(b);
            console.log(LOG_PREFIX, `    [${i}] "${t}" aria="${aria}" rect=${Math.round(r.width)}×${Math.round(r.height)}@${Math.round(r.left)},${Math.round(r.top)} near=${near}`);
          });
        }
        dbgContainer = dbgContainer.parentElement;
      }
      showToast('업스케일 실패: "..." 버튼 못 찾음', 'warn');
      await closeStrayOverlay();
      return false;
    }

    // Step 2: "..." 메뉴 열기 전에 비디오 일시정지 (컨트롤 오버레이 방지)
    if (video && !video.paused) {
      video.pause();
      console.log(LOG_PREFIX, '비디오 일시정지 (컨트롤 오버레이 방지)');
      await delay(300);
    }
    // 비디오 영역 밖으로 마우스 이동하여 컨트롤 숨기기
    document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 0, clientY: 0 }));
    await delay(300);

    let upscaleItem = null;

    for (let menuAttempt = 1; menuAttempt <= 3 && !upscaleItem; menuAttempt++) {
      if (_navChanged()) return false;
      console.log(LOG_PREFIX, `"..." 메뉴 열기 시도 ${menuAttempt}/3...`);
      if (menuAttempt === 1) {
        showToast('"..." 메뉴 열기...', 'info');
        // scrollIntoView 후 직접 클릭 이벤트 발생 (겹친 요소 무시)
        moreBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
        await delay(200);
        moreBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        moreBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        moreBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      } else {
        // 재시도: 잘못 열린 오버레이(라이트박스 등) 부터 ESC 로 정리 후 다른 클릭 방식 시도
        await closeStrayOverlay();
        document.body.click(); // 기존 메뉴 닫기
        await delay(500);
        if (menuAttempt === 2) {
          // .click() 직접 호출
          moreBtn.click();
        } else {
          // focus + Enter 키
          moreBtn.focus();
          await delay(100);
          moreBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
          moreBtn.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
        }
      }
      await delay(1200);

      // Step 3: "동영상 업스케일" 메뉴 항목 찾기
      //
      // 🔑 STRATEGY: 정확한 LEAF 매치 우선.
      //    이전 버그: "기능연장업스케일" (메뉴 container 의 합쳐진 textContent) 가
      //    text.includes('업스케일') 에 걸려 잘못된 부모 div 를 잡음.
      //
      //    fix: textContent 가 "키워드만 (icon/공백 정도 허용) 들어있는" 짧은 요소만 인정.
      //    예: "업스케일" (4자), "📐 업스케일" (6자), "동영상 업스케일" (8자) ← OK
      //         "기능연장업스케일" (9자) ← 다른 항목 텍스트 섞임 → REJECT.

      function isCleanLeafMatch(el, keywords) {
        const own = (el.textContent || '').trim();
        if (own.length === 0) return null;
        const lower = own.toLowerCase();
        // 키워드 매치 확인
        let kwMatched = null;
        for (const kw of keywords) {
          if (lower.includes(kw)) { kwMatched = kw; break; }
        }
        if (!kwMatched) return null;
        // 🚫 다른 메뉴 항목 텍스트와 합쳐진 컨테이너 거부:
        //    own 에서 키워드 제거 + 공백/특수문자 제거 → 남는 의미있는 문자열 (한글/영문) 길이 체크.
        //    "기능연장업스케일" - "업스케일" = "기능연장" (4자 한글) → REJECT.
        //    "📐 업스케일"    - "업스케일" = "📐 " → 정리 후 빈 문자열 → OK.
        //    "동영상 업스케일" - "업스케일" = "동영상 " → "동영상" 3자 → OK (앞 prefix 허용).
        let remaining = own;
        // case-sensitive replace (한글) 와 case-insensitive replace (영문) 둘 다 처리
        if (/[a-z]/i.test(kwMatched)) {
          remaining = remaining.replace(new RegExp(kwMatched, 'gi'), '');
        } else {
          remaining = remaining.split(kwMatched).join('');
        }
        // 이모지 / 특수문자 / 공백 제거 후 의미있는 문자만 남기기
        const meaningful = remaining
          .replace(/\s+/g, '')  // 공백류 (모든 unicode whitespace)
          .replace(/[​-\u200F\u202A-\u202E⁠-⁯]/g, '')  // zero-width / bidi 제어
          .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, '')  // 이모지
          .replace(/[•·▶◆◇■□●○★☆▲▽→←↑↓⌘⌥⌃≡⋯…]/g, '');  // 흔한 메뉴 deco
        // 🔑 LEAF 여부 + meaningful 길이 조합:
        //   A. children 없음 → leaf (text 노드만) — 통과
        //   B. meaningful 길이 0 → icon+키워드만 — 통과
        //   C. children 있고 meaningful > 0 → container (다른 항목 포함) — REJECT
        // 예) 업스케일 (children=0) → A ✅
        //     📐 업스케일 (children=1, mean=0) → B ✅
        //     동영상 업스케일 (children=0) → A ✅
        //     기능연장업스케일 (children=3+, mean="기능연장" 4자) → C ❌
        const childCount = el.children ? el.children.length : 0;
        if (childCount === 0) return kwMatched;        // A: leaf
        if (meaningful.length === 0) return kwMatched; // B: 키워드+icon만
        return null;                                    // C: container REJECT
      }

      const menuSelectors = [
        '[role="menu"]',
        '[role="listbox"]',
        '[data-radix-popper-content-wrapper]',
        '[class*="popover" i]:not([class*="sidebar" i])',
        '[class*="dropdown" i]:not([class*="sidebar" i])'
      ];
      for (const sel of menuSelectors) {
        if (upscaleItem) break;
        const menus = document.querySelectorAll(sel);
        for (const menu of menus) {
          if (menu.closest('[data-variant="sidebar"]')) continue;
          const ds = menu.closest('[data-side]');
          if (ds) {
            const side = (ds.getAttribute('data-side') || '').toLowerCase();
            if (side === 'left' || side === 'right') continue;
          }
          // 🔑 menuitem 우선, 그 다음 button/option/role=button. 일반 div/span 은 안 씀
          //    (일반 div 는 container 잡아 textContent 가 합쳐짐).
          const itemSelectors = [
            '[role="menuitem"]',
            'button',
            '[role="option"]',
            'div[role="button"]',
            'li',
            'a',
          ];
          for (const itemSel of itemSelectors) {
            if (upscaleItem) break;
            const items = menu.querySelectorAll(itemSel);
            for (const el of items) {
              const kw = isCleanLeafMatch(el, upscaleKeywords);
              if (kw) {
                upscaleItem = el;
                const txt = (el.textContent || '').trim();
                console.log(LOG_PREFIX, `업스케일 항목 발견 (selector="${itemSel}"): "${txt.substring(0, 30)}" (${el.tagName})`);
                break;
              }
            }
          }
        }
      }

      // 방법 2 (폴백 1): 전체에서 [role="menuitem"] — 메뉴 selector 가 매치 안 됐을 경우
      if (!upscaleItem) {
        const menuItems = document.querySelectorAll('[role="menuitem"]');
        for (const el of menuItems) {
          const kw = isCleanLeafMatch(el, upscaleKeywords);
          if (kw) {
            upscaleItem = el;
            const txt = (el.textContent || '').trim();
            console.log(LOG_PREFIX, `업스케일 항목 발견 (menuitem 폴백): "${txt.substring(0, 30)}"`);
            break;
          }
        }
      }

      // 방법 3 (폴백 2): 화면 어디든 LEAF 매치. 자식 노드 X, 텍스트 깨끗한 요소만.
      if (!upscaleItem) {
        const allEls = document.querySelectorAll('button, [role="menuitem"], [role="option"], [role="button"], li, a, span, div');
        for (const el of allEls) {
          // 자식 element 가 많으면 container 일 가능성 — 건너뜀
          if (el.children.length > 2) continue;
          const kw = isCleanLeafMatch(el, upscaleKeywords);
          if (!kw) continue;
          // 보이는 요소만
          const r = el.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) continue;
          const cs = window.getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
          if (el.closest('[data-variant="sidebar"], aside')) continue;
          if (isOwnUiEl(el)) continue;   // MangoAuto 자체 토스트 자기매칭 차단
          upscaleItem = el;
          const txt = (el.textContent || '').trim();
          console.log(LOG_PREFIX, `업스케일 항목 발견 (전체 LEAF 폴백): "${txt}" (${el.tagName})`);
          break;
        }
      }

      if (!upscaleItem && menuAttempt < 3) {
        console.log(LOG_PREFIX, `메뉴 열기 실패 (시도 ${menuAttempt}) — 재시도...`);
      }
    }

    if (!upscaleItem) {
      console.warn(LOG_PREFIX, '=== 업스케일 메뉴 항목 못 찾음 (3회 시도 후) ===');
      const popups = document.querySelectorAll(
        '[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], div[class*="popover"], div[class*="dropdown"], div[class*="tooltip"]'
      );

      // 🔑 menu open 여부 + 다른 메뉴 항목 존재 여부로 판단:
      //   - menu 자체가 안 열린 경우: 팝업/메뉴 요소 0개 → "..." 클릭 실패 → 실패 반환
      //   - menu 는 열렸는데 "업스케일" 만 없는 경우: 다른 항목 (연장/문제 신고/비디오 삭제 등) 존재
      //     → 그록이 이미 720p (HD) 로 생성 → 업스케일 불필요 → 'already-hd' 로 성공 처리
      let menuItemsFound = 0;
      const knownOtherItems = ['연장', 'extend', '문제 신고', 'report', '비디오 삭제', 'delete', 'normal', 'normal'];
      let hasKnownItems = false;
      if (popups.length > 0) {
        popups.forEach((popup, pi) => {
          console.log(LOG_PREFIX, `  popup[${pi}]: ${popup.tagName}.${(popup.className || '').substring(0, 30)}`);
          popup.querySelectorAll('*').forEach((el, ei) => {
            const t = (el.textContent || '').trim();
            if (t && t.length < 40 && el.children.length === 0) {
              console.log(LOG_PREFIX, `    [${ei}] ${el.tagName}: "${t}"`);
              menuItemsFound++;
              const tl = t.toLowerCase();
              for (const k of knownOtherItems) {
                if (tl.includes(k)) { hasKnownItems = true; break; }
              }
            }
          });
        });
      } else {
        console.log(LOG_PREFIX, '  팝업/메뉴 요소도 없음 — "..." 클릭이 안 먹힌듯');
      }
      document.body.click();
      await delay(300);

      // 메뉴는 열렸는데 업스케일만 없음 → 이미 HD → 'already-hd' 신호 (성공)
      if (hasKnownItems && menuItemsFound >= 2) {
        console.log(LOG_PREFIX, `메뉴 열림 + 다른 항목 ${menuItemsFound}개 발견 / "업스케일" 없음 → 이미 720p HD 추정 → 업스케일 스킵`);
        showToast('업스케일 불필요 — 이미 HD (720p) 완성', 'success');
        return 'already-hd';  // 호출자가 truthy 로 처리해 성공 분기 탐
      }

      showToast('업스케일 실패: 메뉴 항목 못 찾음', 'warn');
      await closeStrayOverlay();
      return false;
    }

    // Step 4: 업스케일 클릭
    // 🔑 found 요소가 span/icon 일 수 있어 — 실제 onClick 등록된 clickable 부모로 escalate.
    //    "📐 업스케일" 같은 구조에서 안쪽 span 만 클릭하면 React handler 안 터짐.
    function resolveClickable(el) {
      if (!el) return null;
      let cur = el;
      // 최대 5단계 위로 — clickable container 후보 찾기
      for (let i = 0; i < 5 && cur; i++) {
        const tag = cur.tagName;
        if (tag === 'BUTTON' || tag === 'A') return cur;
        const role = cur.getAttribute && cur.getAttribute('role');
        if (role === 'menuitem' || role === 'button' || role === 'option') return cur;
        // onclick 핸들러 있으면 (정적 속성만 — React listener 는 못 봄)
        if (cur.onclick) return cur;
        // cursor: pointer 면 클릭 가능 추정
        try {
          const cs = window.getComputedStyle(cur);
          if (cs.cursor === 'pointer') return cur;
        } catch (_) {}
        cur = cur.parentElement;
      }
      return el;  // 못 찾으면 원본
    }
    if (_navChanged()) return false;
    const clickTarget = resolveClickable(upscaleItem);
    if (clickTarget !== upscaleItem) {
      console.log(LOG_PREFIX, `업스케일 클릭 대상 변경: ${upscaleItem.tagName} → ${clickTarget.tagName} (role=${clickTarget.getAttribute('role') || '-'})`);
    }
    console.log(LOG_PREFIX, 'Clicking upscale menu item...');
    showToast('업스케일 시작...', 'info');
    // 🛡️ React menuitem 은 isTrusted 이벤트만 받기도 함 — native .click() 우선 시도.
    //    .click() 실패 시 simulateClick 풀 시퀀스 폴백.
    try {
      clickTarget.scrollIntoView({ behavior: 'instant', block: 'center' });
    } catch (_) {}
    try { clickTarget.focus({ preventScroll: true }); } catch (_) {}
    let nativeClickWorked = false;
    try {
      clickTarget.click();
      nativeClickWorked = true;
      console.log(LOG_PREFIX, 'Native .click() 호출 완료');
    } catch (e) {
      console.warn(LOG_PREFIX, 'Native .click() 실패:', e && e.message);
    }
    // 메뉴가 닫혔는지 짧게 체크 (메뉴 닫힘 = 클릭 먹힘 신호)
    await delay(400);
    const menuStillOpen = document.querySelector('[role="menu"], [data-radix-popper-content-wrapper]');
    if (menuStillOpen) {
      console.log(LOG_PREFIX, '메뉴 아직 열려있음 — simulateClick 폴백 시도');
      MangoDom.simulateClick(clickTarget);
    }
    await delay(2600);

    // Step 5: HD 비디오 대기 (_hd.mp4 또는 새 비디오 URL)
    const start = Date.now();
    const checkInterval = 3000;
    const beforeUrls = new Set();
    document.querySelectorAll('video[src]').forEach(v => {
      if (v.src && v.src.startsWith('http')) beforeUrls.add(v.src);
    });
    document.querySelectorAll('video').forEach(v => {
      if (v.currentSrc && v.currentSrc.startsWith('http')) beforeUrls.add(v.currentSrc);
    });

    while (Date.now() - start < timeout) {
      checkStopped();

      // HD URL 감지
      const hdUrl = getVideoUrl();
      if (hdUrl && hdUrl.includes('_hd')) {
        console.log(LOG_PREFIX, 'Upscaled (HD) video ready:', hdUrl.substring(0, 60));
        showToast('업스케일 완료!', 'success');
        return true;
      }

      // 새 비디오 URL 감지 (HD 태그 없어도 URL이 바뀌면 업스케일된 것)
      const allVideos = document.querySelectorAll('video');
      for (const v of allVideos) {
        const src = v.src || v.currentSrc || '';
        if (src.startsWith('http') && !src.startsWith('blob:') && !beforeUrls.has(src)) {
          console.log(LOG_PREFIX, 'New video detected after upscale:', src.substring(0, 60));
          showToast('업스케일 완료! (새 URL 감지)', 'success');
          return true;
        }
      }

      // 진행 로그 (15초마다)
      const elapsed = Math.round((Date.now() - start) / 1000);
      if (elapsed % 15 === 0 && elapsed > 0) {
        showToast(`업스케일 대기 중... (${elapsed}초)`, 'info');
      }

      await delay(checkInterval);
    }

    console.warn(LOG_PREFIX, 'Upscale timeout after', timeout / 1000, 'seconds');
    showToast('업스케일 타임아웃 - 480p로 진행', 'warn');
    await closeStrayOverlay();
    return false;
  }

  // ─── Video URL Extraction ───

  /**
   * 비디오 URL 추출: 여러 방법 시도 + 재시도
   */
  // 🔑 에셋 URL 에서 '생성물 식별자' 추출 — https://assets.grok.com/users/<uid>/generated/<id>[_hd].mp4
  //    업스케일은 같은 id 에 _hd 만 붙는다. id 가 바뀌었다면 = 다른 영상(다른 post) 이다.
  //    사고 사례(2026-07-30): 업스케일 중 페이지가 이전 post 로 이동해 그 영상 URL 을 받아 다운로드했다.
  function assetGenId(url) {
    const m = String(url || '').match(/\/generated\/([^/?#]+)/);
    if (!m) return '';
    return m[1].replace(/\.[a-z0-9]+$/i, '').replace(/_hd.*$/i, '');
  }

  async function extractVideoUrl() {
    // 즉시 시도
    let url = getVideoUrl();
    if (url) return url;

    // 3초 대기 후 재시도
    await delay(3000);
    url = getVideoUrl();
    if (url) return url;

    // 5초 더 대기 후 재시도
    await delay(5000);
    url = getVideoUrl();
    if (url) return url;

    // 최종: UUID 기반 fallback URL 생성 (참고자료 방식)
    const uuid = getCurrentPostUUID();
    if (uuid) {
      const fallbackUrl = `https://imagine-public.x.ai/imagine-public/share-videos/${uuid}.mp4`;
      console.log(LOG_PREFIX, 'Fallback video URL:', fallbackUrl);
      showToast(`Fallback URL 사용: ${uuid}`, 'warn');
      return fallbackUrl;
    }

    return null;
  }

  function getCurrentPostUUID() {
    // URL format: grok.com/imagine/post/{UUID} 또는 grok.com/imagine/{UUID}
    const match = window.location.pathname.match(/\/imagine\/(?:post\/)?([a-f0-9-]+)/);
    return match ? match[1] : null;
  }

  /**
   * 참고자료 방식: video[src]에서 UUID가 포함된 URL 추출
   * HD 버전(_hd.mp4) 우선, 없으면 일반 버전
   */
  function getVideoUrl() {
    const uuid = getCurrentPostUUID();
    let hdUrl = null, normalUrl = null;

    const videos = document.querySelectorAll('video[src]');
    for (const video of videos) {
      const src = video.src;
      if (!src || src.startsWith('blob:') || src.startsWith('data:')) continue;

      // UUID가 URL에 포함되어 있는지 확인 (참고자료 방식)
      if (uuid && !src.includes(uuid)) continue;

      if (src.includes('_hd.mp4')) {
        hdUrl = src;
      } else if (src.includes('.mp4') || src.startsWith('http')) {
        normalUrl = src;
      }
    }

    // video[src]에서 못 찾으면 source 요소도 확인
    if (!hdUrl && !normalUrl) {
      const allVideos = document.querySelectorAll('video');
      for (const video of allVideos) {
        // currentSrc 확인
        if (video.currentSrc && video.currentSrc.startsWith('http') && !video.currentSrc.startsWith('blob:')) {
          if (!uuid || video.currentSrc.includes(uuid)) {
            if (video.currentSrc.includes('_hd.mp4')) hdUrl = video.currentSrc;
            else normalUrl = video.currentSrc;
          }
        }
        // source 자식 요소 확인
        const sources = video.querySelectorAll('source[src]');
        for (const source of sources) {
          if (source.src && source.src.startsWith('http')) {
            if (!uuid || source.src.includes(uuid)) {
              if (source.src.includes('_hd.mp4')) hdUrl = source.src;
              else if (!normalUrl) normalUrl = source.src;
            }
          }
        }
      }
    }

    // UUID 없이도 비디오 요소에서 http URL 추출 시도
    if (!hdUrl && !normalUrl) {
      const allVideos = document.querySelectorAll('video');
      for (const video of allVideos) {
        if (video.src && video.src.startsWith('http') && !video.src.startsWith('blob:')) {
          normalUrl = video.src;
          break;
        }
        if (video.currentSrc && video.currentSrc.startsWith('http') && !video.currentSrc.startsWith('blob:')) {
          normalUrl = video.currentSrc;
          break;
        }
      }
    }

    // ⚠️ UUID fallback 은 여기서 X — waitForVideoReady 가 가짜 URL 을 ready 로 오판함.
    //    extractVideoUrl (단계 9, 진짜 URL 못 찾은 마지막 안전망) 에만 fallback 유지.
    if (hdUrl || normalUrl) {
      console.log(LOG_PREFIX, 'Video URL found:', (hdUrl || normalUrl).substring(0, 80));
    }

    return hdUrl || normalUrl;
  }

  // ─── Image URL Extraction ───
  async function getGeneratedImageUrl() {
    // Wait for images to load
    await delay(2000);

    // Look for generated images (non-small, non-avatar)
    const images = document.querySelectorAll('img');
    for (const img of images) {
      if (img.alt === 'Moderated') continue;
      if (img.alt === 'pfp') continue;
      if (img.naturalWidth < 200 && img.width < 200) continue;

      const src = img.src;
      if (src && (src.includes('blob:') || src.includes('generated') ||
                  src.includes('imagine') || src.includes('x.ai'))) {
        return src;
      }
    }

    // Fallback: any large image
    for (const img of images) {
      if (img.naturalWidth >= 400 || img.width >= 400) {
        return img.src;
      }
    }

    return null;
  }

  // ─── Moderation Detection ───
  function isModerated() {
    const images = document.querySelectorAll('img[alt="Moderated"]');
    return images.length > 0;
  }

  // ─── Popup Dismissal ───
  // 작업 중에는 비활성화 (결과 페이지의 "Close" 등을 잘못 클릭하여 페이지 이동 방지)
  setInterval(() => {
    if (!isActiveInstance()) return;  // 비활성 인스턴스는 dismissal 도 skip (중복 클릭 방지)
    if (isProcessing) return;
    ['Dismiss', 'Close', 'Skip', 'No thanks', 'Maybe later'].forEach(text => {
      const btn = MangoDom.findButtonByText(text);
      if (btn) { btn.click(); console.log(LOG_PREFIX, 'Dismissed:', text); }
    });
  }, 8000);

  // ─── 진단 헬퍼 ───
  // 리뉴얼된 UI 의 컴포저 구조를 파악하기 위한 덤프. grok 탭 콘솔에서 __mangoDumpComposer() 실행.
  window.__mangoDumpComposer = function () {
    const rows = [];
    document.querySelectorAll('button, [role="menuitem"], [role="option"], [role="tab"]').forEach((b) => {
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      rows.push({
        text: (b.textContent || '').trim().substring(0, 30),
        aria: b.getAttribute('aria-label') || '',
        expanded: b.getAttribute('aria-expanded'),
        haspopup: b.getAttribute('aria-haspopup'),
        testid: b.getAttribute('data-testid') || '',
        x: Math.round(r.left), y: Math.round(r.top),
        w: Math.round(r.width), h: Math.round(r.height),
        inSidebar: !!b.closest('[data-variant="sidebar"], aside, nav, header'),
        isLink: !!b.closest('a[href]'),
      });
    });
    rows.sort((a, b) => a.y - b.y);
    console.table(rows);
    console.log('editor:', findEditor());
    return rows;
  };

  console.log(LOG_PREFIX, `Content script loaded (instance ${INSTANCE_ID.slice(-6)}, active=${isActiveInstance()})`);
  if (isActiveInstance()) {
    showToast(`Content script 로드 완료 (instance ${INSTANCE_ID.slice(-6)})`, 'success');
  }
})();
