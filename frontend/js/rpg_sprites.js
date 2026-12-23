/* Sprite preloader & procedural 16-bit tile/overworld atlas for Pythoria */

const ASSET_BASE = "/static/assets/rpg/";

export const RPG_ASSETS = [
  "hero_mage",
  "hero_knight",
  "hero_ranger",
  "pet_owl",
  "pet_fox",
  "pet_dragon",
  "mon_slime",
  "mon_goblin",
  "mon_golem",
  "mon_wraith",
  "boss_serpent",
  "boss_lich",
  "prop_chest",
  "bg_town_banner",
  "bg_meadow",
  "bg_forest",
  "bg_citadel",
  "bg_volcano",
];

export const BIOME_THEMES = {
  meadow: {
    id: "meadow",
    name: "Arithmetic Meadow",
    backdrop: `${ASSET_BASE}bg_meadow.png`,
    floorA: "#4b8c42",
    floorB: "#417e39",
    floorAccent: "#67ad53",
    path: "#c8a974",
    pathEdge: "#9d7e4c",
    wallTop: "#335c36",
    wallFront: "#264429",
    accent: "#6ee088",
    crystal: "#5ad4ff",
    bgVoid: "#172d1f",
  },
  forest: {
    id: "forest",
    name: "Stringwood Grove",
    backdrop: `${ASSET_BASE}bg_forest.png`,
    floorA: "#2a5d48",
    floorB: "#24503e",
    floorAccent: "#3b7d5e",
    path: "#7a6850",
    pathEdge: "#564837",
    wallTop: "#1a3b2e",
    wallFront: "#122920",
    accent: "#59f0c8",
    crystal: "#9ef06e",
    bgVoid: "#0e211a",
  },
  citadel: {
    id: "citadel",
    name: "Crystal Spire",
    backdrop: `${ASSET_BASE}bg_citadel.png`,
    floorA: "#2e355d",
    floorB: "#262c50",
    floorAccent: "#3e487a",
    path: "#495488",
    pathEdge: "#343d69",
    wallTop: "#1b203d",
    wallFront: "#13172e",
    accent: "#6bc4ff",
    crystal: "#52ffe8",
    bgVoid: "#0f1226",
  },
  volcano: {
    id: "volcano",
    name: "Ember Sanctum",
    backdrop: `${ASSET_BASE}bg_volcano.png`,
    floorA: "#432829",
    floorB: "#392122",
    floorAccent: "#5c3430",
    path: "#6e4635",
    pathEdge: "#4a2c22",
    wallTop: "#291618",
    wallFront: "#1c0e10",
    accent: "#ff9b42",
    crystal: "#ff5c42",
    bgVoid: "#160c0e",
  },
};

export function pickChapterBiome(chapter, index = 0) {
  const title = String(chapter?.title || "").toLowerCase();
  if (title.includes("string") || title.includes("collection") || title.includes("list") || title.includes("dict")) {
    return BIOME_THEMES.forest;
  }
  if (title.includes("numpy") || title.includes("matrix") || title.includes("array") || title.includes("flowchart") || title.includes("algorithm")) {
    return BIOME_THEMES.citadel;
  }
  if (title.includes("loop") || title.includes("while") || title.includes("condition") || title.includes("exception")) {
    return BIOME_THEMES.volcano;
  }
  if (title.includes("operator") || title.includes("math") || title.includes("bool")) {
    return BIOME_THEMES.meadow;
  }
  const pool = [BIOME_THEMES.meadow, BIOME_THEMES.forest, BIOME_THEMES.citadel, BIOME_THEMES.volcano];
  return pool[index % pool.length];
}

export function pickMonsterForChapter(chapter, isElite = false) {
  if (isElite) return "mon_wraith";
  const t = String(chapter?.title || "").toLowerCase();
  if (t.includes("numpy") || t.includes("matrix") || t.includes("collection") || t.includes("list")) return "mon_golem";
  if (t.includes("string") || t.includes("function") || t.includes("loop")) return Math.random() < 0.5 ? "mon_goblin" : "mon_slime";
  return Math.random() < 0.35 ? "mon_goblin" : "mon_slime";
}

export function pickBossForChapter(chapter, problemIdx = 0) {
  const t = String(chapter?.title || "").toLowerCase();
  if (t.includes("loop") || t.includes("function") || t.includes("condition")) {
    return problemIdx % 2 === 0 ? "boss_lich" : "boss_serpent";
  }
  return problemIdx % 2 === 0 ? "boss_serpent" : "boss_lich";
}

