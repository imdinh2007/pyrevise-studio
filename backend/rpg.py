"""Authoritative 16-bit Pixel RPG state, catalog, combat math, and persistence."""

from __future__ import annotations

import json
import random
from typing import Any

from .config import load_config
from .database import get_conn, utc_now_iso

HERO_CLASSES: dict[str, dict[str, Any]] = {
    "mage": {
        "id": "mage",
        "name": "Python Mage",
        "role": "Arcane Scholar",
        "sprite": "/static/assets/rpg/hero_mage.png",
        "accent": "#8f7cff",
        "base_hp": 95,
        "base_atk": 16,
        "base_def": 4,
        "base_crit": 15,
        "hp_per_lv": 12,
        "atk_per_lv": 3,
        "def_per_lv": 1,
        "passive_label": "+15% XP from all battles",
        "xp_mult": 1.15,
        "gold_mult": 1.0,
        "dmg_taken_mult": 1.0,
        "desc": "Master of lambdas and arcane logic. High attack power and faster leveling.",
    },
    "knight": {
        "id": "knight",
        "name": "Syntax Knight",
        "role": "Bastion Guard",
        "sprite": "/static/assets/rpg/hero_knight.png",
        "accent": "#59bfff",
        "base_hp": 125,
        "base_atk": 13,
        "base_def": 7,
        "base_crit": 10,
        "hp_per_lv": 18,
        "atk_per_lv": 2,
        "def_per_lv": 2,
        "passive_label": "-20% damage taken from monsters",
        "xp_mult": 1.0,
        "gold_mult": 1.0,
        "dmg_taken_mult": 0.80,
        "desc": "Armored defender of clean syntax. Massive HP pool and forgiving defense.",
    },
    "ranger": {
        "id": "ranger",
        "name": "Data Ranger",
        "role": "Swift Scout",
        "sprite": "/static/assets/rpg/hero_ranger.png",
        "accent": "#46e088",
        "base_hp": 105,
        "base_atk": 14,
        "base_def": 5,
        "base_crit": 22,
        "hp_per_lv": 14,
        "atk_per_lv": 3,
        "def_per_lv": 1,
        "passive_label": "+25% Gold & high CRIT strikes",
        "xp_mult": 1.0,
        "gold_mult": 1.25,
        "dmg_taken_mult": 1.0,
        "desc": "Sharp-eyed hunter of edge cases. Lands frequent critical hits and extra loot.",
    },
}

