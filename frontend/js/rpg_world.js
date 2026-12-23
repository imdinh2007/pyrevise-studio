/* Walkable 2D Tilemap World Engine (Pythoria Hub Town + Dynamic Chapter Dungeons) */

import { pickChapterBiome, pickMonsterForChapter } from "./rpg_sprites.js";

const TILE = 44;

export class RpgWorld {
  constructor(canvas, sprites, audio, callbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.sprites = sprites;
    this.audio = audio;
    this.cb = callbacks || {};

    this.mode = "town"; // town | dungeon
    this.mapW = 24;
    this.mapH = 16;
    this.grid = []; // 0 walkable, 1 solid, 2 path, 3 water
    this.entities = [];
    this.decor = [];
    this.buildings = [];
    this.particles = [];
    this.floaters = [];

    this.hero = {
      tx: 11,
      ty: 9,
      x: 11,
      y: 9,
      dir: "down",
      walkFrame: 0,
      walkTimer: 0,
      classId: "mage",
      petId: "",
      petSprite: "",
    };
    this.petPos = { x: 10, y: 9 };
    this.pathQueue = [];
    this.pendingInteract = null;

    this.keys = new Set();
    this.activeDungeon = null; // { chapter, biome, defeatedIds: Set }
    this.dungeonCache = new Map(); // chapterId -> dungeon floor state
    this.running = false;
    this.rafId = null;
    this.lastTime = 0;
    this.animClock = 0;
    this.nearestTarget = null;
    this.camera = { x: 0, y: 0 };

    this.buildTown();
    this.bindEvents();
  }

  setHeroAppearance(profile) {
    if (!profile) return;
    this.hero.classId = profile.hero_class || "mage";
    this.hero.petId = profile.equipped_pet || "";
    this.hero.petSprite = profile.pet_sprite || "";
  }

  isActiveView() {
    const sec = document.getElementById("view-rpg-world");
    return Boolean(sec && sec.classList.contains("active"));
  }

