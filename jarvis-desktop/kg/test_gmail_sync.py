import io
import json
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

import gmail_sync


def fails_with(code, body):
    def raise_error(*_args, **_kwargs):
        raise urllib.error.HTTPError("https://example.invalid", code, "x", {}, io.BytesIO(body.encode()))
    return mock.patch("urllib.request.urlopen", side_effect=raise_error)


class RequestErrorTest(unittest.TestCase):
    def message(self, body, code=400):
        with fails_with(code, body), self.assertRaises(RuntimeError) as caught:
            gmail_sync._request("https://example.invalid")
        return str(caught.exception)

    def test_api_error_shape(self):
        self.assertEqual(self.message(json.dumps({"error": {"message": "Bad query"}})), "Gmail HTTP 400: Bad query")

    def test_oauth_error_shape(self):
        body = json.dumps({"error": "invalid_grant", "error_description": "Token has been expired or revoked."})
        self.assertEqual(self.message(body), "Gmail HTTP 400: invalid_grant: Token has been expired or revoked.")

    def test_unreadable_body(self):
        self.assertEqual(self.message("<html>"), "Gmail HTTP 400: ")
        self.assertEqual(self.message("[1]"), "Gmail HTTP 400: ")


class AccessTokenTest(unittest.TestCase):
    def test_expired_sign_in_says_what_to_do(self):
        with tempfile.TemporaryDirectory() as folder:
            token = Path(folder) / "token.json"
            token.write_text(json.dumps({"scope": gmail_sync.READONLY_SCOPE, "refresh_token": "fake"}), encoding="utf-8")
            with mock.patch.object(gmail_sync, "TOKEN_PATH", token), \
                    mock.patch.object(gmail_sync, "read_setting", return_value="fake"), \
                    fails_with(400, json.dumps({"error": "invalid_grant"})), \
                    self.assertRaises(RuntimeError) as caught:
                gmail_sync.access_token()
        self.assertEqual(str(caught.exception), "Gmail sign-in expired. Run npm run auth in the Jarvis folder.")


if __name__ == "__main__":
    unittest.main()