SHOP_ITEMS: list[dict[str, Any]] = [
    # Consumables
    {
        "id": "potion_hp",
        "name": "Healing Potion",
        "category": "consumable",
        "price": 25,
        "icon": "🧪",
        "stat_text": "Restore 50% Max HP",
        "desc": "Warm emerald tonic brewed at the Healing Shrine. Usable anytime or mid-battle.",
    },
    {
        "id": "elixir_full",
        "name": "Phoenix Elixir",
        "category": "consumable",
        "price": 65,
        "icon": "✨",
        "stat_text": "Restore 100% Max HP",
        "desc": "Golden draft of full restoration. Essential before challenging a Coding Boss.",
    },
    {
        "id": "hint_scroll",
        "name": "Hint Scroll",
        "category": "consumable",
        "price": 35,
        "icon": "📜",
        "stat_text": "Eliminate 2 wrong options",
        "desc": "Reveals false paths during an MCQ or Elite Gotcha battle.",
    },
    # Weapons
    {
        "id": "wpn_wooden_wand",
        "name": "Apprentice Wand",
        "category": "weapon",
        "price": 0,
        "icon": "🪄",
        "atk": 2,
        "crit": 0,
        "hp": 0,
        "defense": 0,
        "stat_text": "+2 ATK",
        "desc": "A trusty starting weapon etched with your very first print() spell.",
    },
    {
        "id": "wpn_iron_semicolon",
        "name": "Semicolon Pike",
        "category": "weapon",
        "price": 90,
        "icon": "⚔️",
        "atk": 6,
        "crit": 3,
        "hp": 0,
        "defense": 0,
        "stat_text": "+6 ATK · +3 CRIT",
        "desc": "Forged from stubborn syntax relics. Sharp against early-chapter slimes.",
    },
    {
        "id": "wpn_tuple_blade",
        "name": "Tuple Blade",
        "category": "weapon",
        "price": 190,
        "icon": "🗡️",
        "atk": 11,
        "crit": 6,
        "hp": 0,
        "defense": 0,
        "stat_text": "+11 ATK · +6 CRIT",
        "desc": "An immutable edge that never dulls or mutates in battle.",
    },
    {
        "id": "wpn_lambda_staff",
        "name": "Lambda Staff",
        "category": "weapon",
        "price": 340,
        "icon": "🔮",
        "atk": 18,
        "crit": 10,
        "hp": 0,
        "defense": 0,
        "stat_text": "+18 ATK · +10 CRIT",
        "desc": "Channels single-expression lightning straight into enemy weak points.",
    },
    {
        "id": "wpn_numpy_halberd",
        "name": "NumPy Halberd",
        "category": "weapon",
        "price": 550,
        "icon": "💎",
        "atk": 27,
        "crit": 14,
        "hp": 0,
        "defense": 0,
        "stat_text": "+27 ATK · +14 CRIT",
        "desc": "Vectorized polearm capable of slicing whole matrices in one swing.",
    },
    # Armor
    {
        "id": "arm_linen_cloak",
        "name": "Linen Cloak",
        "category": "armor",
        "price": 0,
        "icon": "🧥",
        "atk": 0,
        "crit": 0,
        "hp": 0,
        "defense": 1,
        "stat_text": "+1 DEF",
        "desc": "Light academy traveler cloak woven in Pythoria.",
    },
    {
        "id": "arm_leather_vest",
        "name": "Scope Jerkin",
        "category": "armor",
        "price": 85,
        "icon": "🛡️",
        "atk": 0,
        "crit": 0,
        "hp": 20,
        "defense": 4,
        "stat_text": "+20 HP · +4 DEF",
        "desc": "Reinforced leather vest that shields against local mistakes.",
    },
    {
        "id": "arm_indent_mail",
        "name": "Indent Chainmail",
        "category": "armor",
        "price": 180,
        "icon": "⛓️",
        "atk": 0,
        "crit": 0,
        "hp": 45,
        "defense": 8,
        "stat_text": "+45 HP · +8 DEF",
        "desc": "Four-space aligned steel links that deflect syntax traps cleanly.",
    },
    {
        "id": "arm_dragon_robe",
        "name": "Wyrmscale Mantle",
        "category": "armor",
        "price": 360,
        "icon": "👑",
        "atk": 0,
        "crit": 0,
        "hp": 80,
        "defense": 13,
        "stat_text": "+80 HP · +13 DEF",
        "desc": "Mythic mantle blessed by the Arch-Python Wyrm itself.",
    },
    # Companion Pets
    {
        "id": "pet_owl",
        "name": "Bit-Owl",
        "category": "pet",
        "price": 160,
        "sprite": "/static/assets/rpg/pet_owl.png",
        "icon": "🦉",
        "atk": 0,
        "crit": 0,
        "hp": 0,
        "defense": 2,
        "xp_mult": 0.10,
        "gold_mult": 0.0,
        "stat_text": "+10% XP · +2 DEF",
        "desc": "A scholarly owl in tiny gold spectacles that boosts your study XP.",
    },
    {
        "id": "pet_fox",
        "name": "Ember Fox",
        "category": "pet",
        "price": 240,
        "sprite": "/static/assets/rpg/pet_fox.png",
        "icon": "🦊",
        "atk": 4,
        "crit": 8,
        "hp": 0,
        "defense": 0,
        "xp_mult": 0.0,
        "gold_mult": 0.0,
        "stat_text": "+4 ATK · +8 CRIT",
        "desc": "A fiery fox cub whose blazing tail powers critical answers.",
    },
    {
        "id": "pet_dragon",
        "name": "Byte-Drake",
        "category": "pet",
        "price": 420,
        "sprite": "/static/assets/rpg/pet_dragon.png",
        "icon": "🐉",
        "atk": 6,
        "crit": 5,
        "hp": 20,
        "defense": 3,
        "xp_mult": 0.15,
        "gold_mult": 0.15,
        "stat_text": "+15% XP & Gold · +6 ATK · +20 HP",
        "desc": "A legendary emerald hatchling that showers battles with bonus loot and power.",
    },
]

SHOP_MAP: dict[str, dict[str, Any]] = {item["id"]: item for item in SHOP_ITEMS}

BESTIARY_CATALOG: list[dict[str, Any]] = [
    {
        "id": "mon_slime",
        "name": "Modulo Slime",
        "tier": "Common",
        "sprite": "/static/assets/rpg/mon_slime.png",
        "lore": "A gelatinous droplet born from integer division remainders. Splits cleanly under // operators.",
    },
    {
        "id": "mon_goblin",
        "name": "Syntax Imp",
        "tier": "Common",
        "sprite": "/static/assets/rpg/mon_goblin.png",
        "lore": "Steals closing parentheses and plants misplaced colons in careless code.",
    },
    {
        "id": "mon_golem",
        "name": "Array Golem",
        "tier": "Veteran",
        "sprite": "/static/assets/rpg/mon_golem.png",
        "lore": "An ancient construct of stone rows and crystal columns. Vulnerable to clean slicing.",
    },
    {
        "id": "mon_wraith",
        "name": "Gotcha Phantom",
        "tier": "Elite",
        "sprite": "/static/assets/rpg/mon_wraith.png",
        "lore": "Feeds on hidden edge cases, mutable defaults, and silent float rounding errors.",
    },
    {
        "id": "boss_serpent",
        "name": "Arch-Python Wyrm",
        "tier": "Boss",
        "sprite": "/static/assets/rpg/boss_serpent.png",
        "lore": "Guardian of the Chapter Altars. Yields only to code that passes every test honestly.",
    },
    {
        "id": "boss_lich",
        "name": "Recursion Overlord",
        "tier": "Boss",
        "sprite": "/static/assets/rpg/boss_lich.png",
        "lore": "Master of infinite loops and base-case traps. Strikes mercilessly against hardcoding.",
    },
]