export function createSpriteBank() {
  const images = {};
  let loadedCount = 0;

  const promises = RPG_ASSETS.map(
    (name) =>
      new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          images[name] = img;
          loadedCount += 1;
          resolve(img);
        };
        img.onerror = () => {
          resolve(null);
        };
        img.src = `${ASSET_BASE}${name}.png`;
      })
  );

  // Small helper to draw crisp 16x16 pixel-art tiles directly
  function drawPixelRect(ctx, x, y, w, h, color) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  }

  function drawHeroSprite(ctx, px, py, size, heroClass, dir, walkFrame) {
    const bob = walkFrame === 1 ? -2 : walkFrame === 2 ? -1 : 0;
    const step = walkFrame === 1 ? -2 : walkFrame === 2 ? 2 : 0;

    // Ground shadow
    ctx.fillStyle = "rgba(0,0,0,0.34)";
    ctx.beginPath();
    ctx.ellipse(px + size / 2, py + size - 3, size * 0.34, size * 0.13, 0, 0, Math.PI * 2);
    ctx.fill();

    const img = images[`hero_${heroClass || "mage"}`];
    if (img) {
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      const drawW = size * 1.15;
      const drawH = size * 1.24;
      const cx = px + size / 2;
      const bottomY = py + size + bob + 2;
      ctx.translate(cx, bottomY);
      if (dir === "left") ctx.scale(-1, 1);
      // subtle tilt while walking
      if (step !== 0) ctx.rotate(step * 0.025);
      ctx.drawImage(img, -drawW / 2, -drawH, drawW, drawH);
      ctx.restore();
      return;
    }

    // Crisp pixel fallback
    const body = heroClass === "knight" ? "#3b82d6" : heroClass === "ranger" ? "#2fb06b" : "#6c52d6";
    drawPixelRect(ctx, px + 8, py + 12 + bob, size - 16, size - 18, body);
    drawPixelRect(ctx, px + 10, py + 4 + bob, size - 20, 10, "#ffd9a8");
  }

  function drawTree(ctx, x, y, s, palette = "oak") {
    const trunk = palette === "dark" ? "#3d2b24" : "#5e3e28";
    const c1 = palette === "dark" ? "#1c4a39" : "#246636";
    const c2 = palette === "dark" ? "#2d6b52" : "#388f45";
    const c3 = palette === "dark" ? "#469471" : "#60bd59";
    drawPixelRect(ctx, x + s * 0.38, y + s * 0.58, s * 0.24, s * 0.38, trunk);
    ctx.fillStyle = "rgba(0,0,0,0.22)";
    ctx.beginPath();
    ctx.ellipse(x + s / 2, y + s * 0.94, s * 0.36, s * 0.12, 0, 0, Math.PI * 2);
    ctx.fill();
    drawPixelRect(ctx, x + s * 0.10, y + s * 0.22, s * 0.80, s * 0.44, c1);
    drawPixelRect(ctx, x + s * 0.18, y + s * 0.06, s * 0.64, s * 0.46, c2);
    drawPixelRect(ctx, x + s * 0.26, y + s * 0.10, s * 0.42, s * 0.20, c3);
  }

  function drawBuilding(ctx, x, y, wTiles, hTiles, ts, opts) {
    const w = wTiles * ts;
    const h = hTiles * ts;
    // Drop shadow
    ctx.fillStyle = "rgba(0,0,0,0.32)";
    ctx.fillRect(x + 4, y + h - 4, w, 10);

    // Wall
    drawPixelRect(ctx, x + 2, y + ts * 1.15, w - 4, h - ts * 1.15, opts.wallColor || "#d9cdb4");
    drawPixelRect(ctx, x + 2, y + h - 10, w - 4, 10, opts.trimColor || "#7a6855");

    // Timber framing lines
    ctx.fillStyle = opts.beamColor || "#6e4e37";
    ctx.fillRect(x + 2, y + ts * 1.15, 4, h - ts * 1.15);
    ctx.fillRect(x + w - 6, y + ts * 1.15, 4, h - ts * 1.15);

    // Pitched Roof
    const roofH = ts * 1.35;
    drawPixelRect(ctx, x - 4, y + 6, w + 8, roofH, opts.roofDark || "#22467a");
    drawPixelRect(ctx, x, y, w, roofH - 6, opts.roofMain || "#3164ab");
    drawPixelRect(ctx, x + 6, y + 2, w - 12, 8, opts.roofLight || "#558ee0");
    // Roof tile stripes
    ctx.fillStyle = opts.roofDark || "#22467a";
    for (let rx = x + 6; rx < x + w - 8; rx += 14) {
      ctx.fillRect(rx, y + 12, 2, roofH - 12);
    }

    // Glowing windows
    const winColor = opts.winColor || "#ffd970";
    if (wTiles >= 3) {
      drawPixelRect(ctx, x + ts * 0.45, y + ts * 1.55, 14, 16, "#3b2c1e");
      drawPixelRect(ctx, x + ts * 0.45 + 2, y + ts * 1.55 + 2, 10, 12, winColor);
      drawPixelRect(ctx, x + w - ts * 0.45 - 14, y + ts * 1.55, 14, 16, "#3b2c1e");
      drawPixelRect(ctx, x + w - ts * 0.45 - 12, y + ts * 1.55 + 2, 10, 12, winColor);
    }

    // Door
    const doorW = 22;
    const doorX = x + w / 2 - doorW / 2;
    drawPixelRect(ctx, doorX - 2, y + h - 26, doorW + 4, 26, "#4d3523");
    drawPixelRect(ctx, doorX, y + h - 24, doorW, 24, opts.doorColor || "#784c2c");
    drawPixelRect(ctx, doorX + doorW - 6, y + h - 12, 3, 3, "#f0c44b");

    // Sign emblem badge on roof peak
    if (opts.icon) {
      ctx.font = `${Math.round(ts * 0.56)}px serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(opts.icon, x + w / 2, y + ts * 0.65);
    }

    // Floating crisp label banner above building
    if (opts.label) {
      ctx.save();
      ctx.font = `bold 10px "Silkscreen", monospace`;
      const tw = ctx.measureText(opts.label).width;
      const bx = x + w / 2 - tw / 2 - 7;
      const by = y - 18;
      ctx.fillStyle = "rgba(14, 12, 30, 0.90)";
      ctx.fillRect(bx, by, tw + 14, 16);
      ctx.strokeStyle = opts.labelColor || "#f0c44b";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(bx, by, tw + 14, 16);
      ctx.fillStyle = opts.labelColor || "#ffe48a";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(opts.label, x + w / 2, by + 8.5);
      ctx.restore();
    }
  }

  return {
    images,
    ready: Promise.all(promises),
    isLoaded: () => loadedCount > 0,
    get: (name) => images[name] || null,
    drawHeroSprite,
    drawTree,
    drawBuilding,
    drawPixelRect,
  };
}
