import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext, runInThisContext} from 'node:vm';
import {test} from 'node:test';

const createSource = runInThisContext(readFileSync(new URL('../windowed-source.js', import.meta.url), 'utf8') + '\ncreateWindowedSource', {filename: fileURLToPath(new URL("../windowed-source.js", import.meta.url))});
const spec = {generation: 'track-1', sampleRate: 48000, channels: 1, lengthFrames: 48000 * 3600 * 12, capacityFrames: 32};

test('invalid source dimensions and identity are rejected before admitting PCM', () => {
	for (const overrides of [{generation: ''}, {lengthFrames: 0}, {capacityFrames: 0},
		{channels: 0}, {channels: 33}, {sampleRate: NaN}]) {
		assert.throws(() => createSource({...spec, ...overrides}), /Invalid source specification/);
	}
});

test('negative analysis preroll is silent and prefetch begins at the first missing source frame', () => {
	const source = createSource(spec);
	assert.deepEqual(source.missing(-4, 8), {start: 0, end: 16});
	source.add('track-1', 0, [Float32Array.from([1, 2, 3, 4])]);
	assert.equal(source.missing(-4, 8), null);
	const output = [new Float32Array(8).fill(99)];
	assert.equal(source.read(-4, output), null);
	assert.deepEqual(Array.from(output[0]), [0, 0, 0, 0, 1, 2, 3, 4]);
});

test('invalid release and analysis requests preserve admitted audio and buffer ownership', () => {
	const source = createSource(spec);
	const pcm = Float32Array.from([1, 2, 3, 4]);
	source.add('track-1', 0, [pcm]);
	assert.throws(() => source.drop('old-track', [0]), /Stale/);
	assert.throws(() => source.drop('track-1', [-1]), /Invalid window release/);
	assert.throws(() => source.read(NaN, [new Float32Array(4)]), /Invalid analysis range/);
	assert.throws(() => source.read(0, [], null), /Invalid analysis range/);
	assert.throws(() => source.read(0, [new Float32Array(4)], {start: 2, end: 1}), /Invalid analysis range/);
	const output = [new Float32Array(4)];
	assert.equal(source.read(0, output), null);
	assert.deepEqual(Array.from(output[0]), [1, 2, 3, 4]);
	assert.equal(source.residentFrames, 4);
	assert.deepEqual(source.drop('track-1', [0]).transfer, [pcm.buffer]);
});

test('unknown end remains missing until an atomic final PCM window establishes exact EOF', () => {
	const source = createSource({...spec, lengthFrames: null});
	source.add('track-1', 0, [Float32Array.from([1, 2])]);
	assert.deepEqual(source.read(2, [new Float32Array(2)]), {start: 2, end: 6});
	assert.equal(source.lengthFrames, null);
	assert.throws(() => source.add('track-1', 2, [Float32Array.from([3, 4])], 3), /EOF/);
	assert.equal(source.residentFrames, 2);
	assert.equal(source.lengthFrames, null);
	source.add('track-1', 2, [Float32Array.from([3, 4])], 4);
	const output = [new Float32Array(4)];
	assert.equal(source.read(2, output), null);
	assert.deepEqual(Array.from(output[0]), [3, 4, 0, 0]);
	assert.equal(source.lengthFrames, 4);
	assert.equal(source.description.lengthFrames, null);
});

test('authoritative EOF rejects stale or conflicting evidence and retains proof across eviction', () => {
	const source = createSource({...spec, lengthFrames: null});
	source.add('track-1', 100, [Float32Array.from([1, 2])]);
	source.drop('track-1', [100]);
	assert.equal(source.provenFrames, 102);
	assert.throws(() => source.finish('old-track', 102), /Stale/);
	assert.throws(() => source.finish('track-1', 101), /EOF/);
	assert.equal(source.lengthFrames, null);
	source.finish('track-1', 102);
	source.finish('track-1', 102);
	assert.throws(() => source.finish('track-1', 103), /EOF/);
	assert.equal(source.lengthFrames, 102);
});

test('a twelve-hour source retains only explicitly admitted PCM and returns ownership on release', () => {
	const source = createSource(spec);
	const first = Float32Array.from({length: 16}, (_, i) => i);
	const last = Float32Array.from({length: 16}, (_, i) => 100 + i);
	source.add('track-1', 0, [first]);
	source.add('track-1', spec.lengthFrames - 16, [last]);
	assert.equal(source.residentFrames, 32);
	assert.throws(() => source.add('track-1', 1000, [new Float32Array(1)]), /capacity/);
	const released = source.drop('track-1', [0]);
	assert.deepEqual(released.transfer, [first.buffer]);
	source.add('track-1', 2000, [new Float32Array(16)]);
	assert.equal(source.residentFrames, 32);
});

test('analysis history wraps before the loop head and repeatedly across a short loop', () => {
	const source = createSource(spec);
	source.add('track-1', 10, [Float32Array.from([1, 2, 3, 4])]);
	const output = [new Float32Array(12)];
	assert.equal(source.read(7, output, {start: 10, end: 14}), null);
	assert.deepEqual(Array.from(output[0]), [2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4, 1]);
});