BADGES_CATALOG: list[dict[str, Any]] = [
    {"id": "first_blood", "name": "First Victory", "icon": "⚔️", "desc": "Defeat your first monster in Pythoria."},
    {"id": "gotcha_hunter", "name": "Gotcha Hunter", "icon": "⚡", "desc": "Defeat 5 Edge-Case Gotcha enemies."},
    {"id": "boss_slayer", "name": "Boss Slayer", "icon": "👑", "desc": "Slay a Chapter Coding Boss under Strict Challenge."},
    {"id": "streak_master", "name": "Unbroken Logic", "icon": "🔥", "desc": "Reach a 7-answer battle streak."},
    {"id": "shrine_purifier", "name": "Shrine Purifier", "icon": "💚", "desc": "Purify 3 mistakes at the Healing Shrine."},
    {"id": "colosseum_champ", "name": "Colosseum Champion", "icon": "🏆", "desc": "Score 80% or higher in a Mock Exam Arena Raid."},
    {"id": "pet_tamer", "name": "Beast Tamer", "icon": "🐾", "desc": "Adopt a companion pet from the Pythoria Shop."},
    {"id": "archmage", "name": "Grand Archmage", "icon": "🌟", "desc": "Reach Hero Level 5."},
]


def _loads(raw: str | None, fallback: Any) -> Any:
    if not raw:
        return fallback
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return fallback


def xp_to_next_level(level: int) -> int:
    return int(round(80 + (level - 1) * 45 + ((level - 1) ** 1.35) * 18))


def _ensure_profile_row(conn) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM rpg_profile WHERE id = 1").fetchone()
    if not row:
        now = utc_now_iso()
        conn.execute(
            """INSERT INTO rpg_profile (
                   id, hero_name, hero_class, level, xp, hp, max_hp, gold, streak, best_streak,
                   equipped_weapon, equipped_armor, equipped_pet, active_title,
                   inventory_json, owned_items_json, unlocked_titles_json, unlocked_badges_json,
                   opened_chests_json, defeated_bosses_json, bestiary_json, stats_json,
                   audio_sfx, audio_bgm, updated_at
               ) VALUES (1, 'Apprentice', '', 1, 0, 100, 100, 50, 0, 0,
                         'wpn_wooden_wand', 'arm_linen_cloak', '', 'Novice Coder',
                         ?, ?, ?, '[]', '[]', '[]', '{}', '{}', 1, 0, ?)""",
            (
                json.dumps({"potion_hp": 2, "hint_scroll": 2}),
                json.dumps(["wpn_wooden_wand", "arm_linen_cloak"]),
                json.dumps(["Novice Coder"]),
                now,
            ),
        )
        row = conn.execute("SELECT * FROM rpg_profile WHERE id = 1").fetchone()
    return dict(row)


def _compute_derived(row: dict[str, Any]) -> dict[str, Any]:
    cls_id = row.get("hero_class") or "mage"
    cls = HERO_CLASSES.get(cls_id, HERO_CLASSES["mage"])
    lv = max(1, int(row.get("level") or 1))
    wpn = SHOP_MAP.get(row.get("equipped_weapon") or "", {})
    arm = SHOP_MAP.get(row.get("equipped_armor") or "", {})
    pet = SHOP_MAP.get(row.get("equipped_pet") or "", {})

    max_hp = (
        cls["base_hp"]
        + (lv - 1) * cls["hp_per_lv"]
        + int(wpn.get("hp", 0))
        + int(arm.get("hp", 0))
        + int(pet.get("hp", 0))
    )
    atk = (
        cls["base_atk"]
        + (lv - 1) * cls["atk_per_lv"]
        + int(wpn.get("atk", 0))
        + int(arm.get("atk", 0))
        + int(pet.get("atk", 0))
    )
    defense = (
        cls["base_def"]
        + (lv - 1) * cls["def_per_lv"]
        + int(wpn.get("defense", 0))
        + int(arm.get("defense", 0))
        + int(pet.get("defense", 0))
    )
    crit = min(
        75,
        cls["base_crit"]
        + int(wpn.get("crit", 0))
        + int(arm.get("crit", 0))
        + int(pet.get("crit", 0)),
    )
    xp_mult = float(cls["xp_mult"]) + float(pet.get("xp_mult", 0.0))
    gold_mult = float(cls["gold_mult"]) + float(pet.get("gold_mult", 0.0))
    dmg_taken_mult = float(cls["dmg_taken_mult"])
    return {
        "max_hp": max_hp,
        "atk": atk,
        "defense": defense,
        "crit": crit,
        "xp_mult": xp_mult,
        "gold_mult": gold_mult,
        "dmg_taken_mult": dmg_taken_mult,
        "class_info": cls,
        "pet_info": pet if pet else None,
        "weapon_info": wpn if wpn else None,
        "armor_info": arm if arm else None,
    }


