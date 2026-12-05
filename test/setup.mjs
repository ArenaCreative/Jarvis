// Loaded by `npm test` (node --import): tests never touch the real private data folder.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.JARVIS_DATA_DIR ||= mkdtempSync(join(tmpdir(), 'jarvis-test-data-'));
