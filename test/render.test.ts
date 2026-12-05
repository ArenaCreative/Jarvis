import { test } from "node:test";
import assert from "node:assert/strict";

import { safe } from "../src/render.ts";

test("safe() removes terminal control characters from email text", () => {
  assert.equal(safe("Invoice\x1b[2J due\r\n"), "Invoice [2J due  ");
  assert.equal(safe("\x1b]0;fake title\x07Hi"), " ]0;fake title Hi");
  assert.equal(safe("Normal subject — $12.50"), "Normal subject — $12.50");
  assert.equal(safe(undefined), "");
});