def _serialize_profile(row: dict[str, Any], include_catalogs: bool = True) -> dict[str, Any]:
    derived = _compute_derived(row)
    lv = max(1, int(row["level"]))
    xp = max(0, int(row["xp"]))
    xp_next = xp_to_next_level(lv)
    max_hp = derived["max_hp"]
    hp = max(0, min(max_hp, int(row["hp"])))
    stats = _loads(row.get("stats_json"), {})
    profile = {
        "hero_name": row["hero_name"],
        "hero_class": row["hero_class"],
        "needs_creation": not bool(row["hero_class"]),
        "level": lv,
        "xp": xp,
        "xp_to_next": xp_next,
        "xp_pct": min(100, round(xp / xp_next * 100)) if xp_next else 0,
        "hp": hp,
        "max_hp": max_hp,
        "hp_pct": min(100, round(hp / max_hp * 100)) if max_hp else 0,
        "atk": derived["atk"],
        "defense": derived["defense"],
        "crit": derived["crit"],
        "gold": int(row["gold"]),
        "streak": int(row["streak"]),
        "best_streak": int(row["best_streak"]),
        "equipped_weapon": row["equipped_weapon"],
        "equipped_armor": row["equipped_armor"],
        "equipped_pet": row["equipped_pet"],
        "active_title": row["active_title"],
        "sprite": derived["class_info"]["sprite"],
        "class_name": derived["class_info"]["name"],
        "class_role": derived["class_info"]["role"],
        "pet_sprite": derived["pet_info"]["sprite"] if derived["pet_info"] else "",
        "pet_name": derived["pet_info"]["name"] if derived["pet_info"] else "",
        "inventory": _loads(row["inventory_json"], {"potion_hp": 0, "hint_scroll": 0}),
        "owned_items": _loads(row["owned_items_json"], ["wpn_wooden_wand", "arm_linen_cloak"]),
        "unlocked_titles": _loads(row["unlocked_titles_json"], ["Novice Coder"]),
        "unlocked_badges": _loads(row["unlocked_badges_json"], []),
        "opened_chests": _loads(row["opened_chests_json"], []),
        "defeated_bosses": _loads(row["defeated_bosses_json"], []),
        "bestiary": _loads(row["bestiary_json"], {}),
        "stats": {
            "total_wins": int(stats.get("total_wins", 0)),
            "total_gotchas": int(stats.get("total_gotchas", 0)),
            "total_bosses": int(stats.get("total_bosses", 0)),
            "total_defeats": int(stats.get("total_defeats", 0)),
            "total_mistakes_purified": int(stats.get("total_mistakes_purified", 0)),
            "total_exams": int(stats.get("total_exams", 0)),
            "total_gold_earned": int(stats.get("total_gold_earned", 0)),
        },
        "audio_sfx": bool(row["audio_sfx"]),
        "audio_bgm": bool(row["audio_bgm"]),
        "has_api_key": bool((load_config().get("opencode_api_key") or "").strip()),
        "updated_at": row["updated_at"],
    }
    if include_catalogs:
        return {
            "profile": profile,
            "classes": list(HERO_CLASSES.values()),
            "shop_items": SHOP_ITEMS,
            "bestiary_catalog": BESTIARY_CATALOG,
            "badges_catalog": BADGES_CATALOG,
        }
    return {"profile": profile}


def _apply_xp_and_level_up(row: dict[str, Any], xp_gain: int, derived: dict[str, Any]) -> list[int]:
    lv = max(1, int(row["level"]))
    xp = int(row["xp"]) + max(0, int(xp_gain))
    levels_gained: list[int] = []
    while xp >= xp_to_next_level(lv):
        xp -= xp_to_next_level(lv)
        lv += 1
        levels_gained.append(lv)
    row["level"] = lv
    row["xp"] = xp
    if levels_gained:
        new_derived = _compute_derived(row)
        row["max_hp"] = new_derived["max_hp"]
        row["hp"] = new_derived["max_hp"]
    else:
        row["max_hp"] = derived["max_hp"]
    return levels_gained


def _unlock_badge(badges: list[str], badge_id: str, new_badges: list[str]) -> None:
    if badge_id not in badges:
        badges.append(badge_id)
        new_badges.append(badge_id)


def _unlock_title(titles: list[str], title: str) -> None:
    if title and title not in titles:
        titles.append(title)


def _save_row(conn, row: dict[str, Any]) -> None:
    now = utc_now_iso()
    conn.execute(
        """UPDATE rpg_profile SET
               hero_name = ?, hero_class = ?, level = ?, xp = ?, hp = ?, max_hp = ?, gold = ?,
               streak = ?, best_streak = ?, equipped_weapon = ?, equipped_armor = ?, equipped_pet = ?,
               active_title = ?, inventory_json = ?, owned_items_json = ?, unlocked_titles_json = ?,
               unlocked_badges_json = ?, opened_chests_json = ?, defeated_bosses_json = ?,
               bestiary_json = ?, stats_json = ?, audio_sfx = ?, audio_bgm = ?, updated_at = ?
           WHERE id = 1""",
        (
            row["hero_name"],
            row["hero_class"],
            int(row["level"]),
            int(row["xp"]),
            int(row["hp"]),
            int(row["max_hp"]),
            int(row["gold"]),
            int(row["streak"]),
            int(row["best_streak"]),
            row["equipped_weapon"],
            row["equipped_armor"],
            row["equipped_pet"],
            row["active_title"],
            row["inventory_json"],
            row["owned_items_json"],
            row["unlocked_titles_json"],
            row["unlocked_badges_json"],
            row["opened_chests_json"],
            row["defeated_bosses_json"],
            row["bestiary_json"],
            row["stats_json"],
            1 if row["audio_sfx"] else 0,
            1 if row["audio_bgm"] else 0,
            now,
        ),
    )
    row["updated_at"] = now


