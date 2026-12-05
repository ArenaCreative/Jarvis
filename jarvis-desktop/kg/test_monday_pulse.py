"""Tests for monday_pulse.py's filtering, buckets, priorities and summary (no network).

Run: jarvis-test\\Scripts\\python -m unittest discover -s kg -p "test_*.py"
"""

import unittest
from datetime import date, datetime, timedelta, timezone

from monday_pulse import (
    build_pulse,
    clean_text,
    excluded_status,
    format_summary,
    pick_by_name,
    PulseError,
)

TODAY = date(2026, 11, 25)  # a Wednesday; the week runs to Sunday 29 Nov
NOW = datetime(2026, 11, 25, 12, 0, tzinfo=timezone.utc)
GROUP = {"id": "group_1", "title": "Creative Requests - Jeff Managing"}
BOARD = {
    "id": "111",
    "name": "Creative Projects",
    "columns": [
        {"id": "status", "title": "Status", "type": "status"},
        {"id": "people", "title": "Owner", "type": "people"},
        {"id": "date", "title": "Due date", "type": "date"},
        {"id": "timeline", "title": "Timeline", "type": "timeline"},
        {"id": "priority", "title": "Priority", "type": "status"},
    ],
}


def item(item_id, name, due=None, status="Working on it", updated_days_ago=1,
         people="Jeff", priority=None, group=GROUP["id"], timeline=None):
    """A monday.com item in the shape the GraphQL query returns."""
    columns = [{"id": "status", "text": status}, {"id": "people", "text": people}]
    if due:
        columns.append({"id": "date", "text": due})
    if timeline:
        columns.append({"id": "timeline", "text": timeline})
    if priority:
        columns.append({"id": "priority", "text": priority})
    updated = NOW.replace(hour=9) - timedelta(days=updated_days_ago)
    return {
        "id": str(item_id),
        "name": name,
        "updated_at": updated.isoformat().replace("+00:00", "Z"),
        "group": {"id": group, "title": "Creative Requests - Jeff Managing"},
        "column_values": columns,
    }


def scan(items):
    return build_pulse(items, GROUP, board=BOARD, slug="acme", today=TODAY, now=NOW)


class RulesTest(unittest.TestCase):
    def test_excluded_statuses(self):
        for status in ("ON HOLD", "On Hold", "Completed", "completed", "Done", "Complete"):
            self.assertTrue(excluded_status(status), status)
        for status in ("Working on it", "Waiting for review", "Not started"):
            self.assertFalse(excluded_status(status), status)

    def test_on_hold_and_completed_items_are_left_out(self):
        pulse = scan([
            item(1, "Still open", due="2026-11-25"),
            item(2, "Paused", status="ON HOLD", due="2026-11-20"),
            item(3, "Finished", status="Completed", due="2026-11-19"),
        ])
        self.assertEqual([t["name"] for t in pulse["tasks"]], ["Still open"])
        self.assertEqual(pulse["counts"]["open"], 1)

    def test_other_group_items_are_left_out(self):
        pulse = scan([item(1, "Mine", due="2026-11-25"), item(2, "Someone else's", group="group_2")])
        self.assertEqual([t["name"] for t in pulse["tasks"]], ["Mine"])

    def test_buckets(self):
        pulse = scan([
            item(1, "Overdue", due="2026-11-18"),
            item(2, "Today", due="2026-11-25"),
            item(3, "Friday", due="2026-11-27"),
            item(4, "Next week", due="2026-12-02"),
            item(5, "No date"),
        ])
        buckets = {t["name"]: t["bucket"] for t in pulse["tasks"]}
        self.assertEqual(buckets, {
            "Overdue": "overdue", "Today": "today", "Friday": "week",
            "Next week": "upcoming", "No date": "none",
        })
        self.assertEqual(pulse["counts"]["overdue"], 1)
        self.assertEqual(pulse["counts"]["today"], 1)
        self.assertEqual(pulse["counts"]["week"], 1)
        self.assertEqual(pulse["counts"]["upcoming"], 1)
        self.assertEqual(pulse["counts"]["no_due"], 1)

    def test_timeline_column_is_a_due_date(self):
        pulse = scan([item(1, "Timeline project", timeline="2026-11-18 - 2026-11-30")])
        [task] = pulse["tasks"]
        self.assertEqual(task["due"], "2026-11-18")
        self.assertEqual(task["bucket"], "overdue")

    def test_stagnant_means_more_than_three_days(self):
        pulse = scan([
            item(1, "Fresh", due="2026-11-25", updated_days_ago=3),
            item(2, "Stale", due="2026-11-25", updated_days_ago=4),
        ])
        stagnant = {t["name"]: t["stagnant"] for t in pulse["tasks"]}
        self.assertEqual(stagnant, {"Fresh": False, "Stale": True})
        self.assertEqual(pulse["counts"]["stagnant"], 1)


