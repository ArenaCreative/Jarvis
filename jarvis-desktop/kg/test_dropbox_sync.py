"""Tests for dropbox_sync.py (no Neo4j or network needed).

Run: jarvis-test\\Scripts\\python -m unittest discover -s kg -p "test_*.py"
"""

import unittest

import dropbox_sync
from dropbox_sync import DropboxReset, node_rows, pages, sync_dropbox

FILE = {".tag": "file", "id": "id:f1", "name": "Q3 Budget.xlsx", "path_lower": "/work/q3 budget.xlsx",
        "path_display": "/Work/Q3 Budget.xlsx", "size": 20480, "server_modified": "2026-10-01T15:00:00Z"}
FOLDER = {".tag": "folder", "id": "id:d1", "name": "Work", "path_lower": "/work", "path_display": "/Work"}
GONE = {".tag": "deleted", "name": "old.txt", "path_lower": "/work/old.txt"}


class FakeSession:
    def __init__(self):
        self.calls = []

    def run(self, query, **params):
        self.calls.append((query, params))
        return self

    def consume(self):
        return None


class NodeRowsTest(unittest.TestCase):
    def test_files_folders_and_deletions(self):
        rows = node_rows([FILE, FOLDER, GONE])
        self.assertEqual(rows["deleted"], ["/work/old.txt"])
        self.assertEqual(rows["folders"], [{"path": "/work", "id": "id:d1", "name": "Work", "display": "/Work", "parent": None}])
        f = rows["files"][0]
        self.assertEqual((f["path"], f["parent"], f["ext"], f["size"]), ("/work/q3 budget.xlsx", "/work", "xlsx", 20480))
        self.assertEqual(f["modified"], "2026-10-01T15:00:00Z")
        self.assertEqual(f["description"], "In /Work")  # embedded with the name, so search knows where it lives

    def test_top_level_file_has_no_parent(self):
        row = node_rows([{**FILE, "path_lower": "/a.txt", "path_display": "/a.txt", "name": "a.txt"}])["files"][0]
        self.assertIsNone(row["parent"])
        self.assertEqual(row["description"], "In the top level of Dropbox")


class PagesTest(unittest.TestCase):
    def test_first_scan_lists_everything_then_continues_with_the_cursor(self):
        calls = []
        answers = [{"entries": [FOLDER], "cursor": "c1", "has_more": True}, {"entries": [FILE], "cursor": "c2", "has_more": False}]

        def post(endpoint, body):
            calls.append((endpoint, body))
            return answers.pop(0)

        got = list(pages(post, None))
        self.assertEqual([c for _, c in got], ["c1", "c2"])
        self.assertEqual(calls[0], ("files/list_folder", {"path": "", "recursive": True, "include_deleted": False, "limit": 2000}))
        self.assertEqual(calls[1], ("files/list_folder/continue", {"cursor": "c1"}))

    def test_later_scans_only_ask_for_changes(self):
        calls = []
        list(pages(lambda e, b: calls.append(e) or {"entries": [], "cursor": "c9", "has_more": False}, "c8"))
        self.assertEqual(calls, ["files/list_folder/continue"])

    def test_team_accounts_list_the_team_space_root(self):
        team = {"root_info": {".tag": "user", "root_namespace_id": "111", "home_namespace_id": "222"}}
        solo = {"root_info": {".tag": "user", "root_namespace_id": "333", "home_namespace_id": "333"}}
        self.assertEqual(dropbox_sync.path_root(team), "111")
        self.assertIsNone(dropbox_sync.path_root(solo))
        self.assertEqual(dropbox_sync.root_header("111"), {"Dropbox-API-Path-Root": '{".tag": "root", "root": "111"}'})
        self.assertEqual(dropbox_sync.root_header(None), {})

    def test_only_read_endpoints(self):
        with self.assertRaises(ValueError):
            dropbox_sync.check_endpoint("files/delete_v2")
        for e in dropbox_sync.READ_ENDPOINTS:
            self.assertNotRegex(e, "upload|delete|move|copy|create|save|share|restore")


class SyncTest(unittest.TestCase):
    def test_writes_each_page_and_saves_its_cursor(self):
        session, state = FakeSession(), {"dropbox_cursor": "c0"}
        answers = [{"entries": [FILE, GONE], "cursor": "c1", "has_more": True}, {"entries": [], "cursor": "c2", "has_more": False}]
        saved = []
        result = sync_dropbox(session, state, post=lambda e, b: answers.pop(0), save=lambda: saved.append(state["dropbox_cursor"]))
        self.assertEqual(state["dropbox_cursor"], "c2")
        self.assertEqual(saved, ["c1", "c2"], "saved after every page")
        self.assertEqual(result, {"files": 1, "folders": 0, "deleted": 1, "full_scan": False})
        params = [p for _, p in session.calls]
        self.assertTrue(any(p.get("paths") == ["/work/old.txt"] for p in params), "deletions sent")
        self.assertTrue(any(p.get("rows") and p["rows"][0]["path"] == "/work/q3 budget.xlsx" for p in params), "file upserted")

    def test_cursor_kept_from_the_last_written_page_when_a_page_fails(self):
        session, state = FakeSession(), {}
        answers = [{"entries": [FILE], "cursor": "c1", "has_more": True}]

        def post(endpoint, body):
            if not answers:
                raise RuntimeError("network down")
            return answers.pop(0)

        with self.assertRaises(RuntimeError):
            sync_dropbox(session, state, post=post)
        self.assertEqual(state["dropbox_cursor"], "c1", "the next run resumes after the written page")

    def test_a_new_root_drops_the_old_cursor_and_rescans(self):
        session, state = FakeSession(), {"dropbox_cursor": "home-cursor"}  # saved before team spaces were handled
        calls = []

        def post(endpoint, body):
            calls.append(body)
            return {"entries": [FILE], "cursor": "team-cursor", "has_more": False}

        post.root = "111"
        result = sync_dropbox(session, state, post=post)
        self.assertTrue(result["full_scan"])
        self.assertNotIn("cursor", calls[0], "listed from scratch, not continued")
        self.assertEqual((state["dropbox_cursor"], state["dropbox_root"]), ("team-cursor", "111"))
        self.assertTrue(any("DETACH DELETE" in q and not p for q, p in session.calls), "old nodes cleared")

    def test_reset_cursor_clears_dropbox_nodes_and_rescans(self):
        session, state = FakeSession(), {"dropbox_cursor": "stale"}
        calls = []

        def post(endpoint, body):
            calls.append(body)
            if body.get("cursor") == "stale":
                raise DropboxReset()
            return {"entries": [FILE], "cursor": "fresh", "has_more": False}

        result = sync_dropbox(session, state, post=post)
        self.assertTrue(result["full_scan"])
        self.assertEqual(state["dropbox_cursor"], "fresh")
        self.assertTrue(any("source: 'dropbox'" in q and "DETACH DELETE" in q and not p for q, p in session.calls))


if __name__ == "__main__":
    unittest.main()