def get_rpg_state() -> dict[str, Any]:
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        derived = _compute_derived(row)
        if row["max_hp"] != derived["max_hp"]:
            row["max_hp"] = derived["max_hp"]
            row["hp"] = min(row["hp"], derived["max_hp"])
            _save_row(conn, row)
        return _serialize_profile(row, include_catalogs=True)


def create_hero(hero_name: str, hero_class: str) -> dict[str, Any]:
    cls_id = hero_class.strip().lower()
    if cls_id not in HERO_CLASSES:
        raise ValueError("Invalid hero class. Choose 'mage', 'knight', or 'ranger'.")
    clean_name = (hero_name or "").strip()[:24] or "Apprentice"
    cls = HERO_CLASSES[cls_id]
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        row["hero_name"] = clean_name
        row["hero_class"] = cls_id
        row["level"] = 1
        row["xp"] = 0
        row["gold"] = 50
        row["streak"] = 0
        row["best_streak"] = 0
        row["equipped_weapon"] = "wpn_wooden_wand"
        row["equipped_armor"] = "arm_linen_cloak"
        row["equipped_pet"] = ""
        row["active_title"] = f"Novice {cls['name'].split()[-1]}"
        row["inventory_json"] = json.dumps({"potion_hp": 2, "hint_scroll": 2})
        row["owned_items_json"] = json.dumps(["wpn_wooden_wand", "arm_linen_cloak"])
        row["unlocked_titles_json"] = json.dumps(["Novice Coder", row["active_title"]])
        derived = _compute_derived(row)
        row["max_hp"] = derived["max_hp"]
        row["hp"] = derived["max_hp"]
        _save_row(conn, row)
        return _serialize_profile(row, include_catalogs=True)


def reset_rpg_profile(keep_class: bool = False) -> dict[str, Any]:
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        cls_id = row["hero_class"] if keep_class and row["hero_class"] in HERO_CLASSES else ""
        name = row["hero_name"] if keep_class else "Apprentice"
        row["hero_name"] = name
        row["hero_class"] = cls_id
        row["level"] = 1
        row["xp"] = 0
        row["gold"] = 50
        row["streak"] = 0
        row["best_streak"] = 0
        row["equipped_weapon"] = "wpn_wooden_wand"
        row["equipped_armor"] = "arm_linen_cloak"
        row["equipped_pet"] = ""
        row["active_title"] = "Novice Coder"
        row["inventory_json"] = json.dumps({"potion_hp": 2, "hint_scroll": 2})
        row["owned_items_json"] = json.dumps(["wpn_wooden_wand", "arm_linen_cloak"])
        row["unlocked_titles_json"] = json.dumps(["Novice Coder"])
        row["unlocked_badges_json"] = json.dumps([])
        row["opened_chests_json"] = json.dumps([])
        row["defeated_bosses_json"] = json.dumps([])
        row["bestiary_json"] = json.dumps({})
        row["stats_json"] = json.dumps({})
        derived = _compute_derived(row)
        row["max_hp"] = derived["max_hp"]
        row["hp"] = derived["max_hp"]
        _save_row(conn, row)
        return _serialize_profile(row, include_catalogs=True)


def set_audio_prefs(audio_sfx: bool | None = None, audio_bgm: bool | None = None) -> dict[str, Any]:
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        if audio_sfx is not None:
            row["audio_sfx"] = 1 if audio_sfx else 0
        if audio_bgm is not None:
            row["audio_bgm"] = 1 if audio_bgm else 0
        _save_row(conn, row)
        return _serialize_profile(row, include_catalogs=False)