  hasOpenDialog() {
    return Boolean(document.querySelector("dialog[open]"));
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastTime = performance.now();
    this.resize();
    const loop = (now) => {
      if (!this.running) return;
      const dt = Math.min(0.05, (now - this.lastTime) / 1000);
      this.lastTime = now;
      this.update(dt);
      this.render();
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;
    this.keys.clear();
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const w = Math.max(320, Math.floor(rect.width));
    const h = Math.max(320, Math.floor(rect.height));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  bindEvents() {
    window.addEventListener("resize", () => this.resize());

    window.addEventListener("keydown", (e) => {
      if (!this.isActiveView() || this.hasOpenDialog()) return;
      const tag = (document.activeElement?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || document.activeElement?.closest(".cm-editor")) {
        return;
      }
      const k = e.key.toLowerCase();
      if (["arrowup", "arrowdown", "arrowleft", "arrowright", "w", "a", "s", "d"].includes(k)) {
        e.preventDefault();
        this.keys.add(k);
        this.pathQueue = [];
        this.pendingInteract = null;
      } else if (k === "e" || k === " " || k === "enter") {
        e.preventDefault();
        this.tryInteract();
      }
    });

    window.addEventListener("keyup", (e) => {
      this.keys.delete(e.key.toLowerCase());
    });

    this.canvas.addEventListener("click", (e) => {
      if (!this.isActiveView() || this.hasOpenDialog()) return;
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const wx = sx + this.camera.x;
      const wy = sy + this.camera.y;
      const tx = Math.floor(wx / TILE);
      const ty = Math.floor(wy / TILE);
      if (tx < 0 || ty < 0 || tx >= this.mapW || ty >= this.mapH) return;

      // Check if clicking an interactive entity directly
      const hit = this.entities.find((ent) => {
        if (ent.removed) return false;
        const dx = Math.abs(ent.x - tx);
        const dy = Math.abs(ent.y - ty);
        return dx <= (ent.hitRadius ?? 0.6) && dy <= (ent.hitRadius ?? 0.6);
      });
      if (hit) {
        this.walkToAndInteract(hit);
      } else {
        this.pendingInteract = null;
        this.pathQueue = this.findPath(Math.round(this.hero.x), Math.round(this.hero.y), tx, ty);
      }
    });
  }

  // On-screen D-Pad control helper
  pressDirection(dir, down) {
    const map = { up: "arrowup", down: "arrowdown", left: "arrowleft", right: "arrowright" };
    const k = map[dir];
    if (!k) return;
    if (down) {
      this.keys.add(k);
      this.pathQueue = [];
      this.pendingInteract = null;
    } else {
      this.keys.delete(k);
    }
  }

  spawnFloater(text, color = "#ffe48a", tileX = null, tileY = null) {
    this.floaters.push({
      text,
      color,
      x: (tileX !== null ? tileX : this.hero.x) * TILE + TILE / 2,
      y: (tileY !== null ? tileY : this.hero.y) * TILE - 10,
      life: 1.5,
      maxLife: 1.5,
    });
  }

  // =========================================================================
  // PYTHORIA HUB TOWN (24 x 16)
  // =========================================================================
  buildTown() {
    this.mode = "town";
    this.mapW = 24;
    this.mapH = 16;
    this.grid = Array.from({ length: this.mapH }, () => Array(this.mapW).fill(0));
    this.buildings = [];
    this.entities = [];
    this.decor = [];
    this.particles = [];

    // Perimeter trees border
    for (let x = 0; x < this.mapW; x++) {
      this.grid[0][x] = 1;
      this.grid[this.mapH - 1][x] = 1;
    }
    for (let y = 0; y < this.mapH; y++) {
      this.grid[y][0] = 1;
      this.grid[y][this.mapW - 1] = 1;
    }

    // Cobblestone plaza & cross paths
    for (let y = 6; y <= 11; y++) {
      for (let x = 4; x <= 19; x++) {
        if (Math.abs(y - 8.5) <= 1.2 || Math.abs(x - 11.5) <= 1.6) {
          this.grid[y][x] = 2;
        }
      }
    }
    for (let y = 2; y <= 13; y++) {
      this.grid[y][11] = 2;
      this.grid[y][12] = 2;
    }
    for (let x = 3; x <= 20; x++) {
      this.grid[8][x] = 2;
      this.grid[9][x] = 2;
    }
    // Plaza around center crystal fountain
    for (let y = 7; y <= 10; y++) {
      for (let x = 10; x <= 13; x++) this.grid[y][x] = 2;
    }

    // Central Healing Shrine Crystal Fountain (interactive!)
    this.grid[8][11] = 1;
    this.grid[8][12] = 1;
    this.entities.push({
      id: "town_shrine",
      type: "shrine",
      x: 11.5,
      y: 8.1,
      hitRadius: 1.2,
      label: "Healing Shrine · Mistakes",
      action: () => this.cb.onTownAction?.("shrine"),
    });

    // World Gate Arch (North Center)
    this.grid[1][11] = 1;
    this.grid[1][12] = 1;
    this.entities.push({
      id: "town_gate",
      type: "gate",
      x: 11.5,
      y: 1.5,
      hitRadius: 1.3,
      label: "World Gate · Dungeons",
      action: () => this.cb.onTownAction?.("gate"),
    });

    // Buildings
    const bDefs = [
      {
        id: "town_library",
        x: 3, y: 2, w: 4, h: 3,
        doorX: 5, doorY: 5,
        label: "ACADEMY", icon: "📚", labelColor: "#7ad3ff",
        roofMain: "#2b63b8", roofDark: "#1d4482", roofLight: "#5392ed",
        doorColor: "#5e3d28",
        action: "library",
        prompt: "Enter Academy Library · Chapters",
      },
      {
        id: "town_shop",
        x: 17, y: 2, w: 4, h: 3,
        doorX: 19, doorY: 5,
        label: "SHOP & FORGE", icon: "⚒️", labelColor: "#ffca63",
        roofMain: "#b55233", roofDark: "#7d3520", roofLight: "#de754e",
        doorColor: "#543222",
        action: "shop",
        prompt: "Open Item & Gear Shop",
      },
      {
        id: "town_colosseum",
        x: 3, y: 11, w: 4, h: 3,
        doorX: 5, doorY: 11,
        label: "COLOSSEUM", icon: "🏆", labelColor: "#ffd76a",
        roofMain: "#7b4cb5", roofDark: "#533180", roofLight: "#a777e3",
        doorColor: "#3e2e5c",
        action: "arena",
        prompt: "Enter Colosseum · Mock Exam",
      },
      {
        id: "town_codex",
        x: 17, y: 11, w: 4, h: 3,
        doorX: 19, doorY: 11,
        label: "CODEX HALL", icon: "👑", labelColor: "#6df5a6",
        roofMain: "#2d8a68", roofDark: "#1e5e47", roofLight: "#4cc294",
        doorColor: "#3d3326",
        action: "codex",
        prompt: "Open Hero, Bestiary & Badges",
      },
    ];

    for (const b of bDefs) {
      this.buildings.push(b);
      for (let by = b.y; by < b.y + b.h; by++) {
        for (let bx = b.x; bx < b.x + b.w; bx++) {
          this.grid[by][bx] = 1;
        }
      }
      // Make door step walkable & triggerable
      this.entities.push({
        id: b.id,
        type: "building",
        x: b.doorX,
        y: b.doorY === 11 ? 10.6 : b.doorY,
        hitRadius: 1.0,
        label: b.prompt,
        action: () => this.cb.onTownAction?.(b.action),
      });
    }

    // Scenic trees & flower beds
    const treeCoords = [
      [1, 1], [2, 1], [8, 1], [9, 1], [14, 1], [15, 1], [21, 1], [22, 1],
      [1, 5], [2, 6], [21, 6], [22, 5], [1, 12], [22, 12],
      [8, 13], [15, 13], [9, 14], [14, 14],
    ];
    for (const [tx, ty] of treeCoords) {
      if (this.grid[ty]?.[tx] === 0) {
        this.grid[ty][tx] = 1;
        this.decor.push({ type: "tree", x: tx, y: ty, palette: "oak" });
      }
    }
    const flowers = [
      [7, 7], [8, 7], [15, 7], [16, 7], [7, 10], [8, 10], [15, 10], [16, 10],
      [10, 4], [13, 4], [10, 12], [13, 12],
    ];
    for (const [fx, fy] of flowers) {
      this.decor.push({ type: "flowers", x: fx, y: fy });
    }

    // Warm lanterns around plaza
    for (const [lx, ly] of [[9, 7], [14, 7], [9, 10], [14, 10], [10, 2], [13, 2]]) {
      this.decor.push({ type: "lantern", x: lx, y: ly });
    }

    // Fireflies / golden dusk sparkles
    for (let i = 0; i < 20; i++) {
      this.particles.push({
        x: Math.random() * this.mapW * TILE,
        y: Math.random() * this.mapH * TILE,
        vx: (Math.random() - 0.5) * 14,
        vy: (Math.random() - 0.5) * 12,
        phase: Math.random() * Math.PI * 2,
        color: i % 3 === 0 ? "#6df5a6" : "#ffe48a",
      });
    }

    this.hero.x = 11.5;
    this.hero.y = 10;
    this.hero.tx = 11.5;
    this.hero.ty = 10;
    this.hero.dir = "up";
    this.petPos = { x: 10.7, y: 10 };
    this.pathQueue = [];
    this.pendingInteract = null;
    this.cb.onZoneChange?.({
      mode: "town",
      title: "Pythoria Hub Town",
      badge: "SAFE ZONE",
      sub: "Visit the Shrine, Shop, Colosseum, or step through the World Gate.",
    });
    this.audio?.startBgm("town");
  }

  enterTown(spawn = "plaza") {
    this.buildTown();
    if (spawn === "shrine") {
      this.hero.x = 11.5;
      this.hero.y = 9.8;
      this.spawnFloater("SHRINED +50% HP", "#46e088", 11.5, 9.2);
    } else if (spawn === "gate") {
      this.hero.x = 11.5;
      this.hero.y = 3.2;
      this.hero.dir = "down";
    }
    this.petPos = { x: this.hero.x - 0.7, y: this.hero.y };
  }

  // =========================================================================
  // DYNAMIC CHAPTER DUNGEON (20 x 14)
  // =========================================================================
  enterDungeon(chapter, chapterIndex = 0, profile = null, resetFloor = false) {
    if (!chapter) return;
    const biome = pickChapterBiome(chapter, chapterIndex);
    let floor = this.dungeonCache.get(chapter.id);
    if (!floor || resetFloor) {
      floor = {
        chapterId: chapter.id,
        defeatedMonsterIds: new Set(),
      };
      this.dungeonCache.set(chapter.id, floor);
    }

    this.mode = "dungeon";
    this.activeDungeon = { chapter, biome, chapterIndex, floor };
    this.mapW = 20;
    this.mapH = 14;
    this.grid = Array.from({ length: this.mapH }, () => Array(this.mapW).fill(0));
    this.buildings = [];
    this.entities = [];
    this.decor = [];
    this.particles = [];

    // Outer walls
    for (let x = 0; x < this.mapW; x++) {
      this.grid[0][x] = 1;
      this.grid[1][x] = 1;
      this.grid[this.mapH - 1][x] = 1;
    }
    for (let y = 0; y < this.mapH; y++) {
      this.grid[y][0] = 1;
      this.grid[y][this.mapW - 1] = 1;
    }

    // Main central walkway to Boss Altar
    for (let y = 2; y <= 12; y++) {
      this.grid[y][9] = 2;
      this.grid[y][10] = 2;
    }
    for (let x = 3; x <= 16; x++) {
      this.grid[6][x] = 2;
      this.grid[7][x] = 2;
    }

    // Decorative stone pillars creating tactical lanes
    const pillars = [
      [5, 4], [14, 4], [5, 9], [14, 9],
    ];
    for (const [px, py] of pillars) {
      this.grid[py][px] = 1;
      this.decor.push({ type: "pillar", x: px, y: py });
    }
    // Glowing crystals / braziers along north boss sanctuary
    for (const [cx, cy] of [[7, 2], [12, 2], [2, 2], [17, 2], [2, 11], [17, 11]]) {
      this.decor.push({ type: "crystal", x: cx, y: cy });
    }

    // North Boss Altar
    this.entities.push({
      id: `altar_${chapter.id}`,
      type: "boss_altar",
      x: 9.5,
      y: 2.9,
      hitRadius: 1.25,
      sprite: "boss_serpent",
      label: `Boss Altar · ${chapter.coding_total || 0} Boss${(chapter.coding_total || 0) === 1 ? "" : "es"}`,
      action: () => this.cb.onBossAltar?.(chapter, biome),
    });

    // South Return Portal to Pythoria
    this.entities.push({
      id: "portal_return",
      type: "portal",
      x: 9.5,
      y: 12.2,
      hitRadius: 1.0,
      label: "Return to Pythoria",
      action: () => this.enterTown("gate"),
    });

    // Treasure Chests (2 per chapter dungeon)
    const opened = new Set(profile?.opened_chests || []);
    const chestCoords = [[2, 6], [17, 6]];
    chestCoords.forEach(([cx, cy], idx) => {
      const chestId = `chest_${chapter.id}_${idx + 1}`;
      const isOpen = opened.has(chestId);
      this.entities.push({
        id: chestId,
        type: "chest",
        x: cx,
        y: cy,
        opened: isOpen,
        hitRadius: 0.9,
        label: isOpen ? "Empty Chest" : "Open Treasure Chest",
        action: () => {
          if (this.cb.onChestOpen) this.cb.onChestOpen(chestId, chapter.id, cx, cy);
        },
      });
    });

    // Roaming Normal MCQ Monsters
    const normalSpots = [[4, 6], [15, 7], [7, 10], [12, 10], [3, 9]];
    const normalTotal = Math.min(5, Math.max(2, (chapter.mcq_total || 4) - (chapter.gotcha_total || 0)));
    for (let i = 0; i < normalTotal; i++) {
      const entId = `mob_${chapter.id}_${i}`;
      const [mx, my] = normalSpots[i];
      this.entities.push({
        id: entId,
        type: "monster",
        isElite: false,
        sprite: pickMonsterForChapter(chapter, false),
        x: mx,
        y: my,
        homeX: mx,
        homeY: my,
        phase: Math.random() * Math.PI * 2,
        removed: floor.defeatedMonsterIds.has(entId),
        hitRadius: 0.9,
        label: "Battle Monster (MCQ)",
        action: () => this.cb.onEncounter?.({ chapter, biome, isElite: false, monsterId: pickMonsterForChapter(chapter, false), entityId: entId }),
      });
    }

    // Glowing Elite Edge-Case Gotcha Guardians
    const eliteSpots = [[3, 3], [16, 3], [12, 4]];
    const eliteTotal = Math.min(3, chapter.gotcha_total || 0);
    for (let i = 0; i < eliteTotal; i++) {
      const entId = `elite_${chapter.id}_${i}`;
      const [ex, ey] = eliteSpots[i];
      this.entities.push({
        id: entId,
        type: "monster",
        isElite: true,
        sprite: "mon_wraith",
        x: ex,
        y: ey,
        homeX: ex,
        homeY: ey,
        phase: Math.random() * Math.PI * 2,
        removed: floor.defeatedMonsterIds.has(entId),
        hitRadius: 0.95,
        label: "⚡ Elite Gotcha Guardian",
        action: () => this.cb.onEncounter?.({ chapter, biome, isElite: true, monsterId: "mon_wraith", entityId: entId }),
      });
    }

    // Ambient biome particles
    for (let i = 0; i < 22; i++) {
      this.particles.push({
        x: Math.random() * this.mapW * TILE,
        y: Math.random() * this.mapH * TILE,
        vx: (Math.random() - 0.5) * 18,
        vy: biome.id === "volcano" ? -16 - Math.random() * 14 : (Math.random() - 0.5) * 12,
        phase: Math.random() * Math.PI * 2,
        color: biome.accent,
      });
    }

    this.hero.x = 9.5;
    this.hero.y = 11.1;
    this.hero.dir = "up";
    this.petPos = { x: 8.7, y: 11.1 };
    this.pathQueue = [];
    this.pendingInteract = null;
    this.updateDungeonHud();

    this.cb.onZoneChange?.({
      mode: "dungeon",
      title: `Ch.${String(chapter.order_index).padStart(2, "0")} · ${biome.name}`,
      badge: "DUNGEON",
      sub: chapter.title,
    });
    this.audio?.startBgm("dungeon");
  }

  markMonsterDefeated(entityId) {
    const ent = this.entities.find((e) => e.id === entityId);
    if (ent) ent.removed = true;
    if (this.activeDungeon?.floor && entityId) {
      this.activeDungeon.floor.defeatedMonsterIds.add(entityId);
    }
    this.updateDungeonHud();
  }

  markChestOpened(chestId) {
    const ent = this.entities.find((e) => e.id === chestId);
    if (ent) {
      ent.opened = true;
      ent.label = "Empty Chest";
    }
    this.updateDungeonHud();
  }

  resetCurrentDungeonAndRespawn() {
    if (this.activeDungeon?.chapter) {
      this.dungeonCache.delete(this.activeDungeon.chapter.id);
    }
    this.enterTown("shrine");
  }

  updateDungeonHud() {
    if (this.mode !== "dungeon") {
      this.cb.onDungeonStats?.(null);
      return;
    }
    const mobsLeft = this.entities.filter((e) => e.type === "monster" && !e.removed).length;
    const chestsLeft = this.entities.filter((e) => e.type === "chest" && !e.opened).length;
    this.cb.onDungeonStats?.({ mobsLeft, chestsLeft });
  }

  // =========================================================================
  // PATHFINDING & INTERACTION
  // =========================================================================
  isWalkable(tx, ty) {
    if (tx < 0 || ty < 0 || tx >= this.mapW || ty >= this.mapH) return false;
    return this.grid[ty][tx] !== 1 && this.grid[ty][tx] !== 3;
  }

  walkToAndInteract(ent) {
    const hx = Math.round(this.hero.x);
    const hy = Math.round(this.hero.y);
    const tx = Math.round(ent.x);
    const ty = Math.round(ent.y);
    if (Math.hypot(this.hero.x - ent.x, this.hero.y - ent.y) <= 1.5) {
      this.pendingInteract = null;
      this.pathQueue = [];
      ent.action?.();
      return;
    }
    // Find nearest walkable neighbor to entity
    const candidates = [
      [tx, ty], [tx, ty + 1], [tx, ty - 1], [tx - 1, ty], [tx + 1, ty],
      [tx - 1, ty + 1], [tx + 1, ty + 1],
    ].filter(([x, y]) => this.isWalkable(x, y));
    if (!candidates.length) {
      ent.action?.();
      return;
    }
    candidates.sort((a, b) => Math.hypot(a[0] - hx, a[1] - hy) - Math.hypot(b[0] - hx, b[1] - hy));
    const goal = candidates[0];
    this.pathQueue = this.findPath(hx, hy, goal[0], goal[1]);
    this.pendingInteract = ent;
  }

  findPath(sx, sy, gx, gy) {
    if (!this.isWalkable(gx, gy)) {
      const alt = [[gx, gy + 1], [gx, gy - 1], [gx - 1, gy], [gx + 1, gy]].find(([x, y]) => this.isWalkable(x, y));
      if (!alt) return [];
      [gx, gy] = alt;
    }
    const key = (x, y) => `${x},${y}`;
    const q = [[sx, sy]];
    const prev = new Map();
    prev.set(key(sx, sy), null);
    let found = false;
    while (q.length) {
      const [cx, cy] = q.shift();
      if (cx === gx && cy === gy) { found = true; break; }
      for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
        const nk = key(nx, ny);
        if (!prev.has(nk) && this.isWalkable(nx, ny)) {
          prev.set(nk, [cx, cy]);
          q.push([nx, ny]);
        }
      }
    }
    if (!found) return [];
    const path = [];
    let cur = [gx, gy];
    while (cur && !(cur[0] === sx && cur[1] === sy)) {
      path.push({ x: cur[0], y: cur[1] });
      cur = prev.get(key(cur[0], cur[1]));
    }
    path.reverse();
    return path;
  }

  tryInteract() {
    if (this.nearestTarget && !this.nearestTarget.removed) {
      this.audio?.playConfirm();
      this.nearestTarget.action?.();
    }
  }

  // =========================================================================
  // UPDATE LOOP
  // =========================================================================
  update(dt) {
    this.animClock += dt;

    let dx = 0;
    let dy = 0;
    if (this.isActiveView() && !this.hasOpenDialog()) {
      if (this.keys.has("arrowleft") || this.keys.has("a")) dx -= 1;
      if (this.keys.has("arrowright") || this.keys.has("d")) dx += 1;
      if (this.keys.has("arrowup") || this.keys.has("w")) dy -= 1;
      if (this.keys.has("arrowdown") || this.keys.has("s")) dy += 1;
    }

    const speed = 5.4;
    let moving = false;

    if (dx !== 0 || dy !== 0) {
      const len = Math.hypot(dx, dy);
      dx /= len;
      dy /= len;
      this.tryMove(dx * speed * dt, dy * speed * dt);
      if (Math.abs(dx) > Math.abs(dy)) this.hero.dir = dx < 0 ? "left" : "right";
      else this.hero.dir = dy < 0 ? "up" : "down";
      moving = true;
    } else if (this.pathQueue.length) {
      const next = this.pathQueue[0];
      const ddx = next.x - this.hero.x;
      const ddy = next.y - this.hero.y;
      const dist = Math.hypot(ddx, ddy);
      if (dist < 0.14) {
        this.hero.x = next.x;
        this.hero.y = next.y;
        this.pathQueue.shift();
        if (!this.pathQueue.length && this.pendingInteract) {
          const target = this.pendingInteract;
          this.pendingInteract = null;
          if (!target.removed) {
            this.audio?.playConfirm();
            target.action?.();
          }
        }
      } else {
        this.hero.x += (ddx / dist) * speed * dt;
        this.hero.y += (ddy / dist) * speed * dt;
        if (Math.abs(ddx) > Math.abs(ddy)) this.hero.dir = ddx < 0 ? "left" : "right";
        else this.hero.dir = ddy < 0 ? "up" : "down";
        moving = true;
      }
    }

    if (moving) {
      this.hero.walkTimer += dt;
      this.hero.walkFrame = Math.floor(this.hero.walkTimer * 8) % 2 + 1;
      this.audio?.playStep();
    } else {
      this.hero.walkFrame = 0;
    }

    // Companion pet follows hero smoothly
    const pxDiff = this.hero.x - 0.72 - this.petPos.x;
    const pyDiff = this.hero.y + 0.08 - this.petPos.y;
    const pd = Math.hypot(pxDiff, pyDiff);
    if (pd > 0.25) {
      this.petPos.x += pxDiff * Math.min(1, dt * 4.2);
      this.petPos.y += pyDiff * Math.min(1, dt * 4.2);
    }

    // Gentle roaming monster sway
    for (const ent of this.entities) {
      if (ent.type === "monster" && !ent.removed) {
        ent.x = ent.homeX + Math.sin(this.animClock * 1.1 + ent.phase) * 0.22;
        ent.y = ent.homeY + Math.cos(this.animClock * 0.9 + ent.phase) * 0.14;
      }
    }

    // Nearest interactable prompt
    let best = null;
    let bestDist = 1.65;
    for (const ent of this.entities) {
      if (ent.removed) continue;
      const d = Math.hypot(this.hero.x - ent.x, this.hero.y - ent.y);
      if (d < bestDist) {
        bestDist = d;
        best = ent;
      }
    }
    if (best !== this.nearestTarget) {
      this.nearestTarget = best;
      this.cb.onNearestTarget?.(best);
    }

    // Particles & floaters
    for (const p of this.particles) {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (p.x < 0) p.x = this.mapW * TILE;
      if (p.x > this.mapW * TILE) p.x = 0;
      if (p.y < 0) p.y = this.mapH * TILE;
      if (p.y > this.mapH * TILE) p.y = 0;
    }
    for (let i = this.floaters.length - 1; i >= 0; i--) {
      const f = this.floaters[i];
      f.life -= dt;
      f.y -= 28 * dt;
      if (f.life <= 0) this.floaters.splice(i, 1);
    }

    // Camera smoothly centers hero (or centers map if smaller than viewport)
    const worldPxW = this.mapW * TILE;
    const worldPxH = this.mapH * TILE;
    let targetX = this.hero.x * TILE + TILE / 2 - this.canvas.width / 2;
    let targetY = this.hero.y * TILE + TILE / 2 - this.canvas.height / 2;
    if (worldPxW <= this.canvas.width) targetX = (worldPxW - this.canvas.width) / 2;
    else targetX = Math.max(0, Math.min(worldPxW - this.canvas.width, targetX));
    if (worldPxH <= this.canvas.height) targetY = (worldPxH - this.canvas.height) / 2;
    else targetY = Math.max(0, Math.min(worldPxH - this.canvas.height, targetY));
    this.camera.x += (targetX - this.camera.x) * Math.min(1, dt * 10);
    this.camera.y += (targetY - this.camera.y) * Math.min(1, dt * 10);
  }

  tryMove(stepX, stepY) {
    const nx = this.hero.x + stepX;
    const ny = this.hero.y + stepY;
    if (this.canStandAt(nx, this.hero.y)) this.hero.x = nx;
    if (this.canStandAt(this.hero.x, ny)) this.hero.y = ny;
  }

  canStandAt(x, y) {
    const pad = 0.28;
    return (
      this.isWalkable(Math.floor(x - pad), Math.floor(y - pad + 0.5)) &&
      this.isWalkable(Math.floor(x + pad), Math.floor(y - pad + 0.5)) &&
      this.isWalkable(Math.floor(x - pad), Math.floor(y + pad + 0.5)) &&
      this.isWalkable(Math.floor(x + pad), Math.floor(y + pad + 0.5))
    );
  }

  // =========================================================================
  // RENDERING
  // =========================================================================
  render() {
    const ctx = this.ctx;
    ctx.imageSmoothingEnabled = false;
    const biome = this.activeDungeon?.biome;
    ctx.fillStyle = this.mode === "town" ? "#192d22" : (biome?.bgVoid || "#121024");
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);

    ctx.save();
    ctx.translate(-Math.round(this.camera.x), -Math.round(this.camera.y));

    this.renderTiles(ctx, biome);
    this.renderDecorBase(ctx, biome);

    // Draw World Gate Arch / Portal at north
    if (this.mode === "town") {
      this.renderWorldGate(ctx, 11 * TILE, 0.2 * TILE);
      this.renderShrineFountain(ctx, 11 * TILE, 7.6 * TILE);
    }

    // Y-sorted render list: buildings, trees, chests, monsters, altar, pet, hero
    const drawList = [];

    for (const b of this.buildings) {
      drawList.push({
        y: (b.y + b.h) * TILE,
        fn: () => this.sprites.drawBuilding(ctx, b.x * TILE, b.y * TILE, b.w, b.h, TILE, b),
      });
    }

    for (const d of this.decor) {
      if (d.type === "tree") {
        drawList.push({
          y: (d.y + 1) * TILE,
          fn: () => this.sprites.drawTree(ctx, d.x * TILE, d.y * TILE - 10, TILE + 8, d.palette),
        });
      } else if (d.type === "pillar") {
        drawList.push({
          y: (d.y + 1) * TILE,
          fn: () => this.renderPillar(ctx, d.x * TILE, d.y * TILE, biome),
        });
      } else if (d.type === "crystal") {
        drawList.push({
          y: (d.y + 0.9) * TILE,
          fn: () => this.renderCrystal(ctx, d.x * TILE, d.y * TILE, biome),
        });
      } else if (d.type === "lantern") {
        drawList.push({
          y: (d.y + 1) * TILE,
          fn: () => this.renderLantern(ctx, d.x * TILE, d.y * TILE),
        });
      }
    }

    for (const ent of this.entities) {
      if (ent.removed) continue;
      if (ent.type === "chest") {
        drawList.push({ y: (ent.y + 0.9) * TILE, fn: () => this.renderChest(ctx, ent) });
      } else if (ent.type === "monster") {
        drawList.push({ y: (ent.y + 0.95) * TILE, fn: () => this.renderMonster(ctx, ent) });
      } else if (ent.type === "boss_altar") {
        drawList.push({ y: (ent.y + 1.0) * TILE, fn: () => this.renderBossAltar(ctx, ent, biome) });
      } else if (ent.type === "portal") {
        drawList.push({ y: (ent.y + 0.4) * TILE, fn: () => this.renderReturnPortal(ctx, ent) });
      }
    }

    // Companion Pet
    if (this.hero.petSprite) {
      drawList.push({
        y: (this.petPos.y + 0.92) * TILE,
        fn: () => {
          const pImg = this.sprites.get(this.hero.petId);
          if (!pImg) return;
          const bob = Math.sin(this.animClock * 4.5) * 3;
          ctx.fillStyle = "rgba(0,0,0,0.28)";
          ctx.beginPath();
          ctx.ellipse(this.petPos.x * TILE + TILE / 2, this.petPos.y * TILE + TILE - 4, 10, 4, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.drawImage(pImg, this.petPos.x * TILE + 8, this.petPos.y * TILE + 8 + bob, 30, 30);
        },
      });
    }

    // Player Hero
    drawList.push({
      y: (this.hero.y + 0.98) * TILE,
      fn: () => this.sprites.drawHeroSprite(ctx, this.hero.x * TILE, this.hero.y * TILE, TILE, this.hero.classId, this.hero.dir, this.hero.walkFrame),
    });

    drawList.sort((a, b) => a.y - b.y);
    for (const item of drawList) item.fn();

    // Particles
    for (const p of this.particles) {
      const a = 0.35 + 0.45 * Math.abs(Math.sin(this.animClock * 2.5 + p.phase));
      ctx.globalAlpha = a;
      ctx.fillStyle = p.color;
      ctx.fillRect(Math.round(p.x), Math.round(p.y), 3, 3);
    }
    ctx.globalAlpha = 1;

    // Floating canvas messages
    for (const f of this.floaters) {
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, f.life / f.maxLife));
      ctx.font = 'bold 11px "Silkscreen", monospace';
      ctx.textAlign = "center";
      ctx.fillStyle = "#090814";
      ctx.fillText(f.text, f.x + 2, f.y + 2);
      ctx.fillStyle = f.color;
      ctx.fillText(f.text, f.x, f.y);
      ctx.restore();
    }

