/* RPG Controller: Hero Creation, Turn-Based Battles, Boss Altar, Shop, Codex & World Gate */

import { api } from "./api.js";
import { escapeHtml, renderPythonSnippet, renderSimpleMarkdown, safeSetHTML } from "./sanitize.js?v=3";
import { RpgAudio } from "./rpg_audio.js";
import { createSpriteBank, pickBossForChapter, pickChapterBiome } from "./rpg_sprites.js";
import { RpgWorld } from "./rpg_world.js";

const $ = (id) => document.getElementById(id);

export function createRpgController(hooks) {
  const audio = new RpgAudio();
  const sprites = createSpriteBank();

  const rpgState = {
    profile: null,
    classes: [],
    shopItems: [],
    bestiaryCatalog: [],
    badgesCatalog: [],
    world: null,
    selectedClass: "mage",
    shopTab: "consumable",
    codexTab: "hero",
    activeBattle: null, // { chapter, biome, isElite, monsterId, monsterName, entityId, queue, idx, enemyHp, enemyMaxHp, eliminated: Set, answered: null }
    activeBoss: null, // { chapter, biome, problemId, problemTitle, bossId, bossName }
    pendingDefeatReason: "",
    dpadVisible: false,
  };

  function getMonsterMeta(monsterId) {
    return rpgState.bestiaryCatalog.find((b) => b.id === monsterId) || {
      id: monsterId,
      name: monsterId === "mon_wraith" ? "Gotcha Phantom" : "Dungeon Monster",
      sprite: `/static/assets/rpg/${monsterId || "mon_slime"}.png`,
      tier: "Common",
    };
  }

  function showBannerToast(msg, tone = "") {
    hooks.showToast?.(msg, tone);
  }

  // =========================================================================
  // FULLSCREEN DIALOG CONTROLS
  // =========================================================================
  function syncDialogFullscreenButton(dlg) {
    const btn = dlg?.querySelector("[data-dialog-fullscreen]");
    if (!btn) return;
    const on = dlg.classList.contains("is-fullscreen");
    btn.setAttribute("aria-pressed", String(on));
    btn.setAttribute("aria-label", on ? "Exit fullscreen" : "Enter fullscreen");
    btn.title = on ? "Exit fullscreen (Esc)" : "Enter fullscreen";
    const icon = btn.querySelector(".rpg-fs-icon");
    const label = btn.querySelector(".rpg-fs-label");
    if (icon) icon.textContent = on ? "🗗" : "⛶";
    if (label) label.textContent = on ? "Exit Fullscreen" : "Fullscreen";
  }

  function setDialogFullscreen(dlg, on) {
    if (!dlg) return;
    const next = Boolean(on);
    if (dlg.classList.contains("is-fullscreen") === next) return;
    dlg.classList.toggle("is-fullscreen", next);
    syncDialogFullscreenButton(dlg);
    if (dlg.id === "dlg-rpg-battle") {
      requestAnimationFrame(() => {
        const scroll = $("rpg-battle-scroll");
        if (scroll) scroll.scrollTop = rpgState.activeBattle?.answered ? scroll.scrollHeight : 0;
      });
    }
  }

  function ensureDialogFullscreenControls() {
    for (const dlg of document.querySelectorAll(".rpg-dialog")) {
      if (dlg.id === "dlg-rpg-defeat") continue;
      const head = dlg.querySelector(".rpg-dlg-head");
      if (!head) continue;
      const title = head.querySelector(".rpg-dlg-title");
      let actions = head.querySelector(".rpg-dlg-head-actions");
      if (!actions) {
        actions = document.createElement("div");
        actions.className = "rpg-dlg-head-actions";
        for (const child of [...head.children]) {
          if (child !== title) actions.appendChild(child);
        }
        head.appendChild(actions);
      }
      let btn = actions.querySelector("[data-dialog-fullscreen]");
      if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.className = "rpg-tb-btn rpg-fullscreen-btn";
        btn.dataset.dialogFullscreen = dlg.id;
        btn.innerHTML = '<span class="rpg-fs-icon" aria-hidden="true">⛶</span><span class="rpg-fs-label">Fullscreen</span>';
        actions.prepend(btn);
      }
      if (!btn.dataset.fsBound) {
        btn.dataset.fsBound = "1";
        btn.addEventListener("click", () => {
          audio.playBlip();
          setDialogFullscreen(dlg, !dlg.classList.contains("is-fullscreen"));
        });
      }
      if (!dlg.dataset.fsBound) {
        dlg.dataset.fsBound = "1";
        dlg.addEventListener("cancel", (e) => {
          // First Escape exits fullscreen; a second Escape closes the dialog.
          if (dlg.classList.contains("is-fullscreen")) {
            e.preventDefault();
            setDialogFullscreen(dlg, false);
          }
        });
        dlg.addEventListener("close", () => {
          if (dlg.id === "dlg-rpg-battle") {
            // Remember the player's battle fullscreen choice for the next battle.
            const scroll = $("rpg-battle-scroll");
            if (scroll) scroll.scrollTop = 0;
          } else if (dlg.classList.contains("is-fullscreen")) {
            setDialogFullscreen(dlg, false);
          }
        });
      }
      syncDialogFullscreenButton(dlg);
    }
  }

  function syncAudioFromProfile() {
    if (!rpgState.profile) return;
    audio.setPrefs(rpgState.profile.audio_sfx, rpgState.profile.audio_bgm);
    const sfxBtn = $("btn-rpg-sfx");
    const bgmBtn = $("btn-rpg-bgm");
    if (sfxBtn) {
      sfxBtn.textContent = rpgState.profile.audio_sfx ? "🔊 SFX" : "🔇 SFX";
      sfxBtn.classList.toggle("is-active", rpgState.profile.audio_sfx);
    }
    if (bgmBtn) {
      bgmBtn.textContent = rpgState.profile.audio_bgm ? "🎵 BGM" : "🎵 Mute";
      bgmBtn.classList.toggle("is-active", rpgState.profile.audio_bgm);
    }
  }

  function renderHeroHud() {
    const p = rpgState.profile;
    if (!p) return;
    const isRpgTheme = document.documentElement.dataset.theme === "rpg";
    const hud = $("sidebar-hero-hud");
    if (hud) hud.classList.toggle("hidden", !isRpgTheme);

    // Sidebar compact HUD
    if ($("hud-hero-portrait")) $("hud-hero-portrait").src = p.sprite;
    if ($("hud-pet-mini")) {
      $("hud-pet-mini").src = p.pet_sprite || "";
      $("hud-pet-mini").classList.toggle("hidden", !p.pet_sprite);
    }
    if ($("hud-hero-name")) $("hud-hero-name").textContent = p.hero_name;
    if ($("hud-hero-lv")) $("hud-hero-lv").textContent = `LV.${p.level} · ${p.class_name}`;
    if ($("hud-hp-fill")) {
      $("hud-hp-fill").style.width = `${p.hp_pct}%`;
      $("hud-hp-fill").className = `hud-bar-fill ${p.hp_pct <= 30 ? "is-hp-low" : "is-hp"}`;
    }
    if ($("hud-hp-text")) $("hud-hp-text").textContent = `${p.hp}/${p.max_hp}`;
    if ($("hud-xp-fill")) $("hud-xp-fill").style.width = `${p.xp_pct}%`;
    if ($("hud-xp-text")) $("hud-xp-text").textContent = `${p.xp}/${p.xp_to_next}`;
    if ($("hud-gold-text")) $("hud-gold-text").textContent = `💰 ${p.gold} G`;
    if ($("hud-streak-text")) $("hud-streak-text").textContent = `🔥 ${p.streak}`;

    // World toolbar quick chips
    if ($("rpg-tb-hp")) $("rpg-tb-hp").textContent = `❤️ ${p.hp}/${p.max_hp}`;
    if ($("rpg-tb-gold")) $("rpg-tb-gold").textContent = `💰 ${p.gold}G`;
    if ($("rpg-tb-lv")) $("rpg-tb-lv").textContent = `LV.${p.level}`;

    // Update contextual banners (Boss / Shrine / Arena)
    updateBossBanner();
    updateShrineBanner();
    updateArenaBanner();

    rpgState.world?.setHeroAppearance(p);
    syncAudioFromProfile();
  }

  function applyStatePayload(payload) {
    if (!payload) return;
    if (payload.profile) rpgState.profile = payload.profile;
    if (payload.classes) rpgState.classes = payload.classes;
    if (payload.shop_items) rpgState.shopItems = payload.shop_items;
    if (payload.bestiary_catalog) rpgState.bestiaryCatalog = payload.bestiary_catalog;
    if (payload.badges_catalog) rpgState.badgesCatalog = payload.badges_catalog;
    renderHeroHud();
  }

  async function refreshState() {
    const data = await api.getRpgState();
    applyStatePayload(data);
    return rpgState.profile;
  }

  function initWorldIfNeeded() {
    if (rpgState.world) return;
    const canvas = $("rpg-canvas");
    if (!canvas) return;
    rpgState.world = new RpgWorld(canvas, sprites, audio, {
      onZoneChange: (info) => {
        if ($("rpg-zone-badge")) $("rpg-zone-badge").textContent = info.badge;
        if ($("rpg-zone-title")) $("rpg-zone-title").textContent = info.title;
        if ($("rpg-zone-sub")) $("rpg-zone-sub").textContent = info.sub;
        const btnReturn = $("btn-rpg-return-town");
        if (btnReturn) btnReturn.classList.toggle("hidden", info.mode === "town");
      },
      onDungeonStats: (stats) => {
        const pill = $("rpg-dungeon-stats-pill");
        if (!pill) return;
        if (!stats) {
          pill.classList.add("hidden");
          return;
        }
        pill.classList.remove("hidden");
        safeSetHTML(pill, `<span>👾 ${stats.mobsLeft} left</span><span>📦 ${stats.chestsLeft} chests</span>`);
      },
      onNearestTarget: (target) => {
        const prompt = $("rpg-interact-prompt");
        if (!prompt) return;
        if (!target) {
          prompt.classList.add("hidden");
          return;
        }
        prompt.classList.remove("hidden");
        prompt.textContent = `[E] ${target.label}`;
      },
      onTownAction: (action) => handleTownAction(action),
      onEncounter: (enc) => startMonsterBattle(enc),
      onChestOpen: (chestId, chapterId, cx, cy) => handleChestOpen(chestId, chapterId, cx, cy),
      onBossAltar: (chapter, biome) => openBossAltar(chapter, biome),
    });
    if (rpgState.profile) rpgState.world.setHeroAppearance(rpgState.profile);
  }

  function handleTownAction(action) {
    audio.playConfirm();
    if (action === "shrine") hooks.switchView?.("mistakes");
    else if (action === "library") hooks.switchView?.("chapters");
    else if (action === "arena") hooks.switchView?.("exam");
    else if (action === "shop") openShopModal();
    else if (action === "codex") openCodexModal("hero");
    else if (action === "gate") openWorldGateModal();
  }

  // =========================================================================
  // HERO CREATION
  // =========================================================================
  function openHeroCreateModal() {
    const dlg = $("dlg-rpg-hero-create");
    if (!dlg) return;
    rpgState.selectedClass = rpgState.profile?.hero_class || "mage";
    if ($("rpg-hero-name-input")) {
      $("rpg-hero-name-input").value = rpgState.profile?.hero_name && rpgState.profile.hero_name !== "Apprentice"
        ? rpgState.profile.hero_name
        : "";
    }
    renderHeroCreateClasses();
    if (!dlg.open) dlg.showModal();
  }

  function renderHeroCreateClasses() {
    const grid = $("rpg-class-grid");
    if (!grid) return;
    grid.replaceChildren();
    for (const c of rpgState.classes) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = `rpg-class-card ${rpgState.selectedClass === c.id ? "selected" : ""}`;
      safeSetHTML(
        card,
        `<div class="rpg-class-sprite-wrap"><img src="${c.sprite}" alt="${escapeHtml(c.name)}" class="pixel-img"></div>
         <div class="rpg-class-name">${escapeHtml(c.name)}</div>
         <div class="rpg-class-role">${escapeHtml(c.role)}</div>
         <div class="rpg-class-stats">
           <span>❤️ HP ${c.base_hp}</span><span>⚔️ ATK ${c.base_atk}</span>
           <span>🛡️ DEF ${c.base_def}</span><span>⚡ CRIT ${c.base_crit}%</span>
         </div>
         <div class="rpg-class-passive">${escapeHtml(c.passive_label)}</div>`
      );
      card.addEventListener("click", () => {
        audio.playBlip();
        rpgState.selectedClass = c.id;
        renderHeroCreateClasses();
      });
      grid.appendChild(card);
    }
  }

  async function confirmCreateHero() {
    const name = ($("rpg-hero-name-input")?.value || "").trim() || "PyHero";
    try {
      const res = await api.createRpgHero(name, rpgState.selectedClass);
      applyStatePayload(res);
      audio.playLevelUp();
      $("dlg-rpg-hero-create")?.close();
      showBannerToast(`Welcome to Pythoria, ${res.profile.hero_name} the ${res.profile.class_name}!`, "pass");
      rpgState.world?.spawnFloater("ADVENTURE BEGINS!", "#ffe48a");
    } catch (err) {
      showBannerToast(err.message, "fail");
    }
  }

  // =========================================================================
  // WORLD GATE (CHAPTER DUNGEON SELECTOR)
  // =========================================================================
  function openWorldGateModal() {
    const chapters = hooks.getChapters?.() || [];
    const grid = $("rpg-gate-grid");
    if (!grid) return;
    grid.replaceChildren();
    const defeatedBosses = new Set(rpgState.profile?.defeated_bosses || []);

    if (!chapters.length) {
      safeSetHTML(grid, `<p class="muted-text">No chapters in the active deck yet.</p>`);
    } else {
      chapters.forEach((ch, idx) => {
        const biome = pickChapterBiome(ch, idx);
        const card = document.createElement("button");
        card.type = "button";
        card.className = "rpg-portal-card";
        const codingTotal = ch.coding_total || 0;
        safeSetHTML(
          card,
          `<div class="rpg-portal-banner" style="background-image:url('${biome.backdrop}');"></div>
           <div class="rpg-portal-body">
             <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
               <span class="rpg-zone-badge" style="padding:2px 6px;font-size:8px;">CH ${String(ch.order_index).padStart(2, "0")}</span>
               <span style="font-family:var(--font-pixel);font-size:8.5px;color:#6df5a6;">${Math.round(ch.mastery_pct || 0)}%</span>
             </div>
             <div class="rpg-item-title">${escapeHtml(ch.title)}</div>
             <div style="font-size:11px;color:#b8b0de;">${escapeHtml(biome.name)} · ${ch.mcq_total || 0} MCQs · ${ch.gotcha_total || 0} Gotchas · ${codingTotal} Boss${codingTotal === 1 ? "" : "es"}</div>
           </div>`
        );
        card.addEventListener("click", () => {
          audio.playConfirm();
          $("dlg-rpg-gate")?.close();
          enterChapterDungeon(ch.id);
        });
        grid.appendChild(card);
      });
    }
    const dlg = $("dlg-rpg-gate");
    if (dlg && !dlg.open) dlg.showModal();
  }

  function enterChapterDungeon(chapterId, resetFloor = false) {
    const chapters = hooks.getChapters?.() || [];
    const idx = chapters.findIndex((c) => c.id === chapterId);
    if (idx < 0) return;
    initWorldIfNeeded();
    hooks.switchView?.("rpg-world");
    rpgState.world?.enterDungeon(chapters[idx], idx, rpgState.profile, resetFloor);
  }

  // =========================================================================
  // TREASURE CHEST
  // =========================================================================
  async function handleChestOpen(chestId, chapterId, cx, cy) {
    try {
      const res = await api.rpgClaimChest(chestId, chapterId);
      applyStatePayload(res);
      const ev = res.event || {};
      rpgState.world?.markChestOpened(chestId);
      if (ev.already_opened) {
        showBannerToast("This chest has already been looted.");
        return;
      }
      audio.playChest();
      rpgState.world?.spawnFloater(`+${ev.gold_gained} G · +1 ${ev.item_name}`, "#ffd76a", cx, cy);
      showBannerToast(`Looted ${ev.gold_gained} Gold & 1 ${ev.item_name}!`, "pass");
    } catch (err) {
      showBannerToast(err.message, "fail");
    }
  }

  // =========================================================================
  // TURN-BASED MCQ / ELITE GOTCHA BATTLE
  // =========================================================================
  async function startMonsterBattle({ chapter, biome, isElite, monsterId, entityId }) {
    try {
      const data = await api.getMcqs({
        chapter_id: chapter.id,
        is_gotcha: isElite ? true : undefined,
      });
      let pool = data.items || [];
      if (!pool.length && isElite) {
        const fallback = await api.getMcqs({ chapter_id: chapter.id });
        pool = fallback.items || [];
      }
      if (!pool.length) {
        showBannerToast("No questions in this chapter yet. Add some or generate with AI!");
        return;
      }
      // Prefer unanswered/missed questions first
      const prioritized = [...pool].sort((a, b) => {
        const sa = !a.last_attempt ? 0 : !a.last_attempt.is_correct ? 1 : 2;
        const sb = !b.last_attempt ? 0 : !b.last_attempt.is_correct ? 1 : 2;
        return sa - sb || (Math.random() - 0.5);
      });
      const count = isElite && prioritized.length >= 2 ? 2 : 1;
      const queue = prioritized.slice(0, count);
      const monMeta = getMonsterMeta(monsterId);

      rpgState.activeBattle = {
        chapter,
        biome,
        isElite,
        monsterId,
        monsterName: monMeta.name,
        monsterSprite: monMeta.sprite,
        entityId,
        queue,
        idx: 0,
        enemyHp: count * 100,
        enemyMaxHp: count * 100,
        eliminated: new Set(),
        answered: null,
        finished: false,
      };
      audio.playBossRoar();
      audio.startBgm(isElite ? "boss" : "battle");
      renderBattleModal();
      const dlg = $("dlg-rpg-battle");
      if (dlg && !dlg.open) dlg.showModal();
    } catch (err) {
      showBannerToast(err.message, "fail");
    }
  }

  function spawnBattleFloat(text, side = "enemy", cls = "") {
    const stage = $("rpg-battle-stage");
    if (!stage) return;
    const el = document.createElement("div");
    el.className = `rpg-dmg-float ${cls}`;
    el.textContent = text;
    if (side === "enemy") el.style.right = "110px";
    else el.style.left = "110px";
    stage.appendChild(el);
    setTimeout(() => el.remove(), 1150);
  }

  function renderBattleModal() {
    const b = rpgState.activeBattle;
    const p = rpgState.profile;
    if (!b || !p) return;

    const stage = $("rpg-battle-stage");
    stage.style.backgroundImage = `url('${b.biome.backdrop}')`;
    $("rpg-battle-title").textContent = b.isElite ? `⚡ ELITE: ${b.monsterName}` : `⚔️ ${b.monsterName}`;

    // Hero HUD
    $("rpg-bf-hero-name").textContent = `${p.hero_name} (Lv.${p.level})`;
    $("rpg-bf-hero-hp").textContent = `${p.hp}/${p.max_hp}`;
    $("rpg-bf-hero-fill").style.width = `${p.hp_pct}%`;
    $("rpg-bf-hero-sprite").src = p.sprite;
    $("rpg-bf-pet-sprite").src = p.pet_sprite || "";
    $("rpg-bf-pet-sprite").classList.toggle("hidden", !p.pet_sprite);

    // Enemy HUD
    const eBox = $("rpg-bf-enemy-box");
    eBox.classList.toggle("is-elite", b.isElite);
    $("rpg-bf-enemy-name").textContent = `${b.isElite ? "⚡ " : ""}${b.monsterName}`;
    $("rpg-bf-enemy-hp").textContent = `${Math.max(0, b.enemyHp)}/${b.enemyMaxHp}`;
    $("rpg-bf-enemy-fill").style.width = `${Math.max(0, Math.round(b.enemyHp / b.enemyMaxHp * 100))}%`;
    $("rpg-bf-enemy-sprite").src = b.monsterSprite;
    $("rpg-bf-enemy-sprite").classList.toggle("is-elite", b.isElite);

    const q = b.queue[b.idx];
    const promptEl = $("rpg-battle-prompt");
    safeSetHTML(
      promptEl,
      `<div style="font-family:var(--font-pixel);font-size:9px;color:#b8b0de;margin-bottom:5px;">
         ${b.isElite ? "ELITE GOTCHA · " : ""}ROUND ${b.idx + 1}/${b.queue.length}${q.gotcha_tag ? ` · ${escapeHtml(q.gotcha_tag.toUpperCase())}` : ""}
       </div>
       <div>${escapeHtml(q.prompt)}</div>
       ${q.code_snippet ? `<div class="snippet-block" style="margin-top:8px;">${renderPythonSnippet(q.code_snippet)}</div>` : ""}`
    );

    const optsEl = $("rpg-battle-options");
    optsEl.replaceChildren();
    const keys = ["A", "B", "C", "D"];
    (q.options || []).forEach((opt, optIdx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rpg-battle-opt";
      if (b.eliminated.has(optIdx)) btn.classList.add("is-eliminated");
      if (b.answered) {
        btn.disabled = true;
        if (optIdx === b.answered.correct_index) btn.classList.add("is-correct");
        else if (optIdx === b.answered.selected_index && !b.answered.is_correct) btn.classList.add("is-wrong");
      }
      safeSetHTML(btn, `<span class="rpg-battle-opt-key">${keys[optIdx]}</span><span>${escapeHtml(opt)}</span>`);
      btn.addEventListener("click", () => handleBattleAnswer(optIdx));
      optsEl.appendChild(btn);
    });

    // Consumable buttons
    const potQty = p.inventory?.potion_hp || 0;
    const scrQty = p.inventory?.hint_scroll || 0;
    $("btn-battle-potion").textContent = `🧪 Potion (${potQty})`;
    $("btn-battle-potion").disabled = potQty <= 0 || p.hp >= p.max_hp || b.finished;
    $("btn-battle-hint").textContent = `📜 Hint (${scrQty})`;
    $("btn-battle-hint").disabled = scrQty <= 0 || Boolean(b.answered) || b.eliminated.size >= 2;

    // Feedback & Next/Close button
    const fb = $("rpg-battle-feedback");
    const nextBtn = $("btn-battle-next");
    if (b.answered) {
      fb.classList.remove("hidden", "is-win", "is-loss");
      fb.classList.add(b.answered.is_correct ? "is-win" : "is-loss");
      const ev = b.answered.rpgEvent || {};
      const header = b.answered.is_correct
        ? `<strong>${ev.is_crit ? "⚡ CRITICAL HIT!" : "⚔️ DIRECT HIT!"}</strong> Dealt ${ev.damage_dealt || 0} DMG${ev.xp_gained ? ` · +${ev.xp_gained} XP · +${ev.gold_gained} G` : ""}`
        : `<strong>💥 COUNTER-ATTACK!</strong> Took ${ev.damage_taken || 0} DMG (Streak reset)`;
      const lvNote = ev.levels_gained?.length ? `<div style="color:#ffe48a;font-weight:700;margin-top:4px;">🌟 LEVEL UP! Now Level ${rpgState.profile.level} — HP Fully Restored!</div>` : "";
      safeSetHTML(fb, `<div>${header}</div>${lvNote}<div style="margin-top:6px;">${renderSimpleMarkdown(b.answered.explanation || "")}</div>`);

      nextBtn.classList.remove("hidden");
      if (ev.defeated) nextBtn.textContent = "Continue →";
      else if (b.enemyHp <= 0) nextBtn.textContent = "Victory! Return →";
      else nextBtn.textContent = "Next Round →";
    } else {
      fb.classList.add("hidden");
      nextBtn.classList.add("hidden");
    }

    // Keep the sticky footer visible; only the battle body scrolls.
    // After answering, bring the explanation into view automatically.
    const scrollEl = $("rpg-battle-scroll");
    if (scrollEl) {
      requestAnimationFrame(() => {
        scrollEl.scrollTo({
          top: b.answered ? scrollEl.scrollHeight : 0,
          behavior: b.answered ? "smooth" : "auto",
        });
      });
    }
  }

  async function handleBattleAnswer(optIdx) {
    const b = rpgState.activeBattle;
    if (!b || b.answered) return;
    const q = b.queue[b.idx];
    try {
      const studyRes = await api.answerMcq(q.id, optIdx, b.isElite ? "gotcha_drill" : "practice");
      const isLastRound = studyRes.is_correct && b.idx + 1 >= b.queue.length;
      const rpgRes = await api.rpgMcqEvent({
        mcq_id: q.id,
        is_correct: studyRes.is_correct,
        is_gotcha: Boolean(q.is_gotcha || b.isElite),
        difficulty: q.difficulty || "medium",
        mode: b.isElite ? "gotcha_drill" : "practice",
        monster_id: b.monsterId,
        defeated_monster: isLastRound,
      });
      applyStatePayload(rpgRes);
      const ev = rpgRes.event || {};
      b.answered = {
        selected_index: optIdx,
        correct_index: studyRes.correct_index,
        is_correct: studyRes.is_correct,
        explanation: studyRes.explanation,
        rpgEvent: ev,
      };

      const heroImg = $("rpg-bf-hero-sprite");
      const enemyImg = $("rpg-bf-enemy-sprite");
      if (studyRes.is_correct) {
        b.enemyHp = Math.max(0, b.enemyHp - 100);
        if (ev.is_crit) audio.playCrit(); else audio.playAttack();
        heroImg.classList.remove("anim-lunge-right"); void heroImg.offsetWidth; heroImg.classList.add("anim-lunge-right");
        enemyImg.classList.remove("anim-hit"); void enemyImg.offsetWidth; enemyImg.classList.add("anim-hit");
        spawnBattleFloat(ev.is_crit ? `CRIT -${ev.damage_dealt}!` : `-${ev.damage_dealt}`, "enemy", ev.is_crit ? "is-crit" : "");
        if (ev.levels_gained?.length) setTimeout(() => audio.playLevelUp(), 260);
        else if (isLastRound) setTimeout(() => audio.playVictory(), 260);
      } else {
        audio.playDamage();
        enemyImg.classList.remove("anim-lunge-left"); void enemyImg.offsetWidth; enemyImg.classList.add("anim-lunge-left");
        heroImg.classList.remove("anim-hit"); void heroImg.offsetWidth; heroImg.classList.add("anim-hit");
        spawnBattleFloat(`-${ev.damage_taken}`, "hero", "is-hurt");
      }

      if (isLastRound) {
        b.finished = true;
        rpgState.world?.markMonsterDefeated(b.entityId);
      }
      renderBattleModal();
      await hooks.refreshDecks?.();
    } catch (err) {
      showBannerToast(err.message, "fail");
    }
  }

  function advanceBattle() {
    const b = rpgState.activeBattle;
    if (!b) return;
    const ev = b.answered?.rpgEvent || {};
    if (ev.defeated) {
      $("dlg-rpg-battle")?.close();
      rpgState.activeBattle = null;
      triggerDefeatScreen(`Defeated by ${b.monsterName} in ${b.biome.name}! Your dungeon floor has been reset.`);
      return;
    }
    if (b.enemyHp <= 0 || b.finished) {
      $("dlg-rpg-battle")?.close();
      rpgState.world?.spawnFloater(`+${ev.xp_gained || 0} XP  +${ev.gold_gained || 0} G`, "#46e088");
      rpgState.activeBattle = null;
      audio.startBgm("dungeon");
      return;
    }
    // Next round (either next question for Elite, or retry another question on miss)
    if (b.answered?.is_correct) {
      b.idx = Math.min(b.queue.length - 1, b.idx + 1);
    }
    b.answered = null;
    b.eliminated = new Set();
    renderBattleModal();
  }

  async function useBattlePotion() {
    try {
      const res = await api.rpgUseItem("potion_hp");
      applyStatePayload(res);
      audio.playHeal();
      spawnBattleFloat(`+${res.event.healed} HP`, "hero", "is-heal");
      if (rpgState.activeBattle) renderBattleModal();
      else showBannerToast(`Healed +${res.event.healed} HP!`, "pass");
    } catch (err) {
      showBannerToast(err.message, "fail");
    }
  }

  async function useBattleHint() {
    const b = rpgState.activeBattle;
    if (!b || b.answered) return;
    const q = b.queue[b.idx];
    try {
      const res = await api.rpgUseItem("hint_scroll");
      applyStatePayload(res);
      audio.playConfirm();
      const wrongIndices = [0, 1, 2, 3].filter((i) => i !== q.correct_index);
      // Shuffle & eliminate 2
      wrongIndices.sort(() => Math.random() - 0.5);
      b.eliminated.add(wrongIndices[0]);
      b.eliminated.add(wrongIndices[1]);
      renderBattleModal();
      showBannerToast("Hint Scroll banished 2 wrong options!");
    } catch (err) {
      showBannerToast(err.message, "fail");
    }
  }

  // =========================================================================
  // DEFEAT / SHRINE RESPAWN
  // =========================================================================
  function triggerDefeatScreen(reasonText) {
    audio.playDefeat();
    rpgState.activeBoss = null;
    updateBossBanner();
    if ($("rpg-defeat-reason")) $("rpg-defeat-reason").textContent = reasonText;
    const dlg = $("dlg-rpg-defeat");
    if (dlg && !dlg.open) dlg.showModal();
  }

  function finishDefeatRespawn() {
    $("dlg-rpg-defeat")?.close();
    hooks.switchView?.("rpg-world");
    initWorldIfNeeded();
    rpgState.world?.resetCurrentDungeonAndRespawn();
    audio.playHeal();
  }

  // =========================================================================
  // BOSS ALTAR & CODING BOSS BATTLE BRIDGE
  // =========================================================================
  async function openBossAltar(chapter, biome) {
    const dlg = $("dlg-rpg-boss-altar");
    const list = $("rpg-boss-list");
    if (!dlg || !list) return;
    $("rpg-boss-altar-title").textContent = `👑 ${chapter.title} — Boss Altar`;
    const hasKey = Boolean(rpgState.profile?.has_api_key);
    $("rpg-boss-altar-sub").textContent = hasKey
      ? "Strict Challenge: Run Sample is a free Scout. Submit requires 100% local tests + AI Strict Gate approval!"
      : "Strict Challenge (Offline): Run Sample is a free Scout. Submit requires 100% local tests (add API key for AI bonus)!";

    try {
      const data = await api.getCodingList({ chapter_id: chapter.id });
      const probs = data.items || [];
      const slainSet = new Set(rpgState.profile?.defeated_bosses || []);
      list.replaceChildren();
      if (!probs.length) {
        safeSetHTML(list, `<div class="muted-text" style="grid-column:1/-1;">No coding bosses in this chapter yet. Use <strong>AI Generate</strong> to forge one!</div>`);
      } else {
        probs.forEach((prob, idx) => {
          const bossId = pickBossForChapter(chapter, idx);
          const bossMeta = getMonsterMeta(bossId);
          const isSlain = slainSet.has(prob.id);
          const card = document.createElement("div");
          card.className = `rpg-item-card ${isSlain ? "is-slain" : ""}`;
          safeSetHTML(
            card,
            `<div class="rpg-item-head">
               <div class="rpg-item-icon"><img src="${bossMeta.sprite}" alt="${escapeHtml(bossMeta.name)}" class="pixel-img"></div>
               <div>
                 <div class="rpg-item-title">${escapeHtml(prob.title)}</div>
                 <div class="rpg-item-stat" style="color:${isSlain ? "#46e088" : "#ff8294"};">${isSlain ? "✓ SLAIN" : `⚔️ ${escapeHtml(bossMeta.name)}`}</div>
               </div>
             </div>
             <div class="rpg-item-desc">Difficulty: ${escapeHtml(prob.difficulty)} · Runner: ${escapeHtml(prob.runner_type)}</div>
             <div class="rpg-item-foot">
               <span class="rpg-price-tag">${isSlain ? "Replay +45 XP" : "First Clear +140 XP"}</span>
               <button type="button" class="rpg-tb-btn is-gold">${isSlain ? "Rematch" : "Challenge Boss"}</button>
             </div>`
          );
          card.querySelector("button").addEventListener("click", () => {
            audio.playBossRoar();
            dlg.close();
            rpgState.activeBoss = {
              chapter,
              biome,
              problemId: prob.id,
              problemTitle: prob.title,
              bossId,
              bossName: bossMeta.name,
              bossSprite: bossMeta.sprite,
            };
            updateBossBanner();
            hooks.openCodingProblem?.(chapter.id, prob.id);
          });
          list.appendChild(card);
        });
      }
      if (!dlg.open) dlg.showModal();
    } catch (err) {
      showBannerToast(err.message, "fail");
    }
  }

  function updateBossBanner() {
    const banner = $("rpg-boss-banner");
    if (!banner) return;
    const boss = rpgState.activeBoss;
    const p = rpgState.profile;
    if (!boss || !p) {
      banner.classList.add("hidden");
      return;
    }
    banner.classList.remove("hidden");
    const potQty = p.inventory?.potion_hp || 0;
    safeSetHTML(
      banner,
      `<div class="rpg-ctx-left">
         <img class="rpg-ctx-sprite" src="${boss.bossSprite}" alt="${escapeHtml(boss.bossName)}">
         <div>
           <div class="rpg-ctx-title">BOSS BATTLE · ${escapeHtml(boss.bossName)} (${escapeHtml(boss.problemTitle)})</div>
           <div class="rpg-ctx-sub">Run Sample = Free Scout · Submit = Real Strike · Hero HP: <strong>${p.hp}/${p.max_hp}</strong></div>
         </div>
       </div>
       <div class="rpg-ctx-right">
         <button type="button" class="rpg-tb-btn" id="btn-boss-potion" ${potQty <= 0 || p.hp >= p.max_hp ? "disabled" : ""}>🧪 Potion (${potQty})</button>
         <button type="button" class="rpg-tb-btn" id="btn-boss-retreat">↩ Return to Dungeon</button>
       </div>`
    );
    $("btn-boss-potion")?.addEventListener("click", () => useBattlePotion());
    $("btn-boss-retreat")?.addEventListener("click", () => {
      const chId = boss.chapter.id;
      rpgState.activeBoss = null;
      updateBossBanner();
      enterChapterDungeon(chId);
    });
  }

  function updateShrineBanner() {
    const banner = $("rpg-shrine-banner");
    if (!banner || !rpgState.profile) return;
    const isRpg = document.documentElement.dataset.theme === "rpg";
    banner.classList.toggle("hidden", !isRpg);
    if (!isRpg) return;
    safeSetHTML(
      banner,
      `<div class="rpg-ctx-left">
         <span style="font-size:28px;">💚</span>
         <div>
           <div class="rpg-ctx-title">Healing Shrine · Mistake Purification</div>
           <div class="rpg-ctx-sub">Each fixed mistake restores <strong>+35% Max HP</strong> and grants <strong>+20 bonus XP</strong>. HP: ${rpgState.profile.hp}/${rpgState.profile.max_hp}</div>
         </div>
       </div>
       <div class="rpg-ctx-right">
         <button type="button" class="rpg-tb-btn" id="btn-shrine-world">← Pythoria</button>
       </div>`
    );
    $("btn-shrine-world")?.addEventListener("click", () => hooks.switchView?.("rpg-world"));
  }

  function updateArenaBanner() {
    const banner = $("rpg-arena-banner");
    if (!banner || !rpgState.profile) return;
    const isRpg = document.documentElement.dataset.theme === "rpg";
    banner.classList.toggle("hidden", !isRpg);
    if (!isRpg) return;
    safeSetHTML(
      banner,
      `<div class="rpg-ctx-left">
         <span style="font-size:28px;">🏆</span>
         <div>
           <div class="rpg-ctx-title">Grand Colosseum · Arena Raid</div>
           <div class="rpg-ctx-sub">Score <strong>80%+</strong> to win a bonus Healing Potion and unlock the <em>Colosseum Champion</em> title!</div>
         </div>
       </div>
       <div class="rpg-ctx-right">
         <button type="button" class="rpg-tb-btn" id="btn-arena-world">← Pythoria</button>
       </div>`
    );
    $("btn-arena-world")?.addEventListener("click", () => hooks.switchView?.("rpg-world"));
  }

  // =========================================================================
  // SHOP & EQUIPMENT MODAL
  // =========================================================================
  function openShopModal(tab = null) {
    if (tab) rpgState.shopTab = tab;
    renderShopModal();
    const dlg = $("dlg-rpg-shop");
    if (dlg && !dlg.open) dlg.showModal();
  }

  function renderShopModal() {
    const p = rpgState.profile;
    if (!p) return;
    $("rpg-shop-gold").textContent = `💰 ${p.gold} G`;
    for (const b of document.querySelectorAll("[data-shop-tab]")) {
      b.classList.toggle("active", b.dataset.shopTab === rpgState.shopTab);
    }
    const grid = $("rpg-shop-grid");
    grid.replaceChildren();
    const owned = new Set(p.owned_items || []);
    const items = rpgState.shopItems.filter((it) => it.category === rpgState.shopTab);

    for (const it of items) {
      const isOwned = it.category !== "consumable" && owned.has(it.id);
      const isEq = p.equipped_weapon === it.id || p.equipped_armor === it.id || p.equipped_pet === it.id;
      const invQty = it.category === "consumable" ? (p.inventory?.[it.id] || 0) : 0;
      const canAfford = p.gold >= it.price;
      const card = document.createElement("div");
      card.className = `rpg-item-card ${isEq ? "is-equipped" : ""}`;
      const iconHtml = it.sprite
        ? `<img src="${it.sprite}" alt="${escapeHtml(it.name)}" class="pixel-img">`
        : escapeHtml(it.icon || "📦");
      const missingGold = Math.max(0, Number(it.price) - Number(p.gold));
      let btnHtml = "";
      if (isEq) btnHtml = `<button type="button" class="rpg-tb-btn is-active" disabled>Equipped</button>`;
      else if (isOwned) btnHtml = `<button type="button" class="rpg-tb-btn" data-act="equip">Equip</button>`;
      else if (canAfford) btnHtml = `<button type="button" class="rpg-tb-btn is-gold" data-act="buy">Buy</button>`;
      else {
        // Keep the button clickable so the player gets a clear "need X more Gold" message
        // instead of a silently disabled control that still looks gold.
        btnHtml = `<button type="button" class="rpg-tb-btn is-unaffordable" data-act="buy" title="You need ${missingGold} more Gold" aria-label="Buy ${escapeHtml(it.name)} — need ${missingGold} more Gold">Need ${missingGold} G</button>`;
      }
      if (it.category === "consumable" && invQty > 0 && it.id !== "hint_scroll" && p.hp < p.max_hp) {
        btnHtml = `<button type="button" class="rpg-tb-btn" data-act="use">Use (${invQty})</button>` + btnHtml;
      }

      safeSetHTML(
        card,
        `<div class="rpg-item-head">
           <div class="rpg-item-icon">${iconHtml}</div>
           <div>
             <div class="rpg-item-title">${escapeHtml(it.name)}</div>
             <div class="rpg-item-stat">${escapeHtml(it.stat_text)}</div>
           </div>
         </div>
         <div class="rpg-item-desc">${escapeHtml(it.desc)}</div>
         <div class="rpg-item-foot">
           <span class="rpg-price-tag">${isOwned ? (it.category === "consumable" ? `Owned: ${invQty}` : "Owned") : `${it.price} G`}</span>
           <div style="display:flex;gap:6px;">${btnHtml}</div>
         </div>`
      );
      card.querySelector("[data-act='buy']")?.addEventListener("click", async () => {
        const missing = Math.max(0, Number(it.price) - Number(rpgState.profile?.gold || 0));
        if (missing > 0) {
          audio.playBlip();
          showBannerToast(`Need ${missing} more Gold to buy ${it.name}.`, "fail");
          return;
        }
        try {
          const res = await api.rpgBuyItem(it.id);
          applyStatePayload(res);
          audio.playChest();
          showBannerToast(`Purchased ${it.name}!`, "pass");
          renderShopModal();
        } catch (err) {
          showBannerToast(err.message, "fail");
        }
      });
      card.querySelector("[data-act='equip']")?.addEventListener("click", async () => {
        try {
          const res = await api.rpgEquipItem(it.id);
          applyStatePayload(res);
          audio.playConfirm();
          renderShopModal();
        } catch (err) {
          showBannerToast(err.message, "fail");
        }
      });
      card.querySelector("[data-act='use']")?.addEventListener("click", async () => {
        try {
          const res = await api.rpgUseItem(it.id);
          applyStatePayload(res);
          audio.playHeal();
          const healed = res.event?.healed || 0;
          showBannerToast(healed > 0 ? `Used ${it.name}! Restored +${healed} HP.` : `Used ${it.name}!`, "pass");
          renderShopModal();
        } catch (err) {
          showBannerToast(err.message, "fail");
        }
      });
      grid.appendChild(card);
    }
  }

  // =========================================================================
  // CODEX: HERO SHEET, BESTIARY, BADGES & TITLES
  // =========================================================================
  function openCodexModal(tab = "hero") {
    rpgState.codexTab = tab;
    renderCodexModal();
    const dlg = $("dlg-rpg-codex");
    if (dlg && !dlg.open) dlg.showModal();
  }

  function renderCodexModal() {
    const p = rpgState.profile;
    if (!p) return;
    for (const b of document.querySelectorAll("[data-codex-tab]")) {
      b.classList.toggle("active", b.dataset.codexTab === rpgState.codexTab);
    }
    const body = $("rpg-codex-body");
    if (rpgState.codexTab === "hero") {
      const wpn = rpgState.shopItems.find((i) => i.id === p.equipped_weapon)?.name || "—";
      const arm = rpgState.shopItems.find((i) => i.id === p.equipped_armor)?.name || "—";
      const pet = rpgState.shopItems.find((i) => i.id === p.equipped_pet)?.name || "None";
      safeSetHTML(
        body,
        `<div style="display:grid;grid-template-columns:180px 1fr;gap:18px;align-items:start;">
           <div class="rpg-item-card" style="align-items:center;text-align:center;">
             <img src="${p.sprite}" alt="${escapeHtml(p.class_name)}" class="pixel-img" style="width:120px;height:120px;object-fit:contain;animation:rpg-bob 2.4s infinite;">
             <div class="rpg-class-name">${escapeHtml(p.hero_name)}</div>
             <div class="rpg-class-role">${escapeHtml(p.active_title)}</div>
             <div class="rpg-price-tag">LV.${p.level} · ${escapeHtml(p.class_name)}</div>
           </div>
           <div style="display:flex;flex-direction:column;gap:12px;">
             <div class="rpg-grid-3">
               <div class="rpg-item-card"><div class="rpg-item-title">❤️ HP</div><div style="font-family:var(--font-pixel);font-size:14px;color:#46e088;">${p.hp}/${p.max_hp}</div></div>
               <div class="rpg-item-card"><div class="rpg-item-title">⚔️ ATK</div><div style="font-family:var(--font-pixel);font-size:14px;color:#ffe48a;">${p.atk}</div></div>
               <div class="rpg-item-card"><div class="rpg-item-title">🛡️ DEF</div><div style="font-family:var(--font-pixel);font-size:14px;color:#6bc4ff;">${p.defense}</div></div>
               <div class="rpg-item-card"><div class="rpg-item-title">⚡ CRIT</div><div style="font-family:var(--font-pixel);font-size:14px;color:#ff99d6;">${p.crit}%</div></div>
               <div class="rpg-item-card"><div class="rpg-item-title">💰 GOLD</div><div style="font-family:var(--font-pixel);font-size:14px;color:#ffd76a;">${p.gold} G</div></div>
               <div class="rpg-item-card"><div class="rpg-item-title">🔥 STREAK</div><div style="font-family:var(--font-pixel);font-size:14px;color:#ff9b42;">${p.streak} (Best ${p.best_streak})</div></div>
             </div>
             <div class="rpg-item-card">
               <div class="rpg-item-title">Equipped Gear &amp; Companion</div>
               <div class="rpg-item-desc">Weapon: <strong>${escapeHtml(wpn)}</strong> · Armor: <strong>${escapeHtml(arm)}</strong> · Pet: <strong>${escapeHtml(pet)}</strong></div>
               <div class="rpg-item-desc">Bag: 🧪 ${p.inventory?.potion_hp || 0} Healing Potions · ✨ ${p.inventory?.elixir_full || 0} Elixirs · 📜 ${p.inventory?.hint_scroll || 0} Hint Scrolls</div>
               <div style="display:flex;gap:8px;margin-top:4px;flex-wrap:wrap;">
                 <button type="button" class="rpg-tb-btn is-gold" id="btn-codex-change-class">Switch Hero Class</button>
                 <button type="button" class="rpg-tb-btn" id="btn-codex-heal" ${(p.inventory?.potion_hp || 0) <= 0 || p.hp >= p.max_hp ? "disabled" : ""}>Drink Potion</button>
               </div>
             </div>
             <div class="rpg-item-card">
               <div class="rpg-item-title">Titles</div>
               <div style="display:flex;flex-wrap:wrap;gap:6px;" id="rpg-titles-wrap"></div>
             </div>
           </div>
         </div>`
      );
      $("btn-codex-change-class")?.addEventListener("click", () => {
        $("dlg-rpg-codex")?.close();
        openHeroCreateModal();
      });
      $("btn-codex-heal")?.addEventListener("click", async () => {
        await useBattlePotion();
        renderCodexModal();
      });
      const tw = $("rpg-titles-wrap");
      for (const title of p.unlocked_titles || []) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `rpg-tb-btn ${p.active_title === title ? "is-active" : ""}`;
        b.textContent = p.active_title === title ? `★ ${title}` : title;
        b.addEventListener("click", async () => {
          const res = await api.rpgSetTitle(title);
          applyStatePayload(res);
          audio.playBlip();
          renderCodexModal();
        });
        tw.appendChild(b);
      }
    } else if (rpgState.codexTab === "bestiary") {
      const counts = p.bestiary || {};
      const cards = rpgState.bestiaryCatalog.map((m) => {
        const kills = counts[m.id] || 0;
        const discovered = kills > 0;
        return `<div class="rpg-item-card" style="opacity:${discovered ? 1 : 0.55};">
          <div class="rpg-item-head">
            <div class="rpg-item-icon"><img src="${m.sprite}" alt="${escapeHtml(m.name)}" class="pixel-img" style="${discovered ? "" : "filter:brightness(0.15);"}"></div>
            <div>
              <div class="rpg-item-title">${discovered ? escapeHtml(m.name) : "???"}</div>
              <div class="rpg-item-stat">${escapeHtml(m.tier)} · Slain: ${kills}</div>
            </div>
          </div>
          <div class="rpg-item-desc">${discovered ? escapeHtml(m.lore) : "Defeat this foe in a chapter dungeon to record its entry."}</div>
        </div>`;
      });
      safeSetHTML(body, `<div class="rpg-grid-2">${cards.join("")}</div>`);
    } else if (rpgState.codexTab === "badges") {
      const unlocked = new Set(p.unlocked_badges || []);
      const cards = rpgState.badgesCatalog.map((b) => {
        const ok = unlocked.has(b.id);
        return `<div class="rpg-item-card ${ok ? "is-equipped" : ""}" style="opacity:${ok ? 1 : 0.55};">
          <div class="rpg-item-head">
            <div class="rpg-item-icon">${b.icon}</div>
            <div>
              <div class="rpg-item-title">${escapeHtml(b.name)}</div>
              <div class="rpg-item-stat">${ok ? "✓ UNLOCKED" : "Locked"}</div>
            </div>
          </div>
          <div class="rpg-item-desc">${escapeHtml(b.desc)}</div>
        </div>`;
      });
      safeSetHTML(body, `<div class="rpg-grid-2">${cards.join("")}</div>`);
    }
  }

  // =========================================================================
  // EXTERNAL STUDY HOOKS (SYNC EVERY TAB WITH RPG)
  // =========================================================================
  async function onExternalMcqAnswered(mcq, isCorrect, mode = "practice") {
    try {
      const res = await api.rpgMcqEvent({
        mcq_id: mcq.id,
        is_correct: Boolean(isCorrect),
        is_gotcha: Boolean(mcq.is_gotcha),
        difficulty: mcq.difficulty || "medium",
        mode,
        monster_id: mcq.is_gotcha ? "mon_wraith" : "mon_slime",
        defeated_monster: Boolean(isCorrect),
      });
      applyStatePayload(res);
      const ev = res.event || {};
      if (isCorrect) {
        if (mode === "mistake_retry" && ev.healed > 0) {
          audio.playHeal();
          showBannerToast(`Shrine Purified! +${ev.healed} HP · +${ev.xp_gained} XP · +${ev.gold_gained} G`, "pass");
        } else if (document.documentElement.dataset.theme === "rpg") {
          audio.playAttack();
          showBannerToast(`+${ev.xp_gained} XP · +${ev.gold_gained} G${ev.levels_gained?.length ? ` · LEVEL UP ${rpgState.profile.level}!` : ""}`, "pass");
        }
        if (ev.levels_gained?.length) audio.playLevelUp();
      } else if (ev.defeated && document.documentElement.dataset.theme === "rpg") {
        triggerDefeatScreen("Your HP fell to 0 while battling! You've been restored to 50% HP at the Healing Shrine.");
      }
    } catch {
      // Non-fatal gamification sync
    }
  }

  async function onCodingSubmitted(problem, res) {
    try {
      const inBoss = Boolean(rpgState.activeBoss && rpgState.activeBoss.problemId === problem.id);
      const bossId = inBoss ? rpgState.activeBoss.bossId : "boss_serpent";
      const rpgRes = await api.rpgCodingEvent({
        problem_id: problem.id,
        chapter_id: problem.chapter_id || "",
        local_passed: Boolean(res.local_passed),
        final_verdict: res.final_verdict || "false",
        ai_status: res.ai_status || "unconfigured",
        boss_id: bossId,
        in_boss_battle: inBoss,
      });
      applyStatePayload(rpgRes);
      const ev = rpgRes.event || {};
      if (ev.boss_slain) {
        audio.playLevelUp();
        showBannerToast(`👑 BOSS SLAIN! +${ev.xp_gained} XP · +${ev.gold_gained} G${ev.healed ? ` · +${ev.healed} HP` : ""}`, "pass");
        if (inBoss) {
          const chId = rpgState.activeBoss.chapter.id;
          rpgState.activeBoss = null;
          updateBossBanner();
          setTimeout(() => enterChapterDungeon(chId), 900);
        }
      } else {
        audio.playDamage();
        showBannerToast(`💥 Boss counter-attack! -${ev.damage_taken} HP`, "fail");
        if (ev.defeated) {
          triggerDefeatScreen(`The Coding Boss defeated you on ${problem.title}! Dungeon floor reset.`);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  async function onExamFinished(result) {
    try {
      const res = await api.rpgExamEvent({
        score_pct: result.score_pct || 0,
        correct_count: result.correct_count || 0,
        total: result.total || 0,
      });
      applyStatePayload(res);
      const ev = res.event || {};
      audio.playVictory();
      showBannerToast(
        `🏆 Colosseum Reward: +${ev.xp_gained} XP · +${ev.gold_gained} G${ev.bonus_item ? " · +1 Potion!" : ""}`,
        "pass"
      );
      if (ev.levels_gained?.length) audio.playLevelUp();
    } catch {
      // Non-fatal
    }
  }

  function wireEvents() {
    ensureDialogFullscreenControls();
    $("sidebar-hero-hud")?.addEventListener("click", () => openCodexModal("hero"));
    $("btn-rpg-create-confirm")?.addEventListener("click", confirmCreateHero);
    $("btn-rpg-gate")?.addEventListener("click", () => openWorldGateModal());
    $("btn-rpg-shop")?.addEventListener("click", () => openShopModal());
    $("btn-rpg-codex")?.addEventListener("click", () => openCodexModal("hero"));
    $("btn-rpg-bestiary")?.addEventListener("click", () => openCodexModal("bestiary"));
    $("btn-rpg-return-town")?.addEventListener("click", () => rpgState.world?.enterTown("gate"));
    $("btn-rpg-dpad-toggle")?.addEventListener("click", () => {
      rpgState.dpadVisible = !rpgState.dpadVisible;
      $("rpg-dpad-wrap")?.classList.toggle("hidden", !rpgState.dpadVisible);
      $("btn-rpg-dpad-toggle")?.classList.toggle("is-active", rpgState.dpadVisible);
    });
    $("rpg-interact-prompt")?.addEventListener("click", () => rpgState.world?.tryInteract());

    // D-pad buttons
    for (const btn of document.querySelectorAll("[data-dpad]")) {
      const dir = btn.dataset.dpad;
      btn.addEventListener("pointerdown", (e) => { e.preventDefault(); rpgState.world?.pressDirection(dir, true); });
      btn.addEventListener("pointerup", () => rpgState.world?.pressDirection(dir, false));
      btn.addEventListener("pointerleave", () => rpgState.world?.pressDirection(dir, false));
    }
    $("btn-dpad-action")?.addEventListener("click", () => rpgState.world?.tryInteract());

    // Town warp strip
    for (const btn of document.querySelectorAll("[data-town-warp]")) {
      btn.addEventListener("click", () => handleTownAction(btn.dataset.townWarp));
    }

    // Audio toggles
    $("btn-rpg-sfx")?.addEventListener("click", async () => {
      if (!rpgState.profile) return;
      const res = await api.setRpgAudio({ audio_sfx: !rpgState.profile.audio_sfx });
      applyStatePayload(res);
      if (rpgState.profile.audio_sfx) audio.playConfirm();
    });
    $("btn-rpg-bgm")?.addEventListener("click", async () => {
      if (!rpgState.profile) return;
      const next = !rpgState.profile.audio_bgm;
      const res = await api.setRpgAudio({ audio_bgm: next });
      applyStatePayload(res);
      if (next) audio.startBgm(rpgState.world?.mode === "dungeon" ? "dungeon" : "town");
    });

    // Battle controls
    $("btn-battle-next")?.addEventListener("click", advanceBattle);
    $("btn-battle-potion")?.addEventListener("click", useBattlePotion);
    $("btn-battle-hint")?.addEventListener("click", useBattleHint);
    $("btn-battle-flee")?.addEventListener("click", () => {
      $("dlg-rpg-battle")?.close();
      rpgState.activeBattle = null;
      audio.startBgm(rpgState.world?.mode === "dungeon" ? "dungeon" : "town");
    });

    // Defeat confirm
    $("btn-defeat-respawn")?.addEventListener("click", finishDefeatRespawn);

    // Shop tabs
    for (const t of document.querySelectorAll("[data-shop-tab]")) {
      t.addEventListener("click", () => {
        audio.playBlip();
        rpgState.shopTab = t.dataset.shopTab;
        renderShopModal();
      });
    }
    // Codex tabs
    for (const t of document.querySelectorAll("[data-codex-tab]")) {
      t.addEventListener("click", () => {
        audio.playBlip();
        rpgState.codexTab = t.dataset.codexTab;
        renderCodexModal();
      });
    }
    // Reset RPG Hero button in Settings
    $("btn-reset-rpg")?.addEventListener("click", async () => {
      try {
        const res = await api.resetRpgHero(false);
        applyStatePayload(res);
        showBannerToast("RPG Hero reset to Level 1!", "pass");
        openHeroCreateModal();
      } catch (err) {
        showBannerToast(err.message, "fail");
      }
    });
  }

  return {
    async boot() {
      wireEvents();
      await refreshState();
      initWorldIfNeeded();
      await sprites.ready;
    },
    onViewChanged(viewName) {
      renderHeroHud();
      if (viewName === "rpg-world") {
        initWorldIfNeeded();
        rpgState.world?.start();
        rpgState.world?.resize();
        if (rpgState.profile?.needs_creation && document.documentElement.dataset.theme === "rpg") {
          openHeroCreateModal();
        }
      } else {
        rpgState.world?.stop();
      }
    },
    onThemeChanged() {
      renderHeroHud();
      if (document.documentElement.dataset.theme === "rpg" && rpgState.profile?.needs_creation) {
        openHeroCreateModal();
      }
    },
    onDeckChanged() {
      if (rpgState.world?.mode === "dungeon") {
        rpgState.world.enterTown("plaza");
      }
    },
    onCodingRunSample() {
      if (rpgState.activeBoss) {
        audio.playScout();
        showBannerToast("Scout strike! No HP lost on Sample Tests.");
      }
    },
    onExternalMcqAnswered,
    onCodingSubmitted,
    onExamFinished,
    enterChapterDungeon,
    openWorldGateModal,
    openShopModal,
    openCodexModal,
    refreshState,
    getProfile: () => rpgState.profile,
  };
}