def handle_mcq_event(
    mcq_id: str,
    is_correct: bool,
    is_gotcha: bool = False,
    difficulty: str = "medium",
    mode: str = "practice",
    monster_id: str = "mon_slime",
    defeated_monster: bool = True,
) -> dict[str, Any]:
    diff_mult = {"easy": 0.9, "medium": 1.0, "hard": 1.25}.get(str(difficulty).lower(), 1.0)
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        derived = _compute_derived(row)
        badges = _loads(row["unlocked_badges_json"], [])
        titles = _loads(row["unlocked_titles_json"], ["Novice Coder"])
        bestiary = _loads(row["bestiary_json"], {})
        stats = _loads(row["stats_json"], {})
        new_badges: list[str] = []

        xp_gained = 0
        gold_gained = 0
        damage_dealt = 0
        damage_taken = 0
        healed = 0
        is_crit = False
        defeated = False
        respawned_at_shrine = False
        dungeon_reset = False
        levels_gained: list[int] = []

        if is_correct:
            row["streak"] = int(row["streak"]) + 1
            row["best_streak"] = max(int(row["best_streak"]), row["streak"])
            streak_bonus = min(0.5, (row["streak"] - 1) * 0.08)

            is_crit = random.randint(1, 100) <= derived["crit"]
            dmg_base = derived["atk"] * (1.8 if is_gotcha else 1.35) * (1.0 + streak_bonus * 0.5)
            damage_dealt = max(8, round(dmg_base * (1.65 if is_crit else 1.0)))

            base_xp = (36 if is_gotcha else 22) * diff_mult
            base_gold = (26 if is_gotcha else 14) * diff_mult
            if mode == "mistake_retry":
                base_xp += 20
                base_gold += 8
                heal_amt = max(12, round(derived["max_hp"] * 0.35))
                before = int(row["hp"])
                row["hp"] = min(derived["max_hp"], before + heal_amt)
                healed = row["hp"] - before
                stats["total_mistakes_purified"] = int(stats.get("total_mistakes_purified", 0)) + 1
                if stats["total_mistakes_purified"] >= 3:
                    _unlock_badge(badges, "shrine_purifier", new_badges)
                    _unlock_title(titles, "Shrine Keeper")

            xp_gained = max(5, round(base_xp * derived["xp_mult"] * (1.0 + streak_bonus)))
            gold_gained = max(3, round(base_gold * derived["gold_mult"] * (1.0 + streak_bonus * 0.5)))
            row["gold"] = int(row["gold"]) + gold_gained
            stats["total_gold_earned"] = int(stats.get("total_gold_earned", 0)) + gold_gained

            if defeated_monster:
                stats["total_wins"] = int(stats.get("total_wins", 0)) + 1
                if is_gotcha:
                    stats["total_gotchas"] = int(stats.get("total_gotchas", 0)) + 1
                if monster_id:
                    bestiary[monster_id] = int(bestiary.get(monster_id, 0)) + 1
                _unlock_badge(badges, "first_blood", new_badges)
                if stats.get("total_gotchas", 0) >= 5:
                    _unlock_badge(badges, "gotcha_hunter", new_badges)
                    _unlock_title(titles, "Gotcha Hunter")

            if row["streak"] >= 7:
                _unlock_badge(badges, "streak_master", new_badges)
                _unlock_title(titles, "Logic Tactician")

            levels_gained = _apply_xp_and_level_up(row, xp_gained, derived)
            if int(row["level"]) >= 5:
                _unlock_badge(badges, "archmage", new_badges)
                _unlock_title(titles, "Grand Archmage")
        else:
            row["streak"] = 0
            raw_dmg = (24 if is_gotcha else 15) * diff_mult
            mitigated = max(6, round((raw_dmg - derived["defense"] * 0.55) * derived["dmg_taken_mult"]))
            damage_taken = mitigated
            row["hp"] = max(0, int(row["hp"]) - damage_taken)
            if row["hp"] <= 0:
                defeated = True
                respawned_at_shrine = True
                dungeon_reset = True
                row["hp"] = max(1, round(derived["max_hp"] * 0.5))
                row["streak"] = 0
                stats["total_defeats"] = int(stats.get("total_defeats", 0)) + 1

        row["unlocked_badges_json"] = json.dumps(badges)
        row["unlocked_titles_json"] = json.dumps(titles)
        row["bestiary_json"] = json.dumps(bestiary)
        row["stats_json"] = json.dumps(stats)
        _save_row(conn, row)
        result = _serialize_profile(row, include_catalogs=False)
        result["event"] = {
            "mcq_id": mcq_id,
            "is_correct": is_correct,
            "is_crit": is_crit,
            "damage_dealt": damage_dealt,
            "damage_taken": damage_taken,
            "healed": healed,
            "xp_gained": xp_gained,
            "gold_gained": gold_gained,
            "levels_gained": levels_gained,
            "new_badges": new_badges,
            "defeated": defeated,
            "respawned_at_shrine": respawned_at_shrine,
            "dungeon_reset": dungeon_reset,
        }
        return result


