import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { controlRequest, playBody, describe } = createRequire(import.meta.url)('../src/main/spotify.js');

test('control actions map to the right Web API calls', () => {
  assert.deepEqual(controlRequest('pause'), { method: 'PUT', path: '/me/player/pause' });
  assert.deepEqual(controlRequest('next'), { method: 'POST', path: '/me/player/next' });
  assert.deepEqual(controlRequest('volume', 40.4), { method: 'PUT', path: '/me/player/volume?volume_percent=40' });
  assert.deepEqual(controlRequest('repeat_all'), { method: 'PUT', path: '/me/player/repeat?state=context' });
  assert.deepEqual(controlRequest('seek', 90), { method: 'PUT', path: '/me/player/seek?position_ms=90000' });
});

test('bad control values are refused', () => {
  assert.throws(() => controlRequest('volume', 150), /0 to 100/);
  assert.throws(() => controlRequest('seek', -5), /seconds/);
  assert.throws(() => controlRequest('rewind'), /Unknown Spotify action/);
});

test('tracks play on their own, everything else plays as a context', () => {
  assert.deepEqual(playBody('spotify:track:4uLU6hMCjMI75M1A2tKUQC'), { uris: ['spotify:track:4uLU6hMCjMI75M1A2tKUQC'] });
  assert.deepEqual(playBody('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'), { context_uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M' });
  assert.throws(() => playBody('https://evil.example/track'), /Not a Spotify URI/);
});

test('a track found by search plays inside its album, so skip and previous have somewhere to go', () => {
  assert.deepEqual(playBody('spotify:track:4uLU6hMCjMI75M1A2tKUQC', 'spotify:album:4m2880jivSbbyEGAKfITCa'), {
    context_uri: 'spotify:album:4m2880jivSbbyEGAKfITCa',
    offset: { uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC' },
  });
});

test('results read naturally', () => {
  assert.equal(describe({ type: 'track', name: 'Get Lucky', artists: [{ name: 'Daft Punk' }, { name: 'Pharrell Williams' }] }), '"Get Lucky" by Daft Punk, Pharrell Williams');
  assert.equal(describe({ type: 'playlist', name: 'Chill' }), 'the playlist "Chill"');
  assert.equal(describe(null), 'nothing');
});