test('an analysis span fills only its own frames, so spans under different loops join in one window', () => {
	const source = createSource(spec);
	source.add('track-1', 10, [Float32Array.from([1, 2, 3, 4, 5, 6])]);
	const output = [new Float32Array(8).fill(9)];
	// Lookback from the loop 10-14 that was played, then unlooped source from 12.
	assert.equal(source.read(12, output, {start: 10, end: 14}, 0, 4), null);
	assert.deepEqual(Array.from(output[0]), [3, 4, 1, 2, 9, 9, 9, 9]);
	assert.equal(source.read(12, output, null, 4, 4), null);
	assert.deepEqual(Array.from(output[0]), [3, 4, 1, 2, 3, 4, 5, 6]);
	assert.deepEqual(source.read(14, output, null, 4, 4), {start: 16, end: 26});
	for (const [offset, count] of [[-1, 4], [.5, 4], [4, 5], [0, 1.5]]) {
		assert.throws(() => source.read(12, output, null, offset, count), {message: 'Invalid analysis range'});
	}
});

test('fractional boundaries interpolate source frames and wrap the interpolation neighbour', () => {
	const source = createSource(spec);
	source.add('track-1', 10, [Float32Array.from([0, 10, 20, 30])]);
	const output = [new Float32Array(4)];
	assert.equal(source.read(12.5, output, {start: 10, end: 14}), null);
	assert.deepEqual(Array.from(output[0]), [25, 15, 5, 15]);
});

test('missing distant tail requests are bounded and never span the twelve-hour source', () => {
	const source = createSource(spec);
	source.add('track-1', 0, [new Float32Array(16)]);
	const output = [new Float32Array(8).fill(1)];
	assert.deepEqual(source.read(spec.lengthFrames - 4, output, {start: 0, end: spec.lengthFrames}),
		{start: spec.lengthFrames - 4, end: spec.lengthFrames});
	assert.deepEqual(Array.from(output[0]), new Array(8).fill(0));
});

test('source generation, overlapping windows and damaged PCM are rejected without corrupting admitted audio', () => {
	const source = createSource(spec);
	source.add('track-1', 10, [Float32Array.from([1, 2])]);
	assert.throws(() => source.add('old-track', 0, [new Float32Array(2)]), /Stale/);
	assert.throws(() => source.add('track-1', 11, [new Float32Array(2)]), /Overlapping/);
	assert.throws(() => source.add('track-1', 0, [Float32Array.from([NaN])]), /Non-finite/);
	assert.throws(() => source.add('track-1', 0, [new Float32Array(1000000).subarray(0, 2)]), /Invalid PCM/);
	const output = [new Float32Array(2)];
	assert.equal(source.read(10, output), null);
	assert.deepEqual(Array.from(output[0]), [1, 2]);
	assert.equal(source.residentFrames, 2);
});

test('a fractional loop end requests whole frames with and without a later window', () => {
	const loop = {start: 2.25, end: 14.96875};
	const source = createSource({...spec, lengthFrames: null});
	source.add('track-1', 0, [new Float32Array(8)]);
	assert.deepEqual(source.missing(4, 8, loop), {start: 8, end: 15});
	source.add('track-1', 20, [new Float32Array(4)]);
	assert.deepEqual(source.missing(4, 8, loop), {start: 8, end: 15});
});

const prefetch = (loop, windows, start, length) => JSON.parse(JSON.stringify(runInNewContext(
	`${readFileSync(new URL('../windowed-source.js', import.meta.url), 'utf8')}
	const source = createWindowedSource({generation: 'track-1', sampleRate: 48000, channels: 1, lengthFrames: null, capacityFrames: 200000});
	for (const [start, end] of windows) source.add('track-1', start, [new Float32Array(end - start)]);
	source.missing(start, length, loop)`, {windows, loop, start, length, Float32Array, ArrayBuffer}, {timeout: 2000})));

test('prefetch across a fractional loop end terminates and finds the loop head', () => {
	// Rounding leaves 1.5e-11 source frames before this end: too little to advance the request.
	const loop = {start: 118368.23055024554, end: 166368.23055024556};
	assert.equal(prefetch(loop, [[118268, 228268]], 166368.23055024553, 9934.801495602645), null);
	assert.deepEqual(prefetch(loop, [[131000, 191000]], 166368.23055024553, 9934.801495602645), {start: 118368, end: 131000});
});

test('prefetch steps over a window edge that wraps back below itself', () => {
	const loop = {start: 205533.23903124998, end: 301533.23903125};
	const windows = [[191999, 215999], [215999, 239999], [239999, 263999], [301533, 325533]];
	assert.equal(prefetch(loop, windows, 211839.99999999997 + 2880, 45119), null);
	assert.deepEqual(prefetch(loop, windows, 225000, 45119), {start: 263999, end: 301533});
});