def handle_coding_event(
    problem_id: str,
    chapter_id: str = "",
    local_passed: bool = False,
    final_verdict: str = "false",
    ai_status: str = "unconfigured",
    boss_id: str = "boss_serpent",
    in_boss_battle: bool = False,
) -> dict[str, Any]:
    has_api_key = bool((load_config().get("opencode_api_key") or "").strip())
    boss_slain = (final_verdict == "true") if has_api_key else bool(local_passed)
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        derived = _compute_derived(row)
        badges = _loads(row["unlocked_badges_json"], [])
        titles = _loads(row["unlocked_titles_json"], ["Novice Coder"])
        bosses = _loads(row["defeated_bosses_json"], [])
        bestiary = _loads(row["bestiary_json"], {})
        stats = _loads(row["stats_json"], {})
        new_badges: list[str] = []

        xp_gained = 0
        gold_gained = 0
        healed = 0
        damage_taken = 0
        damage_dealt = 0
        first_clear = False
        defeated = False
        respawned_at_shrine = False
        dungeon_reset = False
        levels_gained: list[int] = []

        if boss_slain:
            first_clear = problem_id not in bosses
            if first_clear:
                bosses.append(problem_id)
            base_xp = 140 if first_clear else 45
            base_gold = 120 if first_clear else 35
            if final_verdict == "true" and has_api_key:
                base_xp += 30
                base_gold += 25
            xp_gained = round(base_xp * derived["xp_mult"])
            gold_gained = round(base_gold * derived["gold_mult"])
            row["gold"] = int(row["gold"]) + gold_gained
            row["streak"] = int(row["streak"]) + 1
            row["best_streak"] = max(int(row["best_streak"]), row["streak"])
            damage_dealt = max(120, derived["atk"] * 8)

            heal_amt = max(15, round(derived["max_hp"] * 0.25))
            before = int(row["hp"])
            row["hp"] = min(derived["max_hp"], before + heal_amt)
            healed = row["hp"] - before

            if first_clear:
                stats["total_bosses"] = int(stats.get("total_bosses", 0)) + 1
            stats["total_gold_earned"] = int(stats.get("total_gold_earned", 0)) + gold_gained
            if boss_id:
                bestiary[boss_id] = int(bestiary.get(boss_id, 0)) + 1
            _unlock_badge(badges, "boss_slayer", new_badges)
            _unlock_title(titles, "Boss Slayer")

            levels_gained = _apply_xp_and_level_up(row, xp_gained, derived)
            if int(row["level"]) >= 5:
                _unlock_badge(badges, "archmage", new_badges)
                _unlock_title(titles, "Grand Archmage")
        else:
            row["streak"] = 0
            # Pending AI when online doesn't deal fatal rage damage unless failed — treat as boss parry counter
            base_dmg = 22 if (local_passed and has_api_key and final_verdict == "pending_ai") else 42
            damage_taken = max(14, round((base_dmg - derived["defense"] * 0.65) * derived["dmg_taken_mult"]))
            row["hp"] = max(0, int(row["hp"]) - damage_taken)
            if row["hp"] <= 0:
                defeated = True
                respawned_at_shrine = True
                dungeon_reset = True
                row["hp"] = max(1, round(derived["max_hp"] * 0.5))
                stats["total_defeats"] = int(stats.get("total_defeats", 0)) + 1

        row["unlocked_badges_json"] = json.dumps(badges)
        row["unlocked_titles_json"] = json.dumps(titles)
        row["defeated_bosses_json"] = json.dumps(bosses)
        row["bestiary_json"] = json.dumps(bestiary)
        row["stats_json"] = json.dumps(stats)
        _save_row(conn, row)
        result = _serialize_profile(row, include_catalogs=False)
        result["event"] = {
            "problem_id": problem_id,
            "chapter_id": chapter_id,
            "boss_slain": boss_slain,
            "first_clear": first_clear,
            "has_api_key": has_api_key,
            "ai_status": ai_status,
            "final_verdict": final_verdict,
            "in_boss_battle": in_boss_battle,
            "damage_dealt": damage_dealt,
            "damage_taken": damage_taken,
            "healed": healed,
            "xp_gained": xp_gained,
            "gold_gained": gold_gained,
            "levels_gained": levels_gained,
            "new_badges": new_badges,
            "defeated": defeated,
            "respawned_at_shrine": respawned_at_shrine,
            "dungeon_reset": dungeon_reset,
        }
        return result


def handle_exam_event(score_pct: float, correct_count: int, total: int) -> dict[str, Any]:
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        derived = _compute_derived(row)
        badges = _loads(row["unlocked_badges_json"], [])
        titles = _loads(row["unlocked_titles_json"], ["Novice Coder"])
        inv = _loads(row["inventory_json"], {"potion_hp": 0, "hint_scroll": 0})
        stats = _loads(row["stats_json"], {})
        new_badges: list[str] = []

        xp_gained = max(15, round((correct_count * 18 + (45 if score_pct >= 80 else 0)) * derived["xp_mult"]))
        gold_gained = max(10, round((correct_count * 14 + (50 if score_pct >= 80 else 0)) * derived["gold_mult"]))
        bonus_item = ""
        if score_pct >= 80 and total >= 3:
            inv["potion_hp"] = int(inv.get("potion_hp", 0)) + 1
            bonus_item = "potion_hp"
            _unlock_badge(badges, "colosseum_champ", new_badges)
            _unlock_title(titles, "Colosseum Champion")

        row["gold"] = int(row["gold"]) + gold_gained
        stats["total_exams"] = int(stats.get("total_exams", 0)) + 1
        stats["total_gold_earned"] = int(stats.get("total_gold_earned", 0)) + gold_gained
        levels_gained = _apply_xp_and_level_up(row, xp_gained, derived)

        row["unlocked_badges_json"] = json.dumps(badges)
        row["unlocked_titles_json"] = json.dumps(titles)
        row["inventory_json"] = json.dumps(inv)
        row["stats_json"] = json.dumps(stats)
        _save_row(conn, row)
        result = _serialize_profile(row, include_catalogs=False)
        result["event"] = {
            "score_pct": score_pct,
            "xp_gained": xp_gained,
            "gold_gained": gold_gained,
            "bonus_item": bonus_item,
            "levels_gained": levels_gained,
            "new_badges": new_badges,
        }
        return result


