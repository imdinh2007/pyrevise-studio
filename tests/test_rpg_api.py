"""Automated API tests for Pixel RPG gamification layer."""

from __future__ import annotations

import json
import sys
from pathlib import Path

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def _make_client(tmp_dir: Path):
    import os
    os.environ["PYREVISE_DATA_DIR"] = str(tmp_dir)
    from backend import database as db
    from backend.app import app
    db.init_db(force_seed=False)
    return TestClient(app)


def test_rpg_full_lifecycle(tmp_path: Path):
    with _make_client(tmp_path) as client:
        # 1. Default theme is rpg and persists changes to dark/light/rpg
        s0 = client.get("/api/settings").json()
        assert s0["theme"] == "rpg", f"Expected default theme 'rpg', got {s0['theme']}"
        assert client.put("/api/settings", json={"theme": "dark"}).json()["theme"] == "dark"
        assert client.get("/api/settings").json()["theme"] == "dark"
        assert client.put("/api/settings", json={"theme": "light"}).json()["theme"] == "light"
        assert client.put("/api/settings", json={"theme": "rpg"}).json()["theme"] == "rpg"

        # 2. Initial RPG state needs hero creation
        st0 = client.get("/api/rpg/state").json()
        assert st0["profile"]["needs_creation"] is True
        assert st0["profile"]["level"] == 1
        assert len(st0["classes"]) == 3

        # 3. Create Syntax Knight hero
        hero = client.post("/api/rpg/hero", json={"hero_name": "SirPy", "hero_class": "knight"}).json()
        p = hero["profile"]
        assert p["needs_creation"] is False
        assert p["hero_name"] == "SirPy"
        assert p["hero_class"] == "knight"
        assert p["hp"] == p["max_hp"] == 125  # Knight base_hp

        # 4. Correct MCQ battle awards XP, Gold, streak, bestiary
        win = client.post("/api/rpg/event/mcq", json={
            "mcq_id": "mcq_c1_01",
            "is_correct": True,
            "is_gotcha": False,
            "difficulty": "medium",
            "mode": "practice",
            "monster_id": "mon_slime",
            "defeated_monster": True,
        }).json()
        assert win["event"]["xp_gained"] > 0
        assert win["event"]["gold_gained"] > 0
        assert win["profile"]["streak"] == 1
        assert win["profile"]["bestiary"]["mon_slime"] == 1
        assert "first_blood" in win["profile"]["unlocked_badges"]

        # 5. Wrong MCQ deals damage and resets streak
        miss = client.post("/api/rpg/event/mcq", json={
            "mcq_id": "mcq_c1_02",
            "is_correct": False,
            "is_gotcha": True,
            "difficulty": "hard",
            "mode": "gotcha_drill",
            "monster_id": "mon_wraith",
            "defeated_monster": False,
        }).json()
        assert miss["event"]["damage_taken"] > 0
        assert miss["profile"]["streak"] == 0
        assert miss["profile"]["hp"] < miss["profile"]["max_hp"]

        # 6. Healing Shrine (mistake_retry) restores HP + bonus XP
        heal = client.post("/api/rpg/event/mcq", json={
            "mcq_id": "mcq_c1_02",
            "is_correct": True,
            "is_gotcha": True,
            "difficulty": "medium",
            "mode": "mistake_retry",
            "monster_id": "mon_wraith",
            "defeated_monster": True,
        }).json()
        assert heal["event"]["healed"] > 0
        assert heal["profile"]["stats"]["total_mistakes_purified"] == 1

        # 7. Treasure chest claim is idempotent
        ch1 = client.post("/api/rpg/chest", json={"chest_id": "chest_ch01_1", "chapter_id": "ch01"}).json()
        assert ch1["event"]["already_opened"] is False
        assert ch1["event"]["gold_gained"] >= 35
        ch2 = client.post("/api/rpg/chest", json={"chest_id": "chest_ch01_1", "chapter_id": "ch01"}).json()
        assert ch2["event"]["already_opened"] is True
        assert ch2["event"]["gold_gained"] == 0

        # 8. Shop buy, equip, and use consumable
        pot = client.post("/api/rpg/shop/buy", json={"item_id": "potion_hp"}).json()
        assert pot["profile"]["inventory"]["potion_hp"] >= 3
        used = client.post("/api/rpg/item/use", json={"item_id": "potion_hp"}).json()
        assert used["event"]["used"] == "potion_hp"
        hint = client.post("/api/rpg/item/use", json={"item_id": "hint_scroll"}).json()
        assert hint["event"]["used"] == "hint_scroll"

        # 9. Strict Challenge Coding Boss: offline local pass slays boss
        boss_off = client.post("/api/rpg/event/coding", json={
            "problem_id": "code_ch01_ball_motion",
            "chapter_id": "ch01",
            "local_passed": True,
            "final_verdict": "pending_ai",
            "ai_status": "unconfigured",
            "boss_id": "boss_serpent",
            "in_boss_battle": True,
        }).json()
        assert boss_off["event"]["boss_slain"] is True
        assert "code_ch01_ball_motion" in boss_off["profile"]["defeated_bosses"]

        # With API key configured, pending_ai does NOT slay boss; final_verdict="true" DOES
        client.put("/api/settings", json={"opencode_api_key": "oc_sk_fake_test_1234"})
        boss_pend = client.post("/api/rpg/event/coding", json={
            "problem_id": "code_ch01_other",
            "chapter_id": "ch01",
            "local_passed": True,
            "final_verdict": "pending_ai",
            "ai_status": "error",
            "boss_id": "boss_lich",
            "in_boss_battle": True,
        }).json()
        assert boss_pend["event"]["boss_slain"] is False
        assert boss_pend["event"]["damage_taken"] > 0

        boss_true = client.post("/api/rpg/event/coding", json={
            "problem_id": "code_ch01_other",
            "chapter_id": "ch01",
            "local_passed": True,
            "final_verdict": "true",
            "ai_status": "approved",
            "boss_id": "boss_lich",
            "in_boss_battle": True,
        }).json()
        assert boss_true["event"]["boss_slain"] is True
        assert "code_ch01_other" in boss_true["profile"]["defeated_bosses"]

        # 10. Repeated failed boss strikes trigger 0 HP defeat -> Shrine respawn at 50% HP + dungeon reset
        defeated_ev = None
        for _ in range(15):
            r = client.post("/api/rpg/event/coding", json={
                "problem_id": "code_hard_boss",
                "chapter_id": "ch02",
                "local_passed": False,
                "final_verdict": "false",
                "ai_status": "error",
                "boss_id": "boss_lich",
                "in_boss_battle": True,
            }).json()
            if r["event"]["defeated"]:
                defeated_ev = r
                break
        assert defeated_ev is not None, "Hero should hit 0 HP after repeated boss counter-attacks"
        assert defeated_ev["event"]["respawned_at_shrine"] is True
        assert defeated_ev["event"]["dungeon_reset"] is True
        assert defeated_ev["profile"]["hp"] == round(defeated_ev["profile"]["max_hp"] * 0.5)

        # 11. Mock Exam Colosseum reward & title unlock
        ex = client.post("/api/rpg/event/exam", json={"score_pct": 90.0, "correct_count": 9, "total": 10}).json()
        assert ex["event"]["bonus_item"] == "potion_hp"
        assert "colosseum_champ" in ex["profile"]["unlocked_badges"]
        assert "Colosseum Champion" in ex["profile"]["unlocked_titles"]
        titled = client.post("/api/rpg/title", json={"title": "Colosseum Champion"}).json()
        assert titled["profile"]["active_title"] == "Colosseum Champion"

        # 12. Audio prefs persist
        aud = client.put("/api/rpg/audio", json={"audio_sfx": False, "audio_bgm": True}).json()
        assert aud["profile"]["audio_sfx"] is False
        assert aud["profile"]["audio_bgm"] is True

        # 13. Backup export/import preserves rpg_profile
        exp = client.get("/api/backup/export").json()
        assert exp["schema_version"] == 1
        assert exp["rpg_profile"]["hero_name"] == "SirPy"
        client.post("/api/rpg/reset", json={"keep_class": False})
        assert client.get("/api/rpg/state").json()["profile"]["needs_creation"] is True
        imp = client.post("/api/backup/import", files={
            "file": ("backup.json", json.dumps(exp).encode("utf-8"), "application/json")
        }).json()
        assert imp["ok"] is True
        restored = client.get("/api/rpg/state").json()["profile"]
        assert restored["hero_name"] == "SirPy"
        assert restored["hero_class"] == "knight"


if __name__ == "__main__":
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        test_rpg_full_lifecycle(Path(td))
    print("ALL RPG API TESTS PASSED!")
