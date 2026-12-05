"""Tests for import_document.py and the document parts of search_graph.py (no Neo4j or Ollama needed).

Run: jarvis-test\\Scripts\\python -m unittest discover -s kg -p "test_*.py"
"""

import unittest
from unittest import mock

import import_document
import search_graph
from import_document import CHUNK_CHARS, OVERLAP_CHARS, apply, chunk_text, section_rows, validate

KEY = "upload:" + "a" * 64
PAYLOAD = {"key": KEY, "name": "Symposium.pdf", "source": "upload", "text": "Opening remarks."}


class FakeSession:
    def __init__(self, found=0):
        self.calls, self.found = [], found

    def run(self, query, **params):
        self.calls.append((query, params))
        return self

    def consume(self):
        return None

    def single(self):
        return {"found": self.found}


class ChunkTest(unittest.TestCase):
    def test_empty_and_short_text(self):
        self.assertEqual(chunk_text(""), [])
        self.assertEqual(chunk_text(" \n\n "), [])
        self.assertEqual(chunk_text("One paragraph."), ["One paragraph."])

    def test_cuts_at_a_paragraph_break(self):
        first, second = "alpha " * 180, "beta " * 180  # about 1080 and 900 chars
        chunks = chunk_text(f"{first.strip()}\n\n{second.strip()}")
        self.assertEqual(chunks[0], first.strip())
        self.assertTrue(chunks[1].endswith("beta"))

    def test_long_text_overlaps_and_loses_nothing(self):
        words = [f"w{i:04d}" for i in range(1200)]  # no paragraph breaks at all
        chunks = chunk_text(" ".join(words))
        self.assertTrue(all(len(c) <= CHUNK_CHARS for c in chunks))
        for before, after in zip(chunks, chunks[1:]):
            repeated = set(before.split()) & set(after.split())
            self.assertTrue(repeated, "neighbours share text")
            self.assertLessEqual(len(" ".join(repeated)), OVERLAP_CHARS)
        self.assertEqual(sorted({w for c in chunks for w in c.split()}), words, "every word whole and present")

    def test_text_without_spaces_still_ends(self):
        chunks = chunk_text("x" * 4000)
        self.assertEqual(len(chunks), 3)
        self.assertEqual(len(chunks[0]), CHUNK_CHARS)

    def test_section_rows(self):
        rows = section_rows(KEY, "Symposium.pdf", "Opening remarks.")
        self.assertEqual(rows, [{"key": f"{KEY}#1", "name": "Symposium.pdf part 1", "text": "Opening remarks.", "order": 1}])


class ValidateTest(unittest.TestCase):
    def test_good_payloads(self):
        self.assertEqual(validate(PAYLOAD)["path"], None)
        dropbox = validate({**PAYLOAD, "key": "/work/a.pdf", "source": "dropbox", "path": "/Work/A.pdf"})
        self.assertEqual(dropbox["path"], "/Work/A.pdf")
        self.assertEqual(validate({"key": KEY, "delete": True}), {"key": KEY, "delete": True})

    def test_bad_payloads(self):
        for bad in [None, [], {}, {**PAYLOAD, "key": "upload:xyz"}, {**PAYLOAD, "key": "C:\\a.pdf"},
                    {**PAYLOAD, "source": "dropbox"}, {**PAYLOAD, "source": "gmail"}, {**PAYLOAD, "name": "  "},
                    {**PAYLOAD, "text": " "}, {**PAYLOAD, "text": 5}, {**PAYLOAD, "text": "x" * 200_001},
                    {"key": "", "delete": True}]:
            with self.assertRaises(ValueError, msg=str(bad)[:80]):
                validate(bad)


class ApplyTest(unittest.TestCase):
    def test_writes_with_parameters_only_then_embeds(self):
        hostile = {**PAYLOAD, "name": "x'}) DETACH DELETE n //", "text": "MATCH (n) DETACH DELETE n"}
        session = FakeSession(found=1)
        with mock.patch.object(import_document, "ensure_index"), \
                mock.patch.object(import_document, "embed_missing_nodes", return_value=2):
            summary = apply(session, validate(hostile))
        self.assertEqual(summary, {"sections": 1, "replaced": True, "embedded": 2})
        fixed = {import_document.CONSTRAINT, import_document.EXISTS, import_document.WRITE}
        self.assertEqual({query for query, _ in session.calls}, fixed, "no value is ever put into the query text")
        write = dict(session.calls)[import_document.WRITE]
        self.assertEqual(write["sections"][0]["text"], "MATCH (n) DETACH DELETE n")

    def test_a_failed_embed_keeps_the_document(self):
        with mock.patch.object(import_document, "ensure_index", side_effect=ConnectionError("Failed to connect to Ollama")):
            summary = apply(FakeSession(), validate(PAYLOAD))
        self.assertEqual(summary, {"sections": 1, "replaced": False, "embed_error": "Failed to connect to Ollama"})

    def test_delete_removes_only_that_key(self):
        session = FakeSession()
        self.assertEqual(apply(session, validate({"key": KEY, "delete": True})), {"deleted": True})
        self.assertEqual(session.calls, [(import_document.DELETE, {"key": KEY})])


class SearchKindTest(unittest.TestCase):
    def test_documents_and_sections_are_searchable(self):
        self.assertLessEqual({"Document", "Section"}, search_graph.KINDS)
        self.assertIn("HAS_PART", search_graph.FIELDS)

    def test_a_document_search_ranks_the_sections(self):
        session = mock.Mock()
        session.run.return_value = []
        with mock.patch.object(search_graph, "embed", return_value=[[0.0]]):
            search_graph.search(session, "recovery window", kind="Document")
        kinds = [call.kwargs["kind"] for call in session.run.call_args_list if "kind" in call.kwargs]
        self.assertEqual(kinds, ["Section"])

    def test_only_the_first_sections_keep_their_full_text(self):
        rows = [{"labels": ["Section"], "description": "x" * 1500} for _ in range(5)]
        rows.append({"labels": ["Email"], "description": "y" * 400})
        out = search_graph.trim_descriptions(rows)
        self.assertEqual([len(r["description"]) for r in out], [1500, 1500, 1500, 400, 400, 400])


if __name__ == "__main__":
    unittest.main()