def claim_chest(chest_id: str, chapter_id: str = "") -> dict[str, Any]:
    if not chest_id:
        raise ValueError("Missing chest_id")
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        chests = _loads(row["opened_chests_json"], [])
        if chest_id in chests:
            result = _serialize_profile(row, include_catalogs=False)
            result["event"] = {"chest_id": chest_id, "already_opened": True, "gold_gained": 0, "item_id": ""}
            return result

        derived = _compute_derived(row)
        inv = _loads(row["inventory_json"], {"potion_hp": 0, "hint_scroll": 0})
        stats = _loads(row["stats_json"], {})
        chests.append(chest_id)
        gold_gained = round(random.randint(35, 60) * derived["gold_mult"])
        item_id = "potion_hp" if random.random() < 0.55 else "hint_scroll"
        inv[item_id] = int(inv.get(item_id, 0)) + 1
        row["gold"] = int(row["gold"]) + gold_gained
        stats["total_gold_earned"] = int(stats.get("total_gold_earned", 0)) + gold_gained
        row["opened_chests_json"] = json.dumps(chests)
        row["inventory_json"] = json.dumps(inv)
        row["stats_json"] = json.dumps(stats)
        _save_row(conn, row)
        result = _serialize_profile(row, include_catalogs=False)
        result["event"] = {
            "chest_id": chest_id,
            "chapter_id": chapter_id,
            "already_opened": False,
            "gold_gained": gold_gained,
            "item_id": item_id,
            "item_name": SHOP_MAP[item_id]["name"],
        }
        return result


def buy_item(item_id: str) -> dict[str, Any]:
    item = SHOP_MAP.get(item_id)
    if not item:
        raise ValueError("Item not found in Pythoria Shop.")
    price = int(item["price"])
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        owned = _loads(row["owned_items_json"], [])
        inv = _loads(row["inventory_json"], {})
        badges = _loads(row["unlocked_badges_json"], [])
        titles = _loads(row["unlocked_titles_json"], ["Novice Coder"])
        new_badges: list[str] = []

        if item["category"] != "consumable" and item_id in owned:
            raise ValueError("You already own this item.")
        if int(row["gold"]) < price:
            raise ValueError(f"Not enough Gold (need {price} G).")

        row["gold"] = int(row["gold"]) - price
        if item["category"] == "consumable":
            inv[item_id] = int(inv.get(item_id, 0)) + 1
        else:
            owned.append(item_id)
            if item["category"] == "weapon":
                row["equipped_weapon"] = item_id
            elif item["category"] == "armor":
                row["equipped_armor"] = item_id
            elif item["category"] == "pet":
                row["equipped_pet"] = item_id
                _unlock_badge(badges, "pet_tamer", new_badges)
                _unlock_title(titles, "Beast Tamer")

        row["owned_items_json"] = json.dumps(owned)
        row["inventory_json"] = json.dumps(inv)
        row["unlocked_badges_json"] = json.dumps(badges)
        row["unlocked_titles_json"] = json.dumps(titles)
        derived = _compute_derived(row)
        old_max = int(row["max_hp"])
        row["max_hp"] = derived["max_hp"]
        if derived["max_hp"] > old_max:
            row["hp"] = min(derived["max_hp"], int(row["hp"]) + (derived["max_hp"] - old_max))
        else:
            row["hp"] = min(derived["max_hp"], int(row["hp"]))
        _save_row(conn, row)
        result = _serialize_profile(row, include_catalogs=False)
        result["event"] = {"bought": item_id, "name": item["name"], "new_badges": new_badges}
        return result


def equip_item(item_id: str) -> dict[str, Any]:
    item = SHOP_MAP.get(item_id)
    if not item or item["category"] not in ("weapon", "armor", "pet"):
        raise ValueError("Item cannot be equipped.")
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        owned = _loads(row["owned_items_json"], [])
        if item_id not in owned:
            raise ValueError("You do not own this item yet.")
        if item["category"] == "weapon":
            row["equipped_weapon"] = item_id
        elif item["category"] == "armor":
            row["equipped_armor"] = item_id
        elif item["category"] == "pet":
            row["equipped_pet"] = item_id
        derived = _compute_derived(row)
        row["max_hp"] = derived["max_hp"]
        row["hp"] = min(derived["max_hp"], max(1, int(row["hp"])))
        _save_row(conn, row)
        return _serialize_profile(row, include_catalogs=False)


def set_title(title: str) -> dict[str, Any]:
    clean = (title or "").strip()
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        titles = _loads(row["unlocked_titles_json"], ["Novice Coder"])
        if clean not in titles:
            raise ValueError("Title is not unlocked yet.")
        row["active_title"] = clean
        _save_row(conn, row)
        return _serialize_profile(row, include_catalogs=False)


def use_item(item_id: str) -> dict[str, Any]:
    if item_id not in ("potion_hp", "elixir_full", "hint_scroll"):
        raise ValueError("Item cannot be used.")
    with get_conn() as conn:
        row = _ensure_profile_row(conn)
        inv = _loads(row["inventory_json"], {})
        qty = int(inv.get(item_id, 0))
        if qty <= 0:
            raise ValueError(f"No {SHOP_MAP[item_id]['name']} left in your bag.")
        derived = _compute_derived(row)
        healed = 0
        if item_id == "potion_hp":
            before = int(row["hp"])
            row["hp"] = min(derived["max_hp"], before + max(20, round(derived["max_hp"] * 0.5)))
            healed = row["hp"] - before
        elif item_id == "elixir_full":
            before = int(row["hp"])
            row["hp"] = derived["max_hp"]
            healed = row["hp"] - before
        inv[item_id] = qty - 1
        row["inventory_json"] = json.dumps(inv)
        _save_row(conn, row)
        result = _serialize_profile(row, include_catalogs=False)
        result["event"] = {"used": item_id, "healed": healed, "remaining": inv[item_id]}
        return result
