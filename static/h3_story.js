/**
 * H3 互动影游前端控制器（9:16 竖屏 · 480P · 10秒连续有声剧情视频）
 * 核心交互闭环：开场 10s 视频播放 -> 我的选择 / 推进剧情 -> 明确剧情加载遮罩 -> 加载结束后自动切入并播放下一幕 10s 视频。
 * 与虚拟人像（3D/2D/群聊/3D剧本杀）完全隔离，互不干扰。
 */

export function initH3StoryStudio({
  getLlmConfig,
  onExitToAvatar,
}) {
  const $ = (id) => document.getElementById(id);

  const state = {
    active: false,
    initialized: false,
    storyId: "demo_rainy_clocktower",
    story: null,
    stories: [],
    config: {},
    engines: {},
    minimax: {},
    cloudModels: [],
    presets: {},
    activeTab: "play", // play | cards | tree | engine
    viewMedia: "auto", // auto | video | image
    showSubtitles: true,
    activeJobId: null,
    advancing: false,
    selectedChoiceIdx: null,
    videoEnded: false,
    playedVideoKeys: new Set(),
    loading: null, // { kind, choiceText, nextChapter, step, progress, message, startedAt }
    loadingTimer: null,
  };

  function getVideoKey(node) {
    if (!node || !node.video_url) return "";
    return `${state.storyId || ""}::${node.id || ""}::${node.video_url}`;
  }

  function disableVideoLoop(vidEl) {
    if (!vidEl) return;
    vidEl.loop = false;
    vidEl.removeAttribute("loop");
  }

  function escHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showStatus(msg, isError = false, isBusy = false) {
    const bar = $("h3sStatusBar");
    const txt = $("h3sStatusText");
    const spin = $("h3sStatusSpinner");
    if (!bar || !txt) return;
    txt.textContent = msg || "就绪 · 9:16 互动影游（480P · 10秒有声剧情）";
    bar.classList.toggle("is-error", !!isError);
    bar.classList.toggle("is-busy", !!isBusy);
    if (spin) spin.style.display = isBusy ? "inline-block" : "none";
  }

  function getTargetSpec() {
    const res = state.config.video_resolution || "480P";
    const dur = Number(state.config.video_duration || 10);
    return { res, dur };
  }

  function renderLoadingUI() {
    const overlay = $("h3sLoadingOverlay");
    const titleEl = $("h3sLoadTitle");
    const choiceEl = $("h3sLoadChoice");
    const nextEl = $("h3sLoadNext");
    const fillEl = $("h3sLoadBarFill");
    const detailEl = $("h3sLoadDetail");
    const step1 = $("h3sStep1");
    const step2 = $("h3sStep2");
    const step3 = $("h3sStep3");

    const clb = $("h3sChoiceLoadingBanner");
    const clbTitle = $("h3sChoiceLoadTitle");
    const clbFill = $("h3sChoiceLoadFill");
    const clbSub = $("h3sChoiceLoadSub");

    const btnCustom = $("h3sBtnCustomSend");
    const inpCustom = $("h3sCustomInput");
    const btnGenVid = $("h3sBtnGenVideo");
    const btnGenImg = $("h3sBtnGenImage");
    const btnRetryStage = $("h3sBtnRetryStageVideo");

    const ld = state.loading;
    const isBusy = !!ld;

    if (overlay) overlay.classList.toggle("active", isBusy);
    if (clb) clb.classList.toggle("active", isBusy && ld.kind === "advance");

    if (btnCustom) {
      btnCustom.disabled = isBusy;
      btnCustom.textContent = isBusy ? "⏳ 加载中..." : "推进剧情";
    }
    if (inpCustom) inpCustom.disabled = isBusy;
    if (btnGenVid) btnGenVid.disabled = isBusy;
    if (btnGenImg) btnGenImg.disabled = isBusy;
    if (btnRetryStage) btnRetryStage.disabled = isBusy;
    document.querySelectorAll("#h3sQuickEngineSwitch button[data-engine]").forEach((btn) => {
      btn.disabled = isBusy;
    });

    // 同步禁用/高亮选项按钮
    document.querySelectorAll("#h3sChoicesBox .h3s-choice-btn").forEach((btn) => {
      btn.disabled = isBusy;
      const idx = Number(btn.dataset.choiceIdx);
      btn.classList.toggle("is-selected", isBusy && state.selectedChoiceIdx === idx);
    });

    if (!ld) return;

    const elapsed = Math.max(0, Math.floor((Date.now() - (ld.startedAt || Date.now())) / 1000));
    const { res, dur } = getTargetSpec();
    const pct = Math.max(8, Math.min(100, Math.round(ld.progress || 12)));

    if (titleEl) {
      titleEl.textContent =
        ld.kind === "advance"
          ? "🎬 剧情加载中..."
          : ld.kind === "video"
          ? `🎬 正在生成 ${res} · ${dur}秒有声剧情视频...`
          : "🎨 正在渲染 9:16 画面...";
    }
    if (choiceEl) {
      if (ld.choiceText) {
        choiceEl.style.display = "block";
        choiceEl.textContent = `🎯 你的选择：${ld.choiceText}`;
      } else {
        choiceEl.style.display = "none";
      }
    }
    if (nextEl) {
      nextEl.textContent = ld.nextChapter ? `即将进入 · ${ld.nextChapter}` : "";
    }

    if (step2) step2.textContent = `② 生成 ${res}·${dur}s 视频`;
    const curStep = ld.step || 1;
    [
      [step1, 1],
      [step2, 2],
      [step3, 3],
    ].forEach(([el, num]) => {
      if (!el) return;
      el.classList.toggle("done", curStep > num);
      el.classList.toggle("active", curStep === num);
    });

    if (fillEl) fillEl.style.width = `${pct}%`;
    if (detailEl) {
      detailEl.textContent = `${ld.message || "正在推演剧情并生成视频..."} · 已加载 ${elapsed}s`;
    }

    if (clbTitle) {
      clbTitle.textContent = ld.nextChapter
        ? `剧情加载中 · 即将切入「${ld.nextChapter}」(${elapsed}s)`
        : `剧情加载中 · 正在响应你的选择 (${elapsed}s)`;
    }
    if (clbFill) clbFill.style.width = `${pct}%`;
    if (clbSub) {
      clbSub.textContent = `${ld.message || `正在生成 ${res} · ${dur}秒有声剧情视频`}（加载结束后将自动续播）`;
    }
  }

  function setLoading(patch) {
    if (!state.loading) {
      state.loading = {
        kind: "advance",
        choiceText: "",
        nextChapter: "",
        step: 1,
        progress: 12,
        message: "正在推演下一幕剧情...",
        startedAt: Date.now(),
        ...patch,
      };
    } else {
      const nextProgress =
        typeof patch.progress === "number"
          ? Math.max(state.loading.progress || 0, patch.progress)
          : state.loading.progress;
      state.loading = { ...state.loading, ...patch, progress: nextProgress };
    }

    // 隐藏播放门与结束提示，专注展示加载遮罩
    $("h3sPlayGate")?.classList.remove("active");
    $("h3sEndedBanner")?.classList.remove("active");
    $("h3sChoicesCard")?.classList.remove("is-awaiting");

    if (!state.loadingTimer) {
      state.loadingTimer = setInterval(() => {
        if (!state.loading) {
          clearInterval(state.loadingTimer);
          state.loadingTimer = null;
          return;
        }
        renderLoadingUI();
      }, 1000);
    }
    renderLoadingUI();
  }

  function clearLoading() {
    state.loading = null;
    if (state.loadingTimer) {
      clearInterval(state.loadingTimer);
      state.loadingTimer = null;
    }
    renderLoadingUI();
  }

  async function apiJson(url, opts = {}) {
    const r = await fetch(url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(data.detail || `请求失败 (${r.status})`);
    }
    return data;
  }

  async function refreshStatusAndStories(comfyUrlOverride = "") {
    const q = comfyUrlOverride ? `?comfy_url=${encodeURIComponent(comfyUrlOverride)}` : "";
    const d = await apiJson(`/api/h3story/status${q}`);
    state.config = d.config || {};
    state.engines = d.engines || {};
    state.minimax = d.minimax || {};
    state.cloudModels = d.cloud_models || [];
    state.presets = d.presets || {};
    state.stories = d.stories || [];
    if (!state.storyId && d.default_story_id) {
      state.storyId = d.default_story_id;
    }
    renderEngineBadge();
    renderStorySelector();
    renderEnginePanel();
  }

  function isCloudActive() {
    const pref = state.config.default_engine || "auto";
    const e = state.engines || {};
    if (pref === "minimax_cloud") return true;
    if (pref === "comfy_local") return false;
    return !(e.comfy_online && (e.can_local_fl2va || e.can_local_ref2va)) && !!e.cloud_configured;
  }

  function renderEngineSwitcher() {
    const pref = state.config.default_engine || "auto";
    document.querySelectorAll("#h3sQuickEngineSwitch button[data-engine]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.engine === pref);
      btn.disabled = !!state.loading;
    });
  }

  async function quickSwitchEngine(targetEngine) {
    if (state.loading) return;
    const pref = ["comfy_local", "minimax_cloud", "auto"].includes(targetEngine) ? targetEngine : "auto";
    if (pref === "minimax_cloud" && !state.engines?.cloud_configured) {
      switchTab("engine");
      if ($("h3sSelEnginePref")) $("h3sSelEnginePref").value = "minimax_cloud";
      $("h3sInpMinimaxKey")?.focus();
      showStatus("⚠️ 尚未配置商用 MiniMax API Key，请在下方「视频与引擎」填写 Key 并保存后即可使用。", true);
      return;
    }
    try {
      showStatus("正在切换视频生成引擎...", false, true);
      const res = await apiJson("/api/h3story/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ default_engine: pref }),
      });
      state.config = res.config || state.config;
      state.engines = res.engines || state.engines;
      if (res.minimax) state.minimax = res.minimax;
      renderEngineBadge();
      renderEnginePanel();
      renderStage({ autoPlay: false });
      const { res: rTag, dur } = getTargetSpec();
      const cloudModel = state.config.cloud_video_model || "MiniMax-H3-Highspeed";
      if (pref === "minimax_cloud") {
        showStatus(`☁️ 已切换为商用 MiniMax 接口（${cloudModel} · ${rTag}·${dur}s，同时支持商用分镜/画卡）`);
      } else if (pref === "comfy_local") {
        showStatus(`🖥️ 已切换为本地 ComfyUI MiniMax H3（${rTag}·${dur}s · 零 API 消耗）`);
      } else {
        showStatus(`⚡ 已切换为自动模式（优先本地 ComfyUI，离线自动切商用 MiniMax）`);
      }
    } catch (err) {
      showStatus(`引擎切换失败：${err.message}`, true);
    }
  }

  async function fetchStoryData(storyId) {
    const sid = storyId || state.storyId || "demo_rainy_clocktower";
    const d = await apiJson(`/api/h3story/stories/${encodeURIComponent(sid)}`);
    return d.story;
  }

  async function loadStory(storyId, { autoPlay = true, forcePlay = false } = {}) {
    const story = await fetchStoryData(storyId);
    state.storyId = story.id;
    state.story = story;
    state.viewMedia = "auto";
    const curNode = currentNode();
    const vKey = getVideoKey(curNode);
    state.videoEnded = !forcePlay && !!vKey && state.playedVideoKeys.has(vKey);
    localStorage.setItem("h3story_active_id", state.storyId);
    renderAll({ autoPlay, forcePlay });
  }

  function currentNode() {
    if (!state.story || !state.story.nodes) return null;
    return state.story.nodes[state.story.current_node_id] || Object.values(state.story.nodes)[0] || null;
  }

  function renderEngineBadge() {
    renderEngineSwitcher();
    const badge = $("h3sEngineBadge");
    if (!badge) return;
    const e = state.engines || {};
    const pref = state.config.default_engine || "auto";
    const cloudModel = state.config.cloud_video_model || e.cloud_video_model || "MiniMax-H3-Highspeed";
    const shortCloud = cloudModel.replace(/^MiniMax-/, "");
    const { res, dur } = getTargetSpec();
    const localReady = !!(e.comfy_online && (e.can_local_fl2va || e.can_local_ref2va));
    const turboTag = e.lora_4step ? "4步加速" : (e.lora_8step ? "8步加速" : "标准采样");

    if (pref === "minimax_cloud") {
      if (e.cloud_configured) {
        badge.className = "h3s-pill cloud";
        badge.textContent = `☁️ 商用 MiniMax · ${shortCloud} (${res}·${dur}s)`;
      } else {
        badge.className = "h3s-pill warn";
        badge.textContent = "⚠️ 商用 MiniMax 未配置 Key";
      }
      return;
    }

    if (pref === "comfy_local") {
      if (localReady && e.can_local_image) {
        badge.className = "h3s-pill ok";
        badge.textContent = `🖥️ 4090 H3 全就绪 (生图+视频 · ${turboTag})`;
      } else if (localReady) {
        badge.className = "h3s-pill ok";
        badge.textContent = `🖥️ 本地 H3 视频就绪 (${res}·${dur}s · ${turboTag})`;
      } else if (e.can_local_image) {
        badge.className = "h3s-pill ok";
        badge.textContent = "🎨 4090 H3 Image 就绪 (8189)";
      } else {
        badge.className = "h3s-pill warn";
        badge.textContent = "⚠️ 本地 ComfyUI (8188/8189) 未就绪";
      }
      return;
    }

    if (localReady && e.can_local_image) {
      badge.className = "h3s-pill ok";
      badge.textContent = `🖥️ 4090 H3 全就绪 (生图+视频 · ${turboTag})`;
    } else if (localReady) {
      badge.className = "h3s-pill ok";
      badge.textContent = `🖥️ 本地 H3 就绪 (${res}·${dur}s · ${turboTag})`;
    } else if (e.can_local_image) {
      badge.className = "h3s-pill ok";
      badge.textContent = "🎨 4090 H3 Image 就绪 (8189)";
    } else if (e.cloud_configured) {
      badge.className = "h3s-pill cloud";
      badge.textContent = `☁️ 商用 MiniMax 接管 · ${shortCloud} (${res}·${dur}s)`;
    } else {
      badge.className = "h3s-pill warn";
      badge.textContent = "⚠️ 本地与商用引擎均未就绪";
    }
  }

  function renderStorySelector() {
    const sel = $("h3sStorySelect");
    if (!sel) return;
    const cur = state.storyId;
    sel.innerHTML = (state.stories || [])
      .map((s) => `<option value="${escHtml(s.id)}">${escHtml(s.title)} (${s.node_count}幕)</option>`)
      .join("");
    if (cur && Array.from(sel.options).some((o) => o.value === cur)) {
      sel.value = cur;
    }
  }

  function tryPlayStageVideo(vidEl, node) {
    if (!vidEl) return;
    disableVideoLoop(vidEl);
    const gate = $("h3sPlayGate");
    const gateBtn = gate?.querySelector(".h3s-play-gate-btn");
    const vm = node?.video_meta || {};
    const dur = Math.round(Number(vm.duration || state.config.video_duration || 10));
    const res = vm.resolution || state.config.video_resolution || "480P";
    if (gateBtn) {
      const prefix = node?.turn === 1 ? "▶ 点击播放开场剧情" : "▶ 点击播放本幕剧情";
      gateBtn.textContent = `${prefix}（${res} · ${dur}秒有声）`;
    }
    const p = vidEl.play();
    if (p && typeof p.then === "function") {
      p.then(() => {
        gate?.classList.remove("active");
      }).catch(() => {
        // 首次打开页面未交互时浏览器可能阻止带声音自动播放，展示清晰的点击开播按钮
        if (!state.loading && !state.videoEnded) {
          gate?.classList.add("active");
        }
      });
    }
  }

  function preloadVideoUrl(url, timeoutMs = 2800) {
    return new Promise((resolve) => {
      const vidEl = $("h3sStageVideo");
      if (!vidEl || !url) return resolve();
      disableVideoLoop(vidEl);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        vidEl.removeEventListener("loadeddata", finish);
        vidEl.removeEventListener("canplay", finish);
        vidEl.removeEventListener("error", finish);
        resolve();
      };
      vidEl.addEventListener("loadeddata", finish, { once: true });
      vidEl.addEventListener("canplay", finish, { once: true });
      vidEl.addEventListener("error", finish, { once: true });
      vidEl.dataset.src = url;
      vidEl.src = url;
      vidEl.load();
      setTimeout(finish, timeoutMs);
    });
  }

  function renderStage({ autoPlay = true, forcePlay = false } = {}) {
    const node = currentNode();
    const imgEl = $("h3sStageImg");
    const vidEl = $("h3sStageVideo");
    const phEl = $("h3sStagePlaceholder");
    const chEl = $("h3sStageChapter");
    const metaEl = $("h3sStageMeta");
    const subWrap = $("h3sStageSubtitle");
    const btnShowVid = $("h3sBtnViewVideo");
    const btnShowImg = $("h3sBtnViewImage");
    const btnReplay = $("h3sBtnReplay");
    const btnGenVid = $("h3sBtnGenVideo");
    const dlLink = $("h3sBtnDownloadMedia");
    const gate = $("h3sPlayGate");
    const endedBanner = $("h3sEndedBanner");

    if (!node) return;
    disableVideoLoop(vidEl);
    if (chEl) chEl.textContent = node.chapter || "未命名场景";

    const hasVid = !!node.video_url;
    const hasImg = !!node.image_url;
    const { res, dur } = getTargetSpec();

    if (btnGenVid) {
      btnGenVid.textContent = hasVid
        ? `🔄 重拍本幕视频 (${res}·${dur}s)`
        : `🎬 生成本幕视频 (${res}·${dur}s)`;
    }
    if (btnReplay) {
      btnReplay.style.display = hasVid ? "inline-flex" : "none";
    }

    let mode = state.viewMedia;
    if (mode === "auto") {
      mode = hasVid ? "video" : hasImg ? "image" : "fallback";
    } else if (mode === "video" && !hasVid) {
      mode = hasImg ? "image" : "fallback";
    } else if (mode === "image" && !hasImg) {
      mode = hasVid ? "video" : "fallback";
    }

    if (btnShowVid) {
      btnShowVid.disabled = !hasVid;
      btnShowVid.classList.toggle("active", mode === "video");
    }
    if (btnShowImg) {
      btnShowImg.disabled = !hasImg;
      btnShowImg.classList.toggle("active", mode === "image");
    }

    if (mode === "video" && hasVid) {
      const vKey = getVideoKey(node);
      const posterUrl = node.image_url || node.last_frame_url || "";
      if (posterUrl) vidEl.poster = posterUrl;
      const srcChanged = vidEl.dataset.src !== node.video_url;
      if (srcChanged) {
        vidEl.dataset.src = node.video_url;
        vidEl.src = node.video_url;
        vidEl.load();
        state.videoEnded = !forcePlay && !!vKey && state.playedVideoKeys.has(vKey);
      }
      const alreadyPlayed = !forcePlay && (state.videoEnded || vidEl.ended || (!!vKey && state.playedVideoKeys.has(vKey)));
      if (alreadyPlayed) {
        state.videoEnded = true;
        try { vidEl.pause(); } catch (_) {}
      }
      vidEl.style.display = "block";
      imgEl.style.display = "none";
      phEl.style.display = "none";
      endedBanner?.classList.toggle("active", state.videoEnded && !state.loading);
      if (autoPlay && !state.loading && !alreadyPlayed) {
        if (srcChanged || forcePlay) {
          try { vidEl.currentTime = 0; } catch (_) {}
        }
        if (vidEl.paused || srcChanged || forcePlay) {
          tryPlayStageVideo(vidEl, node);
        }
      }
      const vm = node.video_meta || {};
      const durText = vm.duration ? `${vm.duration}s` : `${dur}s`;
      const resText = vm.resolution || (vm.width && vm.height ? `${vm.width}×${vm.height}` : res);
      const engLabel = vm.engine === "minimax_cloud"
        ? `☁️ 商用 ${(vm.model || "MiniMax-H3").replace(/^MiniMax-/, "")}`
        : (vm.engine === "comfy_local" ? "🖥️ 本地 H3" : "");
      if (metaEl) {
        metaEl.textContent = `9:16 有声剧情 · ${resText} · ${durText}${engLabel ? ` · ${engLabel}` : ""}${vm.elapsed_s ? ` (${vm.elapsed_s}s)` : ""}`;
      }
      if (dlLink) {
        dlLink.href = node.video_url;
        dlLink.download = `${node.id}.mp4`;
        dlLink.style.display = "inline-flex";
      }
    } else if (mode === "image" && hasImg) {
      vidEl.pause();
      vidEl.style.display = "none";
      gate?.classList.remove("active");
      endedBanner?.classList.remove("active");
      imgEl.src = node.image_url;
      imgEl.style.display = "block";
      phEl.style.display = "none";
      const im = node.image_meta || {};
      const imgEng = im.engine === "minimax_cloud" ? " · ☁️ 商用 MiniMax" : (im.engine === "comfy_local" ? " · 🎨 4090 H3 Image" : "");
      if (metaEl) metaEl.textContent = `9:16 分镜静图 · ${im.width || 768}×${im.height || 1344}${imgEng}${im.elapsed_s ? ` (${im.elapsed_s}s)` : ""}`;
      if (dlLink) {
        dlLink.href = node.image_url;
        dlLink.download = `${node.id}.png`;
        dlLink.style.display = "inline-flex";
      }
    } else {
      vidEl.pause();
      vidEl.style.display = "none";
      gate?.classList.remove("active");
      endedBanner?.classList.remove("active");
      const cards = state.story?.cards || {};
      const fallbackUrl =
        node.last_frame_url || cards.characters?.[0]?.image_url || cards.environments?.[0]?.image_url || "";
      if (fallbackUrl) {
        imgEl.src = fallbackUrl;
        imgEl.style.display = "block";
      } else {
        imgEl.style.display = "none";
      }
      phEl.style.display = "flex";
      if (metaEl) metaEl.textContent = `9:16 竖屏待加载 · 点击按钮生成 ${res}·${dur}s 剧情视频`;
      if (dlLink) dlLink.style.display = "none";
    }

    if (subWrap) {
      const dlg = (node.dialogue || [])[0];
      if (state.showSubtitles && (dlg || node.scene_summary)) {
        subWrap.style.display = "block";
        subWrap.innerHTML = dlg
          ? `<div class="h3s-sub-speaker">${escHtml(dlg.speaker)}${dlg.tone ? `<span> · ${escHtml(dlg.tone)}</span>` : ""}</div><div class="h3s-sub-line">“${escHtml(dlg.line)}”</div>`
          : `<div class="h3s-sub-line">${escHtml(node.scene_summary)}</div>`;
      } else {
        subWrap.style.display = "none";
      }
    }
  }

  function renderPlayTab() {
    const node = currentNode();
    if (!node) return;

    const st = node.state || {};
    const chips = [];
    if (st.location) chips.push(`<span class="h3s-chip">📍 ${escHtml(st.location)}</span>`);
    if (st.time) chips.push(`<span class="h3s-chip">🕰️ ${escHtml(st.time)}</span>`);
    if (st.affinity && typeof st.affinity === "object") {
      Object.entries(st.affinity).forEach(([k, v]) => {
        chips.push(`<span class="h3s-chip aff">❤️ ${escHtml(k)} ${escHtml(v)}</span>`);
      });
    }
    (st.inventory || []).forEach((item) => {
      chips.push(`<span class="h3s-chip inv">🗝️ ${escHtml(item)}</span>`);
    });
    const stEl = $("h3sStateBar");
    if (stEl) stEl.innerHTML = chips.join("") || '<span class="h3s-chip">🎬 互动影游进行中</span>';

    const storyBox = $("h3sNarrativeBox");
    if (storyBox) {
      const dlgHtml = (node.dialogue || [])
        .map(
          (d) => `
          <div class="h3s-dialogue-item">
            <div class="h3s-dlg-head">
              <strong>${escHtml(d.speaker)}</strong>
              ${d.tone ? `<span class="h3s-dlg-tone">${escHtml(d.tone)}</span>` : ""}
            </div>
            <div class="h3s-dlg-text">“${escHtml(d.line)}”</div>
          </div>`
        )
        .join("");

      storyBox.innerHTML = `
        <div class="h3s-chapter-row">
          <span class="h3s-turn-tag">第 ${node.turn || 1} 幕</span>
          <h4>${escHtml(node.chapter || "")}</h4>
          ${node.choice_taken && node.choice_taken !== "开场" ? `<span class="h3s-taken-tag">我的选择：${escHtml(node.choice_taken)}</span>` : ""}
        </div>
        <p class="h3s-narration">${escHtml(node.narration || "")}</p>
        ${dlgHtml}
      `;
    }

    const imgP = $("h3sPromptImage");
    const vidP = $("h3sPromptVideo");
    if (imgP) imgP.value = node.image_prompt || "";
    if (vidP) vidP.value = node.video_prompt || "";

    const chBox = $("h3sChoicesBox");
    if (chBox) {
      const choices = node.choices || [];
      const isBusy = !!state.loading || state.advancing;
      chBox.innerHTML = choices
        .map(
          (c, idx) => `
          <button type="button" class="h3s-choice-btn mood-${escHtml(c.mood || "mystery")} ${isBusy && state.selectedChoiceIdx === idx ? "is-selected" : ""}" data-choice-idx="${idx}" ${isBusy ? "disabled" : ""}>
            <div class="h3s-choice-top">
              <span class="h3s-choice-num">${idx + 1}</span>
              <span class="h3s-choice-label">${escHtml(c.label)}</span>
            </div>
            ${c.hint ? `<span class="h3s-choice-hint">${escHtml(c.hint)}</span>` : ""}
          </button>`
        )
        .join("");
      chBox.querySelectorAll(".h3s-choice-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.dataset.choiceIdx);
          const item = choices[idx];
          if (item) advanceStory(item.label, idx);
        });
      });
    }

    const autoSel = $("h3sQuickAutoMedia");
    if (autoSel) {
      const val = state.config.auto_generate_media || "video";
      if (Array.from(autoSel.options).some((o) => o.value === val)) {
        autoSel.value = val;
      } else {
        autoSel.value = "video";
      }
    }

    $("h3sChoicesCard")?.classList.toggle("is-awaiting", state.videoEnded && !state.loading);
    renderLoadingUI();
  }

  function renderCardsTab() {
    const wrap = $("h3sCardsContainer");
    if (!wrap || !state.story) return;
    const chars = state.story.cards?.characters || [];
    const envs = state.story.cards?.environments || [];

    const renderCard = (c, type) => {
      const isChar = type === "character";
      const thumb = c.image_url
        ? `<img src="${escHtml(c.image_url)}?v=${Date.now()}" alt="${escHtml(c.name)}" />`
        : `<div class="h3s-card-empty">9:16 暂无卡图</div>`;
      return `
        <div class="h3s-asset-card ${c.enabled === false ? "disabled" : ""}">
          <div class="h3s-asset-thumb">${thumb}</div>
          <div class="h3s-asset-body">
            <div class="h3s-asset-head">
              <strong>${isChar ? "👤" : "🏙️"} ${escHtml(c.name)}</strong>
              <span class="h3s-asset-sub">${escHtml(isChar ? c.role : c.location_tag)}</span>
            </div>
            <p class="h3s-asset-desc">${escHtml(isChar ? (c.personality || c.appearance) : (c.mood || c.visual_desc))}</p>
            <div class="h3s-asset-actions">
              <label class="h3s-toggle-chk">
                <input type="checkbox" class="h3s-card-enable" data-type="${type}" data-id="${escHtml(c.id)}" ${c.enabled !== false ? "checked" : ""} />
                参与出图
              </label>
              <button type="button" class="mini" data-act="upload" data-type="${type}" data-id="${escHtml(c.id)}">📤 换图</button>
              <button type="button" class="mini primary" data-act="gen" data-type="${type}" data-id="${escHtml(c.id)}">✨ H3画卡</button>
              <button type="button" class="mini" data-act="edit" data-type="${type}" data-id="${escHtml(c.id)}">✏️</button>
              <button type="button" class="mini" data-act="del" data-type="${type}" data-id="${escHtml(c.id)}">🗑️</button>
            </div>
          </div>
        </div>`;
    };

    wrap.innerHTML = `
      <div class="h3s-card-section">
        <div class="h3s-sec-head">
          <span>👤 角色卡（作为 &lt;Picture 1&gt; 锁定人物形象）</span>
          <button type="button" class="mini primary" id="h3sBtnNewChar">+ 新增角色卡</button>
        </div>
        <div class="h3s-card-grid">${chars.map((c) => renderCard(c, "character")).join("") || '<div class="small-note">暂无角色卡，点击右上角新增。</div>'}</div>
      </div>
      <div class="h3s-card-section">
        <div class="h3s-sec-head">
          <span>🏙️ 环境卡（作为 &lt;Picture 2&gt; 锁定场景氛围与光影）</span>
          <button type="button" class="mini primary" id="h3sBtnNewEnv">+ 新增环境卡</button>
        </div>
        <div class="h3s-card-grid">${envs.map((e) => renderCard(e, "environment")).join("") || '<div class="small-note">暂无环境卡，点击右上角新增。</div>'}</div>
      </div>
    `;

    $("h3sBtnNewChar")?.addEventListener("click", () => openCardForm("character", null));
    $("h3sBtnNewEnv")?.addEventListener("click", () => openCardForm("environment", null));

    wrap.querySelectorAll(".h3s-card-enable").forEach((chk) => {
      chk.addEventListener("change", async () => {
        const type = chk.dataset.type;
        const cid = chk.dataset.id;
        const pool = type === "character" ? chars : envs;
        const target = pool.find((x) => x.id === cid);
        if (!target) return;
        try {
          const res = await apiJson(`/api/h3story/stories/${encodeURIComponent(state.storyId)}/cards`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...target, card_type: type, enabled: chk.checked }),
          });
          state.story = res.story;
          renderCardsTab();
        } catch (err) {
          showStatus(err.message, true);
        }
      });
    });

    wrap.querySelectorAll("button[data-act]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const act = btn.dataset.act;
        const type = btn.dataset.type;
        const cid = btn.dataset.id;
        const pool = type === "character" ? chars : envs;
        const target = pool.find((x) => x.id === cid);
        if (!target) return;
        if (act === "edit") {
          openCardForm(type, target);
        } else if (act === "del") {
          if (!confirm(`确认删除「${target.name}」吗？`)) return;
          const res = await apiJson(`/api/h3story/stories/${encodeURIComponent(state.storyId)}/cards/${type}/${encodeURIComponent(cid)}`, {
            method: "DELETE",
          });
          state.story = res.story;
          renderAll({ autoPlay: false });
        } else if (act === "upload") {
          const inp = $("h3sFileCardUpload");
          inp.dataset.cardType = type;
          inp.dataset.cardId = cid;
          inp.click();
        } else if (act === "gen") {
          const prompt =
            type === "character"
              ? `Vertical 9:16 cinematic character portrait card, photorealistic film photography. ${target.appearance || target.name}. ${target.personality || ""}. Centered upper-body framing, moody studio rim lighting, 35mm cinema lens, no text, no watermark.`
              : `Vertical 9:16 cinematic environment concept card, photorealistic film still, no people. ${target.visual_desc || target.name}. Atmosphere: ${target.mood || "cinematic lighting"}. High detail, 35mm cinema photography, no text, no watermark.`;
          try {
            showStatus(`正在为「${target.name}」绘制 9:16 卡面...`, false, true);
            const res = await apiJson(`/api/h3story/stories/${encodeURIComponent(state.storyId)}/cards/${type}/${encodeURIComponent(cid)}/generate`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                prompt,
                quality: state.config.default_quality || "fast",
                engine: state.config.default_engine || "auto",
                comfy_url: state.config.comfy_url || "",
                image_comfy_url: state.config.image_comfy_url || "",
              }),
            });
            await pollJob(res.job.id);
            await loadStory(state.storyId, { autoPlay: false });
            showStatus(`✅ 「${target.name}」9:16 卡面生成完成！`);
          } catch (err) {
            showStatus(`卡面生成失败：${err.message}`, true);
          }
        }
      });
    });
  }

  function openCardForm(type, card) {
    const modal = $("h3sCardEditor");
    if (!modal) return;
    modal.classList.add("open");
    $("h3sCardEditTitle").textContent = card
      ? `✏️ 编辑${type === "character" ? "角色卡" : "环境卡"}：${card.name}`
      : `＋ 新增${type === "character" ? "角色卡" : "环境卡"}`;
    $("h3sCardEditType").value = type;
    $("h3sCardEditId").value = card?.id || "";
    $("h3sCardEditImgUrl").value = card?.image_url || "";
    $("h3sCardEditName").value = card?.name || "";
    $("h3sCardEditSub").value = type === "character" ? (card?.role || "") : (card?.location_tag || "");
    $("h3sCardEditSub").placeholder = type === "character" ? "角色定位（如：女主 · 钟表修复师）" : "地点标签（如：钟楼顶层 · 修复室）";
    $("h3sCardEditVisual").value = type === "character" ? (card?.appearance || "") : (card?.visual_desc || "");
    $("h3sCardEditVisual").placeholder =
      type === "character"
        ? "外貌与穿搭描述（推荐英文/中英混合，供 H3 锁定角色外貌一致性）"
        : "场景建筑、光影、天气与氛围描述（供 H3 锁定环境一致性）";
    $("h3sCardEditExtra").value = type === "character" ? (card?.personality || "") : (card?.mood || "");
    $("h3sCardEditExtra").placeholder = type === "character" ? "性格、关系与秘密设定" : "色调与情绪氛围（如：冷暖撞色 · 暴雨悬疑）";
    const voiceRow = $("h3sCardVoiceRow");
    if (voiceRow) voiceRow.style.display = type === "character" ? "block" : "none";
    if ($("h3sCardEditVoice")) $("h3sCardEditVoice").value = card?.voice_desc || "";
  }

  function renderTreeTab() {
    const wrap = $("h3sTreeList");
    if (!wrap || !state.story) return;
    const nodes = Object.values(state.story.nodes || {}).sort((a, b) => (a.turn || 0) - (b.turn || 0));
    const curId = state.story.current_node_id;
    wrap.innerHTML = nodes
      .map((n) => {
        const isCur = n.id === curId;
        const thumbUrl = n.image_url || n.last_frame_url || "";
        const thumb = thumbUrl
          ? `<img src="${escHtml(thumbUrl)}" alt="" />`
          : `<div class="h3s-tree-noimg">第${n.turn}幕</div>`;
        const durTag = n.video_meta?.duration ? ` ${n.video_meta.duration}s` : "";
        return `
          <div class="h3s-tree-item ${isCur ? "active" : ""}" data-node-id="${escHtml(n.id)}">
            <div class="h3s-tree-thumb">${thumb}</div>
            <div class="h3s-tree-info">
              <div class="h3s-tree-top">
                <strong>第 ${n.turn} 幕 · ${escHtml(n.chapter)}</strong>
                <span class="h3s-tree-badges">
                  ${n.video_url ? `<span class="h3s-mini-tag vid">🎬视频${escHtml(durTag)}</span>` : ""}
                  ${n.image_url ? '<span class="h3s-mini-tag ok">🖼️图</span>' : ""}
                </span>
              </div>
              <div class="h3s-tree-choice">选择：${escHtml(n.choice_taken || "开场")}</div>
              <div class="h3s-tree-sum">${escHtml((n.narration || "").slice(0, 68))}...</div>
            </div>
          </div>`;
      })
      .join("");

    wrap.querySelectorAll(".h3s-tree-item").forEach((el) => {
      el.addEventListener("click", async () => {
        if (state.loading) return;
        const nid = el.dataset.nodeId;
        if (!nid || nid === state.story.current_node_id) return;
        try {
          const res = await apiJson(`/api/h3story/stories/${encodeURIComponent(state.storyId)}/select-node`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ node_id: nid }),
          });
          state.story = res.story;
          state.viewMedia = "auto";
          state.videoEnded = false;
          switchTab("play");
          renderAll({ autoPlay: true });
          showStatus(`已回溯至节点：${currentNode()?.chapter || nid}，可重播或改选其他分支！`);
        } catch (err) {
          showStatus(err.message, true);
        }
      });
    });
  }

  function renderEnginePanel() {
    const cfg = state.config || {};
    const e = state.engines || {};
    const mm = state.minimax || {};
    if ($("h3sInpComfyUrl")) $("h3sInpComfyUrl").value = cfg.comfy_url || "http://127.0.0.1:8188";
    if ($("h3sInpImageComfyUrl")) $("h3sInpImageComfyUrl").value = cfg.image_comfy_url || "http://127.0.0.1:8189";
    if ($("h3sSelResolution")) $("h3sSelResolution").value = cfg.video_resolution || "480P";
    if ($("h3sSelDuration")) $("h3sSelDuration").value = String(cfg.video_duration || 10);
    if ($("h3sSelQuality")) $("h3sSelQuality").value = cfg.default_quality || "fast";
    if ($("h3sSelVideoMode")) $("h3sSelVideoMode").value = cfg.default_video_mode || "fl2va";
    if ($("h3sSelEnginePref")) $("h3sSelEnginePref").value = cfg.default_engine || "auto";
    if ($("h3sSelCloudModel")) {
      const cm = cfg.cloud_video_model || e.cloud_video_model || "MiniMax-H3-Highspeed";
      if (Array.from($("h3sSelCloudModel").options).some((o) => o.value === cm)) {
        $("h3sSelCloudModel").value = cm;
      }
    }
    if ($("h3sInpMinimaxBaseUrl") && document.activeElement !== $("h3sInpMinimaxBaseUrl")) {
      $("h3sInpMinimaxBaseUrl").value = mm.base_url || e.cloud_base_url || "https://api.minimaxi.com";
    }
    const mmKeyStatus = $("h3sMinimaxKeyStatus");
    if (mmKeyStatus) {
      const masked = mm.api_key_masked || e.cloud_api_key_masked || "";
      if (e.cloud_configured || mm.configured) {
        mmKeyStatus.style.color = "#34d399";
        mmKeyStatus.textContent = `✅ 已配置商用 Key (${masked || "已保存"}) · 可随时切换`;
      } else {
        mmKeyStatus.style.color = "#fbbf24";
        mmKeyStatus.textContent = "⚠️ 尚未配置商用 MiniMax API Key";
      }
    }
    if ($("h3sSelAutoMedia")) {
      const am = cfg.auto_generate_media || "video";
      $("h3sSelAutoMedia").value = ["video", "both", "image", "none"].includes(am) ? am : "video";
    }
    if ($("h3sChkPrevFrame")) $("h3sChkPrevFrame").checked = cfg.use_prev_last_frame !== false;
    if ($("h3sChkFreeVram")) $("h3sChkFreeVram").checked = cfg.free_vram_after !== false;

    const infoEl = $("h3sEngineModelsInfo");
    if (infoEl) {
      const activeModeText =
        cfg.default_engine === "minimax_cloud"
          ? `<strong style="color:#c4b5fd;">☁️ 商用 MiniMax 接口（${escHtml(cfg.cloud_video_model || "MiniMax-H3-Highspeed")}）</strong>`
          : cfg.default_engine === "comfy_local"
          ? `<strong style="color:#34d399;">🖥️ 仅本地 4090 ComfyUI MiniMax H3</strong>`
          : `<strong style="color:#60a5fa;">⚡ 自动策略（优先本地 4090 H3，离线自动切商用 MiniMax）</strong>`;
      const cloudHtml = e.cloud_configured
        ? `<div>商用 MiniMax 接口：<strong style="color:#34d399;">已就绪</strong> · <code>${escHtml(mm.base_url || e.cloud_base_url || "https://api.minimaxi.com")}</code> · Key <code>${escHtml(mm.api_key_masked || e.cloud_api_key_masked || "已配置")}</code></div>`
        : `<div>商用 MiniMax 接口：<span style="color:#fbbf24;">未配置 API Key（填写后即可一键切换商用接口）</span></div>`;
      const localImgHtml = e.can_local_image
        ? `<div>4090 生图引擎 (MiniMax H3 Image · <code>${escHtml(e.image_comfy_url || "http://127.0.0.1:8189")}</code>)：<strong style="color:#34d399;">在线就绪</strong> · 模型 <code>${escHtml(e.image_model)}</code> · 节点 <code>MiniMaxH3ImageConditioning</code></div>`
        : e.image_comfy_online
        ? `<div>4090 生图引擎 (<code>${escHtml(e.image_comfy_url || "http://127.0.0.1:8189")}</code>)：<span style="color:#fbbf24;">在线但缺少节点或权重</span>（节点=${e.image_node_ready ? "有" : "无"} · 模型=${escHtml(e.image_model || "无")}）</div>`
        : `<div>4090 生图引擎 (<code>${escHtml(e.image_comfy_url || "http://127.0.0.1:8189")}</code>)：<span style="color:#94a3b8;">未在线</span></div>`;
      const localHtml = e.comfy_online
        ? `
          <div>4090 视频引擎 (<code>${escHtml(e.comfy_url || "http://127.0.0.1:8188")}</code>)：<strong style="color:#34d399;">在线</strong> · 显存空闲 ${e.vram_free_gb || 0} / ${e.vram_total_gb || 0} GB</div>
          <div>本地视频模型：FL2VA <code>${escHtml(e.fl2va_model || "未安装")}</code> · Ref2VA <code>${escHtml(e.ref2va_model || "未安装")}</code> · LoRA <code>${escHtml(e.lora_4step || e.lora_8step || "未安装")}</code></div>
        `
        : `<div>4090 视频引擎 (<code>${escHtml(e.comfy_url || "http://127.0.0.1:8188")}</code>)：<span style="color:#94a3b8;">未在线</span></div>`;
      infoEl.innerHTML = `<div>当前激活策略：${activeModeText}</div>` + localImgHtml + localHtml + cloudHtml;
    }
  }

  function renderAll({ autoPlay = true, forcePlay = false } = {}) {
    renderStage({ autoPlay, forcePlay });
    renderPlayTab();
    renderCardsTab();
    renderTreeTab();
    renderEnginePanel();
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll("#h3sTabs button").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tab);
    });
    document.querySelectorAll(".h3s-tab-pane").forEach((p) => {
      p.classList.toggle("active", p.dataset.pane === tab);
    });
  }

  async function pollJob(jobId, onProgress = null) {
    state.activeJobId = jobId;
    while (true) {
      const d = await apiJson(`/api/h3story/jobs/${encodeURIComponent(jobId)}`);
      const job = d.job;
      if (!job) throw new Error("任务已丢失");
      if (typeof onProgress === "function") {
        onProgress(job);
      }
      if (job.status === "done") {
        state.activeJobId = null;
        return job;
      }
      if (job.status === "error") {
        state.activeJobId = null;
        throw new Error(job.error || job.message || "生成失败");
      }
      showStatus(`${job.message || "正在加载剧情视频..."} (${job.elapsed_s || 0}s)`, false, true);
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  async function generateCurrentImage(overridePrompt = "") {
    const node = currentNode();
    if (!node || state.loading) return;
    const pref = state.config.default_engine || "auto";
    const useCloudImg = pref === "minimax_cloud" || (pref === "auto" && !state.engines?.can_local_image);
    const engHint = useCloudImg ? "商用 MiniMax 生图接口" : "4090 本地 MiniMax H3 Image";
    try {
      setLoading({
        kind: "image",
        choiceText: "",
        nextChapter: node.chapter || "",
        step: 2,
        progress: 20,
        message: `正在调用${engHint}绘制 9:16 分镜静图...`,
        startedAt: Date.now(),
      });
      showStatus(`正在提交${engHint} (9:16 分镜静图)...`, false, true);
      const res = await apiJson(
        `/api/h3story/stories/${encodeURIComponent(state.storyId)}/nodes/${encodeURIComponent(node.id)}/generate-image`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            quality: state.config.default_quality || "fast",
            engine: state.config.default_engine || "auto",
            prompt_override: overridePrompt || ($("h3sPromptImage")?.value || "").trim(),
            comfy_url: state.config.comfy_url || "",
            image_comfy_url: state.config.image_comfy_url || "",
            use_prev_last_frame: state.config.use_prev_last_frame !== false,
          }),
        }
      );
      const job = await pollJob(res.job.id, (j) => {
        setLoading({ progress: j.progress || 50, message: j.message || "正在绘制 9:16 分镜图..." });
      });
      await loadStory(state.storyId, { autoPlay: false });
      state.viewMedia = "image";
      clearLoading();
      renderStage({ autoPlay: false });
      showStatus(`✅ ${job.message || "9:16 分镜图已生成"}`);
      return job;
    } catch (err) {
      clearLoading();
      showStatus(`分镜图生成失败：${err.message}`, true);
      throw err;
    }
  }

  async function generateCurrentVideo(overridePrompt = "") {
    const node = currentNode();
    if (!node || state.loading) return;
    const { res: targetRes, dur: targetDur } = getTargetSpec();
    const engHint = isCloudActive()
      ? `商用 ${state.config.cloud_video_model || "MiniMax-H3-Highspeed"}`
      : "本地 MiniMax H3";
    try {
      const vidEl = $("h3sStageVideo");
      if (vidEl) {
        try { vidEl.pause(); } catch (_) {}
      }
      setLoading({
        kind: "video",
        choiceText: "",
        nextChapter: node.chapter || "",
        step: 2,
        progress: 16,
        message: `正在调用 ${engHint} 生成 ${targetRes} · ${targetDur}秒有声剧情视频...`,
        startedAt: Date.now(),
      });
      showStatus(`正在调用 ${engHint} 生成本幕 ${targetRes} · ${targetDur}秒有声剧情视频...`, false, true);

      const resp = await apiJson(
        `/api/h3story/stories/${encodeURIComponent(state.storyId)}/nodes/${encodeURIComponent(node.id)}/generate-video`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            quality: state.config.default_quality || "fast",
            video_mode: state.config.default_video_mode || "fl2va",
            engine: state.config.default_engine || "auto",
            cloud_video_model: state.config.cloud_video_model || "MiniMax-H3-Highspeed",
            video_duration: targetDur,
            video_resolution: targetRes,
            prompt_override: overridePrompt || ($("h3sPromptVideo")?.value || "").trim(),
            comfy_url: state.config.comfy_url || "",
            use_prev_last_frame: state.config.use_prev_last_frame !== false,
          }),
        }
      );

      const job = await pollJob(resp.job.id, (j) => {
        setLoading({
          step: j.stage === "downloading" ? 3 : 2,
          progress: typeof j.progress === "number" ? j.progress : 45,
          message: j.message || `正在渲染 ${targetRes} · ${targetDur}秒有声剧情视频...`,
        });
      });

      setLoading({ step: 3, progress: 96, message: "视频生成完成，正在准备播放..." });
      const freshStory = await fetchStoryData(state.storyId);
      const updatedNode = freshStory.nodes?.[node.id];
      if (updatedNode?.video_url) {
        await preloadVideoUrl(updatedNode.video_url);
      }

      state.story = freshStory;
      state.viewMedia = "video";
      state.videoEnded = false;
      if (updatedNode) {
        state.playedVideoKeys.delete(getVideoKey(updatedNode));
      }
      clearLoading();
      renderAll({ autoPlay: true, forcePlay: true });
      showStatus(`✅ ${job.message || `${targetRes} · ${targetDur}s 剧情视频已就绪，正在播放`}`);
      return job;
    } catch (err) {
      clearLoading();
      showStatus(`视频生成失败：${err.message}`, true);
      throw err;
    }
  }

  async function advanceStory(choiceText, choiceIdx = null) {
    const text = (choiceText || "").trim();
    if (!text || state.advancing || state.loading) return;

    const prevNode = currentNode();
    const { res: targetRes, dur: targetDur } = getTargetSpec();
    const autoMedia = $("h3sQuickAutoMedia")?.value || state.config.auto_generate_media || "video";

    state.advancing = true;
    state.selectedChoiceIdx = choiceIdx;
    state.videoEnded = false;

    // 暂停当前正在播的视频，保留当前画面在加载遮罩后作为自然转场背景
    const vidEl = $("h3sStageVideo");
    if (vidEl) {
      try { vidEl.pause(); } catch (_) {}
    }

    setLoading({
      kind: "advance",
      choiceText: text,
      nextChapter: "",
      step: 1,
      progress: 12,
      message: "正在根据你的选择推演下一幕剧情与对白...",
      startedAt: Date.now(),
    });
    showStatus(`🎬 正在响应你的选择「${text.slice(0, 22)}」并加载下一幕剧情...`, false, true);

    try {
      const llm = (typeof getLlmConfig === "function" ? getLlmConfig() : {}) || {};
      const res = await apiJson(`/api/h3story/stories/${encodeURIComponent(state.storyId)}/advance`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          choice_text: text,
          parent_node_id: prevNode ? prevNode.id : null,
          llm_url: llm.llm_url || "",
          llm_model: llm.llm_model || "",
          api_key: llm.api_key || "",
          auto_media: autoMedia,
          quality: state.config.default_quality || "fast",
          video_mode: state.config.default_video_mode || "fl2va",
          engine: state.config.default_engine || "auto",
          cloud_video_model: state.config.cloud_video_model || "MiniMax-H3-Highspeed",
          video_duration: targetDur,
          video_resolution: targetRes,
          comfy_url: state.config.comfy_url || "",
          image_comfy_url: state.config.image_comfy_url || "",
          use_prev_last_frame: state.config.use_prev_last_frame !== false,
        }),
      });

      const activeJob = res.media_job || res.video_job || res.image_job;
      const nextChapter = res.node?.chapter || "下一幕剧情";
      const isImgOnly = autoMedia === "image" && !!res.image_job && !res.video_job;

      if (activeJob && activeJob.id) {
        // 关键体验：剧情与视频未加载完毕前，保持明确的加载遮罩，不提前跳到空白页或下一轮选项！
        setLoading({
          step: 2,
          progress: 22,
          nextChapter,
          message: isImgOnly
            ? "剧情已推演完成，正在调用 4090 MiniMax H3 Image 绘制 9:16 分镜图..."
            : `剧情已推演完成，正在生成 ${targetRes} · ${targetDur}秒有声剧情视频...`,
        });

        try {
          const doneJob = await pollJob(activeJob.id, (j) => {
            const stg = j.stage === "downloading" ? 3 : 2;
            const prog = typeof j.progress === "number" ? Math.max(24, j.progress) : 48;
            setLoading({
              step: stg,
              progress: prog,
              nextChapter,
              message: j.message || (isImgOnly ? "正在渲染 9:16 分镜图..." : `正在渲染 ${targetRes} · ${targetDur}秒有声剧情视频...`),
            });
          });

          setLoading({
            step: 3,
            progress: 96,
            nextChapter,
            message: isImgOnly ? "下一幕 9:16 分镜图就绪，正在切入画面..." : "下一幕剧情视频加载完成，正在无缝切入播放...",
          });

          const freshStory = await fetchStoryData(state.storyId);
          const freshNode = freshStory.nodes?.[res.node.id] || freshStory.nodes?.[freshStory.current_node_id];
          if (freshNode?.video_url) {
            await preloadVideoUrl(freshNode.video_url);
          }

          state.story = freshStory;
          state.viewMedia = freshNode?.video_url ? "video" : freshNode?.image_url ? "image" : "auto";
          state.videoEnded = false;
          if (freshNode) {
            state.playedVideoKeys.delete(getVideoKey(freshNode));
          }
          state.advancing = false;
          state.selectedChoiceIdx = null;
          clearLoading();
          renderAll({ autoPlay: true, forcePlay: true });
          renderStorySelector();
          showStatus(`✅ 剧情继续 · ${nextChapter}（${doneJob.message || `${targetRes}·${targetDur}s 已就绪`}）`);
          return;
        } catch (mErr) {
          // 视频生成出错时，仍切入新剧情文本并给出舞台一键重试按钮，不丢失剧情进度
          state.story = res.story;
          state.viewMedia = "auto";
          state.advancing = false;
          state.selectedChoiceIdx = null;
          clearLoading();
          renderAll({ autoPlay: false });
          const phTitle = $("h3sPlaceholderTitle");
          const phSub = $("h3sPlaceholderSub");
          if (phTitle) phTitle.textContent = "本幕视频加载失败";
          if (phSub) phSub.textContent = mErr.message || "可点击下方按钮重新加载本幕 480P·10s 视频";
          showStatus(`剧情已推进，但视频加载失败：${mErr.message}`, true);
          return;
        }
      }

      // 仅文字推进模式（auto_media === "none"）
      state.story = res.story;
      state.viewMedia = "auto";
      state.advancing = false;
      state.selectedChoiceIdx = null;
      clearLoading();
      renderAll({ autoPlay: false });
      showStatus(`✅ 剧情已推进至「${nextChapter}」（纯文字模式，可点左侧按钮生成 ${targetRes}·${targetDur}s 剧情视频）`);
    } catch (err) {
      state.advancing = false;
      state.selectedChoiceIdx = null;
      clearLoading();
      renderPlayTab();
      showStatus(`剧情推进失败：${err.message}`, true);
    }
  }

  function replayCurrentVideo() {
    const vidEl = $("h3sStageVideo");
    const node = currentNode();
    if (!vidEl || !node?.video_url) return;
    disableVideoLoop(vidEl);
    state.playedVideoKeys.delete(getVideoKey(node));
    state.viewMedia = "video";
    state.videoEnded = false;
    $("h3sEndedBanner")?.classList.remove("active");
    $("h3sChoicesCard")?.classList.remove("is-awaiting");
    renderStage({ autoPlay: false });
    try {
      vidEl.currentTime = 0;
    } catch (_) {}
    tryPlayStageVideo(vidEl, node);
  }

  function bindEvents() {
    document.querySelectorAll("#h3sTabs button").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    // 视频播放生命周期：严禁循环，播完即停并提醒用户做出选择
    const vidEl = $("h3sStageVideo");
    if (vidEl) {
      disableVideoLoop(vidEl);
      vidEl.addEventListener("playing", () => {
        disableVideoLoop(vidEl);
        state.videoEnded = false;
        $("h3sPlayGate")?.classList.remove("active");
        $("h3sEndedBanner")?.classList.remove("active");
        $("h3sChoicesCard")?.classList.remove("is-awaiting");
      });
      vidEl.addEventListener("ended", () => {
        disableVideoLoop(vidEl);
        try { vidEl.pause(); } catch (_) {}
        if (state.loading) return;
        const node = currentNode();
        const vKey = getVideoKey(node);
        if (vKey) state.playedVideoKeys.add(vKey);
        state.videoEnded = true;
        $("h3sEndedBanner")?.classList.add("active");
        $("h3sChoicesCard")?.classList.add("is-awaiting");
        showStatus(`✨ ${node?.chapter || "本幕"}播放完毕 · 请在「我的选择」中决定下一步剧情走向`);
      });
    }

    $("h3sPlayGate")?.addEventListener("click", () => {
      const node = currentNode();
      if (vidEl && node?.video_url) {
        state.playedVideoKeys.delete(getVideoKey(node));
        state.videoEnded = false;
        tryPlayStageVideo(vidEl, node);
      }
    });
    $("h3sBtnReplay")?.addEventListener("click", replayCurrentVideo);
    $("h3sBtnReplayBanner")?.addEventListener("click", replayCurrentVideo);
    $("h3sBtnRetryStageVideo")?.addEventListener("click", () => generateCurrentVideo().catch(() => {}));

    $("h3sStorySelect")?.addEventListener("change", async (e) => {
      if (state.loading) return;
      await loadStory(e.target.value, { autoPlay: true });
      showStatus(`已切换存档：${state.story?.title || ""}`);
    });

    $("h3sBtnResetDemo")?.addEventListener("click", async () => {
      if (state.loading) return;
      if (!confirm("确认重置默认示例《雨夜钟楼：雾港谜影》回到开场视频？")) return;
      const res = await apiJson("/api/h3story/stories/reset-demo", { method: "POST" });
      state.storyId = res.story.id;
      state.story = res.story;
      state.stories = res.stories || state.stories;
      state.viewMedia = "auto";
      state.videoEnded = false;
      state.playedVideoKeys.clear();
      renderStorySelector();
      renderAll({ autoPlay: true, forcePlay: true });
      showStatus("↺ 已回到序幕开场视频，重新开始你的互动影游之旅！");
    });

    $("h3sBtnNewStory")?.addEventListener("click", () => {
      $("h3sNewStoryModal")?.classList.add("open");
    });
    $("h3sBtnCancelNewStory")?.addEventListener("click", () => {
      $("h3sNewStoryModal")?.classList.remove("open");
    });
    $("h3sBtnConfirmNewStory")?.addEventListener("click", async () => {
      const title = ($("h3sNewTitle")?.value || "").trim() || "我的互动影游";
      const genre = ($("h3sNewGenre")?.value || "").trim() || "互动影游 · 9:16";
      const premise = ($("h3sNewPremise")?.value || "").trim();
      const copyCards = $("h3sNewCopyCards")?.checked !== false;
      try {
        const res = await apiJson("/api/h3story/stories", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title, genre, premise, copy_default_cards: copyCards }),
        });
        state.storyId = res.story.id;
        state.story = res.story;
        state.stories = res.stories || [];
        $("h3sNewStoryModal")?.classList.remove("open");
        renderStorySelector();
        renderAll({ autoPlay: false });
        showStatus(`✨ 已创建《${res.story.title}》！点击左侧「生成本幕视频」即可拍摄开场 480P·10s 视频。`);
      } catch (err) {
        showStatus(err.message, true);
      }
    });

    $("h3sBtnViewVideo")?.addEventListener("click", () => {
      state.viewMedia = "video";
      renderStage({ autoPlay: false });
    });
    $("h3sBtnViewImage")?.addEventListener("click", () => { state.viewMedia = "image"; renderStage({ autoPlay: false }); });
    $("h3sBtnToggleSub")?.addEventListener("click", () => {
      state.showSubtitles = !state.showSubtitles;
      $("h3sBtnToggleSub").textContent = state.showSubtitles ? "字幕: 开" : "字幕: 关";
      renderStage({ autoPlay: false });
    });

    $("h3sBtnGenImage")?.addEventListener("click", () => generateCurrentImage().catch(() => {}));
    $("h3sBtnGenVideo")?.addEventListener("click", () => generateCurrentVideo().catch(() => {}));
    $("h3sBtnBackAvatar")?.addEventListener("click", () => {
      if (typeof onExitToAvatar === "function") onExitToAvatar();
    });

    $("h3sBtnCustomSend")?.addEventListener("click", () => {
      const inp = $("h3sCustomInput");
      const val = (inp?.value || "").trim();
      if (!val || state.loading || state.advancing) return;
      inp.value = "";
      advanceStory(val, null);
    });
    $("h3sCustomInput")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") $("h3sBtnCustomSend")?.click();
    });

    $("h3sQuickAutoMedia")?.addEventListener("change", async (e) => {
      try {
        const res = await apiJson("/api/h3story/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ auto_generate_media: e.target.value }),
        });
        state.config = res.config;
        renderEnginePanel();
      } catch (_) {}
    });

    // 卡牌编辑器
    $("h3sBtnCancelCard")?.addEventListener("click", () => $("h3sCardEditor")?.classList.remove("open"));
    $("h3sBtnSaveCard")?.addEventListener("click", async () => {
      const type = $("h3sCardEditType").value;
      const payload = {
        card_type: type,
        id: $("h3sCardEditId").value,
        name: $("h3sCardEditName").value.trim(),
        image_url: $("h3sCardEditImgUrl").value.trim(),
        enabled: true,
      };
      if (type === "character") {
        payload.role = $("h3sCardEditSub").value.trim();
        payload.appearance = $("h3sCardEditVisual").value.trim();
        payload.personality = $("h3sCardEditExtra").value.trim();
        payload.voice_desc = $("h3sCardEditVoice").value.trim();
      } else {
        payload.location_tag = $("h3sCardEditSub").value.trim();
        payload.visual_desc = $("h3sCardEditVisual").value.trim();
        payload.mood = $("h3sCardEditExtra").value.trim();
      }
      try {
        const res = await apiJson(`/api/h3story/stories/${encodeURIComponent(state.storyId)}/cards`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        state.story = res.story;
        $("h3sCardEditor")?.classList.remove("open");
        renderAll({ autoPlay: false });
        showStatus(`✅ 已保存卡片「${res.card.name}」`);
      } catch (err) {
        showStatus(err.message, true);
      }
    });

    // 上传卡图
    $("h3sFileCardUpload")?.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      const type = e.target.dataset.cardType || "character";
      const cid = e.target.dataset.cardId || "";
      const fd = new FormData();
      fd.append("file", file);
      try {
        showStatus("正在上传卡片图片...", false, true);
        const up = await apiJson(
          `/api/h3story/stories/${encodeURIComponent(state.storyId)}/cards/upload?card_type=${encodeURIComponent(type)}`,
          { method: "POST", body: fd }
        );
        const pool = type === "character" ? state.story.cards.characters : state.story.cards.environments;
        const target = pool.find((x) => x.id === cid);
        if (target) {
          const saved = await apiJson(`/api/h3story/stories/${encodeURIComponent(state.storyId)}/cards`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...target, card_type: type, image_url: up.image_url }),
          });
          state.story = saved.story;
          renderAll({ autoPlay: false });
        }
        showStatus("✅ 卡片图片已更新！");
      } catch (err) {
        showStatus(`上传失败：${err.message}`, true);
      }
    });

    // 顶部一键切换本地 H3 / 商用 MiniMax / 自动
    document.querySelectorAll("#h3sQuickEngineSwitch button[data-engine]").forEach((btn) => {
      btn.addEventListener("click", () => quickSwitchEngine(btn.dataset.engine));
    });
    $("h3sEngineBadge")?.addEventListener("click", () => switchTab("engine"));

    // 商用 MiniMax API Key / 接口地址保存与连通性测速
    $("h3sBtnSaveMinimaxKey")?.addEventListener("click", async () => {
      const key = ($("h3sInpMinimaxKey")?.value || "").trim();
      const baseUrl = ($("h3sInpMinimaxBaseUrl")?.value || "").trim();
      const cloudModel = $("h3sSelCloudModel")?.value || "MiniMax-H3-Highspeed";
      const stEl = $("h3sMinimaxKeyStatus");
      if (!key && !baseUrl) {
        if (stEl) {
          stEl.style.color = "#fbbf24";
          stEl.textContent = "请输入商用 MiniMax API Key 或接口地址后再保存";
        }
        return;
      }
      $("h3sBtnSaveMinimaxKey").disabled = true;
      try {
        const body = { default_video_model: cloudModel };
        if (key) body.api_key = key;
        if (baseUrl) body.base_url = baseUrl;
        const d = await apiJson("/api/minimax/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if ($("h3sInpMinimaxKey")) $("h3sInpMinimaxKey").value = "";
        await refreshStatusAndStories();
        if (stEl) {
          stEl.style.color = "#34d399";
          stEl.textContent = `✅ 已保存 (${d.api_key_masked || "已配置"} · ${d.base_url || baseUrl})`;
        }
        showStatus("✅ 商用 MiniMax 接口配置已保存并同步！");
      } catch (err) {
        if (stEl) {
          stEl.style.color = "#f87171";
          stEl.textContent = `❌ 保存失败: ${err.message}`;
        }
        showStatus(`保存商用 Key 失败：${err.message}`, true);
      } finally {
        $("h3sBtnSaveMinimaxKey").disabled = false;
      }
    });

    $("h3sBtnTestMinimaxKey")?.addEventListener("click", async () => {
      const key = ($("h3sInpMinimaxKey")?.value || "").trim();
      const baseUrl = ($("h3sInpMinimaxBaseUrl")?.value || "").trim();
      const stEl = $("h3sMinimaxKeyStatus");
      $("h3sBtnTestMinimaxKey").disabled = true;
      if (stEl) {
        stEl.style.color = "#93c5fd";
        stEl.textContent = "⏳ 正在测试商用 MiniMax 接口连通性...";
      }
      try {
        const d = await apiJson("/api/minimax/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ api_key: key, base_url: baseUrl }),
        });
        if (stEl) {
          stEl.style.color = d.ok ? "#34d399" : "#f87171";
          stEl.textContent = d.ok ? `✅ ${d.message || "连通正常"}` : `❌ ${d.detail || "连通性测试失败"}`;
        }
        showStatus(d.ok ? "✅ 商用 MiniMax 接口连通正常！" : `❌ 商用接口测试失败：${d.detail || ""}`, !d.ok);
      } catch (err) {
        if (stEl) {
          stEl.style.color = "#f87171";
          stEl.textContent = `❌ 测试异常: ${err.message}`;
        }
      } finally {
        $("h3sBtnTestMinimaxKey").disabled = false;
      }
    });

    // 引擎与视频参数设置保存
    $("h3sBtnSaveEngine")?.addEventListener("click", async () => {
      try {
        showStatus("正在保存设置并检测本地/商用 MiniMax 引擎...", false, true);
        const newKey = ($("h3sInpMinimaxKey")?.value || "").trim();
        const newBaseUrl = ($("h3sInpMinimaxBaseUrl")?.value || "").trim();
        const cloudModel = $("h3sSelCloudModel")?.value || "MiniMax-H3-Highspeed";
        if (newKey || newBaseUrl) {
          const mmBody = { default_video_model: cloudModel };
          if (newKey) mmBody.api_key = newKey;
          if (newBaseUrl) mmBody.base_url = newBaseUrl;
          await apiJson("/api/minimax/config", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(mmBody),
          });
          if ($("h3sInpMinimaxKey")) $("h3sInpMinimaxKey").value = "";
        }
        const res = await apiJson("/api/h3story/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            comfy_url: $("h3sInpComfyUrl").value.trim(),
            image_comfy_url: ($("h3sInpImageComfyUrl")?.value || "").trim(),
            video_resolution: $("h3sSelResolution")?.value || "480P",
            video_duration: Number($("h3sSelDuration")?.value || 10),
            default_quality: $("h3sSelQuality").value,
            default_video_mode: $("h3sSelVideoMode").value,
            default_engine: $("h3sSelEnginePref").value,
            cloud_video_model: cloudModel,
            auto_generate_media: $("h3sSelAutoMedia").value,
            use_prev_last_frame: $("h3sChkPrevFrame").checked,
            free_vram_after: $("h3sChkFreeVram").checked,
          }),
        });
        state.config = res.config;
        state.engines = res.engines;
        if (res.minimax) state.minimax = res.minimax;
        renderEngineBadge();
        renderEnginePanel();
        renderPlayTab();
        renderStage({ autoPlay: false });
        const modeTxt =
          state.config.default_engine === "minimax_cloud"
            ? `商用 ${state.config.cloud_video_model || "MiniMax-H3-Highspeed"}`
            : state.config.default_engine === "comfy_local"
            ? "本地 ComfyUI H3"
            : "自动（本地优先/商用兜底）";
        showStatus(
          `✅ 设置已保存（${modeTxt} · ${state.config.video_resolution || "480P"} · ${state.config.video_duration || 10}秒/幕）`
        );
      } catch (err) {
        showStatus(err.message, true);
      }
    });
  }

  async function enter() {
    const wasActive = state.active;
    state.active = true;
    document.body.classList.add("h3-story-active");
    if (!state.initialized) {
      state.initialized = true;
      bindEvents();
      const savedId = localStorage.getItem("h3story_active_id");
      if (savedId) state.storyId = savedId;
    }
    if (wasActive && state.story) {
      return;
    }
    try {
      await refreshStatusAndStories();
      try {
        await loadStory(state.storyId, { autoPlay: true });
      } catch (_) {
        await loadStory("demo_rainy_clocktower", { autoPlay: true });
      }
      const { res, dur } = getTargetSpec();
      showStatus(`就绪 · 正在呈现开场剧情（点击「我的选择」将加载下一幕 ${res} · ${dur}秒有声视频）`);
    } catch (err) {
      showStatus(`初始化失败：${err.message}`, true);
    }
  }

  function leave() {
    state.active = false;
    document.body.classList.remove("h3-story-active");
    const vidEl = $("h3sStageVideo");
    if (vidEl) {
      try { vidEl.pause(); } catch (_) {}
    }
  }

  return { enter, leave, isActive: () => state.active };
}