class PriorityTest(unittest.TestCase):
    def test_priorities_follow_dates_and_staleness(self):
        pulse = scan([
            item(1, "Long overdue", due="2026-11-18"),                      # 7 days
            item(2, "Just overdue", due="2026-11-24"),                     # 1 day
            item(3, "Due today", due="2026-11-25"),
            item(4, "Stale this week", due="2026-11-27", updated_days_ago=6),
            item(5, "This week", due="2026-11-27"),
            item(6, "Next month", due="2026-12-14"),
            item(7, "Stale undated", updated_days_ago=9),
        ])
        levels = {t["name"]: t["priority"] for t in pulse["tasks"]}
        self.assertEqual(levels, {
            "Long overdue": "critical",
            "Just overdue": "high",
            "Due today": "high",
            "Stale this week": "high",
            "This week": "medium",
            "Next month": "low",
            "Stale undated": "medium",
        })

    def test_priority_column_can_raise_but_never_lower(self):
        pulse = scan([
            item(1, "Flagged urgent", due="2026-12-14", priority="Urgent"),
            item(2, "Flagged low", due="2026-11-18", priority="Low"),
        ])
        levels = {t["name"]: t["priority"] for t in pulse["tasks"]}
        self.assertEqual(levels, {"Flagged urgent": "critical", "Flagged low": "critical"})

    def test_critical_and_high_come_first(self):
        pulse = scan([
            item(1, "Later", due="2026-12-14"),
            item(2, "This week", due="2026-11-27"),
            item(3, "Critical", due="2026-11-10"),
            item(4, "Today", due="2026-11-25"),
        ])
        self.assertEqual([t["name"] for t in pulse["tasks"][:2]], ["Critical", "Today"])
        self.assertEqual(pulse["counts"]["need_attention"], 2)


class SummaryTest(unittest.TestCase):
    def test_summary_lists_needs_attention_first_and_each_item_once(self):
        pulse = scan([
            item(1, "Critical thing", due="2026-11-10"),
            item(2, "Today thing", due="2026-11-25"),
            item(3, "Stale thing", updated_days_ago=8),
            item(4, "Later thing", due="2026-12-20"),
            item(5, "Paused", status="ON HOLD"),
        ])
        text = format_summary(pulse)
        self.assertIn("MONDAY PULSE - Wed 25 Nov 2026", text)
        self.assertIn("Creative Projects > Creative Requests - Jeff Managing", text)
        self.assertIn("CRITICAL / HIGH - do these first (2)", text)
        self.assertLess(text.index("Critical thing"), text.index("STAGNANT"))
        self.assertIn("1 due today", text)
        self.assertEqual(text.count("Today thing"), 1)
        self.assertNotIn("Paused", text)
        self.assertIn("STAGNANT", text)
        self.assertIn("UPCOMING", text)
        self.assertIn("Board: https://acme.monday.com/boards/111", text)

    def test_empty_group(self):
        text = format_summary(scan([item(1, "Paused", status="ON HOLD")]))
        self.assertIn("Nothing open in this group.", text)

    def test_long_sections_are_capped(self):
        pulse = scan([item(i, f"Overdue {i}", due="2026-11-10") for i in range(1, 10)])
        text = format_summary(pulse)
        self.assertIn("and 3 more", text)


class HelpersTest(unittest.TestCase):
    def test_pick_by_name_tiers(self):
        entries = [{"id": "1", "name": "Creative Projects"}, {"id": "2", "name": "Creative Requests"}]
        self.assertEqual(pick_by_name(entries, "creative projects", "board")["id"], "1")
        self.assertEqual(pick_by_name(entries, "Requests", "board")["id"], "2")
        with self.assertRaises(PulseError):
            pick_by_name(entries, "Creative", "board")
        with self.assertRaises(PulseError):
            pick_by_name(entries, "Sales", "board")

    def test_clean_text_strips_control_characters(self):
        self.assertEqual(clean_text("Line\x1b[31m one\n\t two"), "Line [31m one two")
        self.assertEqual(clean_text(""), "(untitled)")


if __name__ == "__main__":
    unittest.main()
