"""Runs one OpenJarvis web tool for the Jarvis desktop agent.

Reads {"query": str, "max_results": int} as JSON on stdin and prints
{"success": bool, "content": str} on stdout. Only web_search is allowed:
it searches when given words and fetches/extracts a page when given a URL
(with OpenJarvis's SSRF checks). Run with the OpenJarvis venv's python.
"""

import json
import sys

MAX_QUERY_CHARS = 2000


def main() -> int:
    try:
        request = json.loads(sys.stdin.read() or "{}")
        query = str(request.get("query", "")).strip()[:MAX_QUERY_CHARS]
        max_results = max(1, min(8, int(request.get("max_results", 5))))
    except (ValueError, TypeError) as exc:
        print(json.dumps({"success": False, "content": f"Bad request: {exc}"}))
        return 0
    if not query:
        print(json.dumps({"success": False, "content": "Empty query."}))
        return 0

    from openjarvis.tools.web_search import WebSearchTool

    result = WebSearchTool().execute(query=query, max_results=max_results)
    print(json.dumps({"success": bool(result.success), "content": result.content or ""}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
