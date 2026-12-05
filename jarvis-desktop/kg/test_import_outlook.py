"""Tests for import_outlook.py's reading of Outlook exports (no Neo4j needed).

Run: jarvis-test\\Scripts\\python -m unittest discover -s kg -p "test_*.py"
"""

import tempfile
import unittest
from pathlib import Path

from import_outlook import clean_body, read_export, split_list

CSV = (
    '"Subject","Body","From: (Name)","From: (Address)","From: (Type)","To: (Name)","To: (Address)",'
    '"To: (Type)","CC: (Name)","CC: (Address)","Importance"\r\n'
    '"Contract draft","Looks good, sign Friday.\r\n\r\nFrom: Alex\r\nSent: Monday\r\nOld text","Sam Lee",'
    '"sam@example.com","SMTP","Alex Rivera;Dana Fox","/o=ExchangeLabs/ou=x/cn=alex;dana@example.com","EX;SMTP",'
    '"","","High"\r\n'
)

EML = (
    "Message-ID: <abc@example.com>\r\n"
    "From: Dana Fox <dana@example.com>\r\n"
    "To: Alex Rivera <alex@example.com>\r\n"
    "Cc: Sam Lee <sam@example.com>\r\n"
    "Subject: Lunch\r\n"
    "Date: Mon, 23 Nov 2026 12:00:00 -0500\r\n"
    "Content-Type: text/html; charset=utf-8\r\n\r\n"
    "<p>Noon at <b>Rosa&#39;s</b>?</p><script>alert(1)</script>\r\n"
)


class ReadExportTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())

    def test_classic_outlook_csv(self):
        path = self.dir / "inbox.csv"
        path.write_bytes(CSV.encode("cp1252"))
        [mail] = read_export(path)
        self.assertEqual(mail["subject"], "Contract draft")
        self.assertEqual(mail["description"], "Looks good, sign Friday.", "quoted thread cut off")
        self.assertEqual(mail["sender"], {"email": "sam@example.com", "name": "Sam Lee"})
        self.assertEqual(mail["to"], [{"email": "", "name": "Alex Rivera"}, {"email": "dana@example.com", "name": "Dana Fox"}],
                         "Exchange-internal address kept as name only")
        self.assertEqual(mail["importance"], "high")
        self.assertIsNone(mail["sent"])
        self.assertTrue(mail["key"].startswith("sha1:"))
        self.assertEqual(read_export(path)[0]["key"], mail["key"], "same email, same key on re-import")

    def test_eml_folder(self):
        (self.dir / "a.eml").write_bytes(EML.encode("utf-8"))
        (self.dir / "copy.eml").write_bytes(EML.encode("utf-8"))
        emails = read_export(self.dir)
        self.assertEqual(len(emails), 1, "duplicate exports count once")
        mail = emails[0]
        self.assertEqual(mail["key"], "<abc@example.com>")
        self.assertIn("Noon at", mail["description"])
        self.assertIn("Rosa's", mail["description"])
        self.assertNotIn("alert", mail["description"], "scripts are dropped")
        self.assertEqual(mail["sent"], "2026-11-23T12:00:00-05:00")
        self.assertEqual([c["email"] for c in mail["cc"]], ["sam@example.com"])

    def test_gmail_takeout_mbox(self):
        def message(msg_id, subject, date, labels):
            return (f"From 1234@xxx Mon Nov 23 12:00:00 +0000 2026\n"
                    f"X-Gmail-Labels: {labels}\nMessage-ID: <{msg_id}@mail.gmail.com>\n"
                    f"From: Dana Fox <dana@example.com>\nTo: alex@example.com\nSubject: {subject}\n"
                    f"Date: {date}\nContent-Type: text/plain; charset=utf-8\n\nHello there.\n\n")
        path = self.dir / "All mail.mbox"
        path.write_bytes((
            message("old", "Older", "Mon, 2 Nov 2026 09:00:00 +0000", "Inbox")
            + message("spam", "You won", "Tue, 3 Nov 2026 09:00:00 +0000", "Spam")
            + message("new", "Newer", "Fri, 20 Nov 2026 09:00:00 +0000", "Inbox,Important")
        ).encode("utf-8"))
        emails = read_export(path)
        self.assertEqual([e["subject"] for e in emails], ["Newer", "Older"], "Spam skipped, newest first")
        self.assertEqual({e["source"] for e in emails}, {"gmail"})
        self.assertEqual(emails[0]["description"], "Hello there.")
        self.assertEqual(emails[0]["to"], [{"email": "alex@example.com", "name": "alex@example.com"}])

    def test_calendar_csv_is_refused_not_imported_as_mail(self):
        path = self.dir / "cal.csv"
        path.write_bytes(b'"Subject","Start Date","Start Time"\r\n"Budget","11/24/2026","10:00:00 AM"\r\n')
        with self.assertRaises(ValueError):
            read_export(path)

    def test_gmail_sync_query_and_raw_message(self):
        import base64

        from gmail_sync import parse_raw, search_query
        self.assertEqual(search_query(None), "newer_than:30d -in:spam -in:trash -in:chats")
        self.assertEqual(search_query(1795000000.7), "after:1795000000 -in:spam -in:trash -in:chats")
        raw = base64.urlsafe_b64encode(EML.encode("utf-8")).decode("ascii").rstrip("=")
        mail = parse_raw(raw)
        self.assertEqual((mail["subject"], mail["source"]), ("Lunch", "gmail"))

    def test_sync_brief_rows(self):
        from sync_brief import local_minute, meeting_rows, outlook_records, task_rows
        self.assertEqual(local_minute("2026-11-24"), "2026-11-24T00:00")
        self.assertEqual(local_minute("2026-11-24T15:30"), "2026-11-24T15:30")
        self.assertIsNone(local_minute("soon"))
        [meeting] = meeting_rows([{"source": "google", "title": "Dentist", "start": "2026-11-24T15:00", "end": "2026-11-24T16:00"},
                                  {"source": "outlook", "title": "No start"}])
        self.assertEqual(meeting["key"], "Dentist|2026-11-24T15:00", "same key as the manual calendar import")
        self.assertEqual(meeting["source"], "google")
        [mail] = outlook_records([{"id": "AAMk1", "from": "Dana Fox", "fromAddress": "dana@work.example",
                                   "subject": "Budget", "preview": "Numbers?", "received": "2026-11-24T12:00:00Z"}, {"subject": "no id"}])
        self.assertEqual((mail["key"], mail["source"], mail["sender"]["email"]), ("outlook:AAMk1", "outlook", "dana@work.example"))
        self.assertEqual(task_rows([{"id": 5, "name": "Ship", "board_id": 7}, {"id": "6"}]),
                         [{"id": "5", "name": "Ship", "board_id": "7", "status": "", "due": None}])

    def test_helpers(self):
        self.assertEqual(split_list("", ""), [])
        self.assertEqual(clean_body("On Mon, Jan 5, 2026 at 9:00 AM Sam wrote:\nall quote"),
                         "On Mon, Jan 5, 2026 at 9:00 AM Sam wrote:\nall quote", "an all-quote body is kept")
        self.assertEqual(len(clean_body("x" * 5000)), 1000)


if __name__ == "__main__":
    unittest.main()