    ctx.restore();
  }

  renderTiles(ctx, biome) {
    for (let y = 0; y < this.mapH; y++) {
      for (let x = 0; x < this.mapW; x++) {
        const px = x * TILE;
        const py = y * TILE;
        const t = this.grid[y][x];
        const checker = (x + y) % 2 === 0;

        if (this.mode === "town") {
          if (t === 2) {
            ctx.fillStyle = checker ? "#c8b594" : "#bda886";
            ctx.fillRect(px, py, TILE, TILE);
            ctx.strokeStyle = "#9c8767";
            ctx.lineWidth = 1;
            ctx.strokeRect(px + 1, py + 1, TILE - 2, TILE - 2);
          } else {
            ctx.fillStyle = checker ? "#3d7a40" : "#366f39";
            ctx.fillRect(px, py, TILE, TILE);
            if ((x * 7 + y * 13) % 5 === 0) {
              ctx.fillStyle = "#529b50";
              ctx.fillRect(px + 8, py + 12, 4, 4);
              ctx.fillRect(px + 28, py + 28, 4, 4);
            }
          }
          if (y === 0 || y === this.mapH - 1 || x === 0 || x === this.mapW - 1) {
            this.sprites.drawTree(ctx, px, py - 8, TILE + 2, "oak");
          }
        } else {
          // Dungeon Biome Tiles
          if (y <= 1 || y === this.mapH - 1 || x === 0 || x === this.mapW - 1) {
            ctx.fillStyle = y === 1 ? biome.wallFront : biome.wallTop;
            ctx.fillRect(px, py, TILE, TILE);
            ctx.strokeStyle = "rgba(0,0,0,0.35)";
            ctx.strokeRect(px + 0.5, py + 0.5, TILE - 1, TILE - 1);
            if (y === 1) {
              ctx.fillStyle = biome.wallTop;
              ctx.fillRect(px, py, TILE, 10);
            }
          } else if (t === 2) {
            ctx.fillStyle = checker ? biome.path : biome.pathEdge;
            ctx.fillRect(px, py, TILE, TILE);
            ctx.fillStyle = "rgba(255,255,255,0.06)";
            ctx.fillRect(px + 2, py + 2, TILE - 4, 3);
          } else {
            ctx.fillStyle = checker ? biome.floorA : biome.floorB;
            ctx.fillRect(px, py, TILE, TILE);
            if ((x * 11 + y * 5) % 6 === 0) {
              ctx.fillStyle = biome.floorAccent;
              ctx.fillRect(px + 10, py + 14, 6, 4);
            }
          }
        }
      }
    }
  }

  renderDecorBase(ctx) {
    for (const d of this.decor) {
      if (d.type === "flowers") {
        const px = d.x * TILE;
        const py = d.y * TILE;
        ctx.fillStyle = "#ffdf6e";
        ctx.fillRect(px + 10, py + 14, 5, 5);
        ctx.fillStyle = "#ff85b3";
        ctx.fillRect(px + 24, py + 24, 5, 5);
        ctx.fillStyle = "#7ce0ff";
        ctx.fillRect(px + 18, py + 8, 4, 4);
      }
    }
  }

  renderWorldGate(ctx, x, y) {
    const cx = x + TILE;
    const cy = y + TILE * 1.1;
    // Stone arch
    ctx.fillStyle = "#6c648f";
    ctx.fillRect(x - 4, y + 6, TILE * 2 + 8, TILE * 1.45);
    ctx.fillStyle = "#9187bd";
    ctx.fillRect(x, y + 10, TILE * 2, 12);
    // Glowing swirling portal core
    const pulse = 0.8 + 0.2 * Math.sin(this.animClock * 4);
    const grad = ctx.createRadialGradient(cx, cy, 4, cx, cy, 34 * pulse);
    grad.addColorStop(0, "#ffffff");
    grad.addColorStop(0.35, "#c594ff");
    grad.addColorStop(0.75, "#5c30d9");
    grad.addColorStop(1, "#1e1240");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(cx, cy + 4, 24, 28, 0, 0, Math.PI * 2);
    ctx.fill();

    // Label
    ctx.font = 'bold 10px "Silkscreen", monospace';
    ctx.textAlign = "center";
    ctx.fillStyle = "rgba(14,12,30,0.9)";
    ctx.fillRect(cx - 56, y - 10, 112, 16);
    ctx.strokeStyle = "#d99bff";
    ctx.strokeRect(cx - 56, y - 10, 112, 16);
    ctx.fillStyle = "#f2c9ff";
    ctx.fillText("WORLD GATE", cx, y + 2);
  }

  renderShrineFountain(ctx, x, y) {
    const cx = x + TILE;
    const cy = y + TILE * 0.65;
    // Basin
    ctx.fillStyle = "#8d9ab0";
    ctx.beginPath();
    ctx.ellipse(cx, cy + 6, 38, 22, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#2ac2cc";
    ctx.beginPath();
    ctx.ellipse(cx, cy + 4, 30, 15, 0, 0, Math.PI * 2);
    ctx.fill();
    // Floating Emerald Crystal
    const bob = Math.sin(this.animClock * 3) * 4;
    ctx.fillStyle = "#46e088";
    ctx.beginPath();
    ctx.moveTo(cx, cy - 26 + bob);
    ctx.lineTo(cx + 12, cy - 8 + bob);
    ctx.lineTo(cx, cy + 6 + bob);
    ctx.lineTo(cx - 12, cy - 8 + bob);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#b5ffd4";
    ctx.fillRect(cx - 3, cy - 16 + bob, 4, 12);

    ctx.font = 'bold 9px "Silkscreen", monospace';
    ctx.textAlign = "center";
    ctx.fillStyle = "rgba(14,12,30,0.88)";
    ctx.fillRect(cx - 42, cy - 46, 84, 14);
    ctx.strokeStyle = "#46e088";
    ctx.strokeRect(cx - 42, cy - 46, 84, 14);
    ctx.fillStyle = "#85ffb8";
    ctx.fillText("SHRINE", cx, cy - 35);
  }

  renderLantern(ctx, x, y) {
    ctx.fillStyle = "#3a3245";
    ctx.fillRect(x + 19, y + 14, 6, 28);
    ctx.fillStyle = "#ffe07d";
    ctx.fillRect(x + 16, y + 6, 12, 10);
    const glow = ctx.createRadialGradient(x + 22, y + 11, 2, x + 22, y + 11, 26);
    glow.addColorStop(0, "rgba(255, 214, 102, 0.45)");
    glow.addColorStop(1, "rgba(255, 214, 102, 0)");
    ctx.fillStyle = glow;
    ctx.fillRect(x - 6, y - 16, 56, 56);
  }

  renderPillar(ctx, x, y, biome) {
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.fillRect(x + 6, y + TILE - 4, TILE - 6, 8);
    ctx.fillStyle = biome?.wallFront || "#2a2845";
    ctx.fillRect(x + 8, y - 6, TILE - 16, TILE + 4);
    ctx.fillStyle = biome?.wallTop || "#494670";
    ctx.fillRect(x + 5, y - 10, TILE - 10, 10);
    ctx.fillStyle = biome?.accent || "#f0c44b";
    ctx.fillRect(x + 18, y + 10, 8, 8);
  }

  renderCrystal(ctx, x, y, biome) {
    const glow = 0.35 + 0.2 * Math.sin(this.animClock * 3.5 + x);
    ctx.fillStyle = biome?.crystal || "#59bfff";
    ctx.beginPath();
    ctx.moveTo(x + 22, y + 4);
    ctx.lineTo(x + 32, y + 24);
    ctx.lineTo(x + 22, y + 36);
    ctx.lineTo(x + 12, y + 24);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = glow;
    const g = ctx.createRadialGradient(x + 22, y + 20, 2, x + 22, y + 20, 32);
    g.addColorStop(0, biome?.crystal || "#59bfff");
    g.addColorStop(1, "transparent");
    ctx.fillStyle = g;
    ctx.fillRect(x - 10, y - 12, 64, 64);
    ctx.globalAlpha = 1;
  }

  renderChest(ctx, ent) {
    const px = ent.x * TILE;
    const py = ent.y * TILE;
    const img = this.sprites.get("prop_chest");
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.beginPath();
    ctx.ellipse(px + TILE / 2, py + TILE - 5, 16, 6, 0, 0, Math.PI * 2);
    ctx.fill();
    if (img) {
      ctx.save();
      if (ent.opened) ctx.globalAlpha = 0.45;
      ctx.drawImage(img, px + 4, py + 4, TILE - 8, TILE - 8);
      ctx.restore();
    } else {
      ctx.fillStyle = ent.opened ? "#5c4a38" : "#f0c44b";
      ctx.fillRect(px + 8, py + 12, TILE - 16, TILE - 20);
    }
    if (!ent.opened) {
      const sp = Math.sin(this.animClock * 5) * 2;
      ctx.fillStyle = "#fff5a8";
      ctx.fillRect(px + TILE / 2 - 2, py - 2 + sp, 4, 4);
    }
  }

  renderMonster(ctx, ent) {
    const px = ent.x * TILE;
    const py = ent.y * TILE;
    const bob = Math.sin(this.animClock * 3.5 + ent.phase) * 4;
    if (ent.isElite) {
      ctx.save();
      const g = ctx.createRadialGradient(px + TILE / 2, py + TILE / 2, 4, px + TILE / 2, py + TILE / 2, 34);
      g.addColorStop(0, "rgba(214, 112, 255, 0.55)");
      g.addColorStop(1, "rgba(214, 112, 255, 0)");
      ctx.fillStyle = g;
      ctx.fillRect(px - 14, py - 14, TILE + 28, TILE + 28);
      ctx.restore();
    }
    ctx.fillStyle = "rgba(0,0,0,0.36)";
    ctx.beginPath();
    ctx.ellipse(px + TILE / 2, py + TILE - 4, 16, 6, 0, 0, Math.PI * 2);
    ctx.fill();
    const img = this.sprites.get(ent.sprite);
    if (img) {
      ctx.drawImage(img, px - 2, py - 6 + bob, TILE + 4, TILE + 4);
    }
    if (ent.isElite) {
      ctx.font = 'bold 9px "Silkscreen", monospace';
      ctx.textAlign = "center";
      ctx.fillStyle = "#e6b8ff";
      ctx.fillText("ELITE", px + TILE / 2, py - 8 + bob);
    }
  }

  renderBossAltar(ctx, ent, biome) {
    const cx = ent.x * TILE + TILE / 2;
    const cy = ent.y * TILE + TILE / 2;
    // Glowing summoning circle
    ctx.save();
    ctx.strokeStyle = "#ff6b80";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.ellipse(cx, cy + 16, 42, 20, 0, 0, Math.PI * 2);
    ctx.stroke();
    const g = ctx.createRadialGradient(cx, cy + 16, 6, cx, cy + 16, 46);
    g.addColorStop(0, "rgba(255, 107, 128, 0.48)");
    g.addColorStop(1, "rgba(255, 107, 128, 0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy + 16, 46, 0, Math.PI * 2);
    ctx.fill();

    const img = this.sprites.get("boss_serpent");
    const bob = Math.sin(this.animClock * 2.4) * 5;
    if (img) ctx.drawImage(img, cx - 34, cy - 42 + bob, 68, 72);

    ctx.font = 'bold 10px "Silkscreen", monospace';
    ctx.textAlign = "center";
    ctx.fillStyle = "rgba(18,12,28,0.92)";
    ctx.fillRect(cx - 56, cy - 52, 112, 16);
    ctx.strokeStyle = "#ff6b80";
    ctx.strokeRect(cx - 56, cy - 52, 112, 16);
    ctx.fillStyle = "#ffb8c5";
    ctx.fillText("BOSS ALTAR", cx, cy - 40);
    ctx.restore();
  }

  renderReturnPortal(ctx, ent) {
    const cx = ent.x * TILE + TILE / 2;
    const cy = ent.y * TILE + TILE / 2;
    const g = ctx.createRadialGradient(cx, cy, 4, cx, cy, 24);
    g.addColorStop(0, "#ffffff");
    g.addColorStop(0.5, "#6bc4ff");
    g.addColorStop(1, "rgba(107,196,255,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, 24, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = 'bold 9px "Silkscreen", monospace';
    ctx.textAlign = "center";
    ctx.fillStyle = "#a3dcff";
    ctx.fillText("PYTHORIA", cx, cy + 22);
  }
}
