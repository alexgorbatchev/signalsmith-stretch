import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openHarness} from './wasm-harness.mjs';

const random = seed => () => {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
	return seed / 4294967296;
};
const noise = (length, seed) => {
	const next = random(seed);
	return Float32Array.from({length}, () => (next() - .5) * .5);
};
const energy = data => data.reduce((sum, value) => sum + value * value, 0) / data.length;
const wrap = (position, loop) => loop
	? loop.start + ((position - loop.start) % (loop.end - loop.start) + loop.end - loop.start) % (loop.end - loop.start)
	: position;
const specFor = sampleRate => ({generation: 'loop-exit', sampleRate, channels: 1, lengthFrames: 400000, capacityFrames: 400000,
	outputHistory: {maxFrames: 400000, maxRecords: 4096, maxReplyRecords: 256}});
// Power of one frequency in a block of output.
const power = (output, hz, sampleRate) => {
	let real = 0, imaginary = 0;
	output.forEach((value, index) => {
		real += value * Math.cos(2 * Math.PI * hz * index / sampleRate);
		imaginary += value * Math.sin(2 * Math.PI * hz * index / sampleRate);
	});
	return real * real + imaginary * imaginary;
};
const needs = async h => {
	await h.flush();
	return h.messages.filter(message => message.type === 'need');
};
const command = (h, id, atFrame, settings) => h.send('command', {command: {id, atFrame, ...settings}}, 'queued');

for (const sampleRate of [44100, 48000]) {
	test(`exit at any moment after a wrap plays on from the loop audio it was reading at ${sampleRate} Hz`, async () => {
		const source = noise(400000, 11), loop = {start: 96000, end: 144000}, wrapAt = 40;
		const render = async exitPhase => {
			const h = await openHarness(specFor(sampleRate));
			try {
				// Nothing before the loop start is resident, as after a seek into the loop.
				await h.send('window', {start: loop.start, channels: [source.slice(loop.start, 240000)]}, 'window-accepted');
				await command(h, 1, 0, {position: loop.end - wrapAt * 128, active: true, loop});
				const exitFrame = exitPhase === null ? null : (wrapAt + exitPhase) * 128;
				if (exitFrame !== null) await command(h, 2, exitFrame, {loop: null});
				const output = [], observations = [];
				for (let block = 0; block < wrapAt + 160; ++block) {
					output.push(h.render()[0]);
					observations.push(h.lastRender?.observation ?? null);
				}
				const history = await h.send('observe-history', {fromFrame: exitFrame ?? 0}, 'output-history');
				return {output, observations, needs: await needs(h), history, exitFrame,
					applied: h.messages.find(message => message.type === 'applied' && message.commandId === 2),
					outputLatency: h.wasm._outputLatency(), lookback: h.history - h.wasm._inputLatency()};
			} finally { h.close(); }
		};
		const looping = await render(null);
		const lookbackBlocks = Math.ceil(looping.lookback / 128);
		for (const exitPhase of [0, 1, 2, 7, lookbackBlocks - 1, lookbackBlocks, lookbackBlocks + 3]) {
			const exited = await render(exitPhase);
			const exitBlock = exited.exitFrame / 128;
			assert.equal(exited.applied.renderFrame, exited.exitFrame);
			assert.equal(exited.applied.effectiveOutputFrame, exited.exitFrame + exited.outputLatency);
			assert.equal(exited.applied.processingSourceFrame, loop.start + exitPhase * 128);
			assert.deepEqual(exited.needs.filter(need => need.required || need.range.start < loop.start), [], `phase ${exitPhase}`);
			for (let block = exitBlock; block < exited.output.length; ++block) {
				const observation = exited.observations[block];
				assert.equal(observation.status, 'playing', `phase ${exitPhase} block ${block}`);
				assert.deepEqual([observation.validFrom, observation.validTo], [0, 128]);
				// The lookahead stays inside the loop for this whole capture, so the
				// exited player is fed exactly what the looping player is fed.
				assert.deepEqual(exited.output[block], looping.output[block], `phase ${exitPhase} block ${block}`);
			}
			// Committed history: one unbroken playing interval, in the loop until the
			// exit reaches the output and past it afterwards, never before the loop.
			const records = [];
			for (let index = 0; index < exited.history.records.length; index += 8) records.push(exited.history.records.subarray(index, index + 8));
			assert.ok(records.length > 0);
			const effective = exited.applied.effectiveOutputFrame;
			for (const [fromFrame, toFrame, sourceFrame, rate, loopStart, , status] of records) {
				assert.equal(status, 0);
				assert.equal(rate, 1);
				assert.ok(sourceFrame >= loop.start);
				assert.equal(Number.isNaN(loopStart), fromFrame >= effective, `phase ${exitPhase} record ${fromFrame}-${toFrame}`);
			}
			const afterExit = records.find(record => record[0] === effective);
			assert.equal(afterExit[2], loop.start + exitPhase * 128);
			// The reported output position is one output latency behind processing.
			assert.equal(exited.observations.at(-1).sourceFrame, loop.start + 159 * 128 - exited.outputLatency);
		}
	});
}

for (const sampleRate of [44100, 48000]) {
	test(`after an exit just after a wrap the output reaches the source past the loop when its position does at ${sampleRate} Hz`, async () => {
		// 440 Hz up to the loop end and 1760 Hz after it; a phase vocoder keeps
		// its own phases across a wrap, so compare tones, not waveforms.
		const loop = {start: 96000, end: 102000}, h = await openHarness(specFor(sampleRate));
		const source = Float32Array.from({length: 400000}, (_, index) => .5 * Math.sin(2 * Math.PI * (index < loop.end ? 440 : 1760) * index / sampleRate));
		try {
			await h.send('window', {start: loop.start, channels: [source.slice(loop.start, 240000)]}, 'window-accepted');
			await command(h, 1, 0, {position: loop.start, active: true, loop});
			// Processing wraps for the fifth time during block 234; exit right after it.
			await command(h, 2, 236 * 128, {loop: null});
			const window = h.history;
			let inside = 0, outside = 0;
			for (let block = 0; block < 400; ++block) {
				const output = h.render()[0], observation = h.lastRender?.observation;
				if (block < 236) continue;
				assert.equal(observation.status, 'playing');
				assert.deepEqual([observation.validFrom, observation.validTo], [0, 128]);
				if (block === 236) assert.ok(observation.processingSourceFrame - loop.start < 128 * 3);
				const position = observation.outputSegments.at(-1).sourceFrame;
				assert.ok(position >= loop.start);
				// The analysis window smears the tone change around the old loop end.
				if (Math.abs(position - loop.end) < window) continue;
				const [expected, other] = position < loop.end ? [440, 1760] : [1760, 440];
				// Two cycles of 440 Hz fit a block, so the other tone leaks in at about 1%.
				assert.ok(power(output, expected, sampleRate) > 20 * power(output, other, sampleRate), `block ${block} at ${position}`);
				if (position < loop.end) ++inside; else ++outside;
			}
			assert.ok(inside > 0 && outside > 30, `${inside} blocks inside and ${outside} past the loop`);
			assert.deepEqual((await needs(h)).filter(need => need.required || need.range.start < loop.start), []);
		} finally { h.close(); }
	});
}

test('an exit accepted between the loop end and its wrap continues from the wrapped position', async () => {
	const h = await openHarness(specFor(48000));
	const source = noise(400000, 5), loop = {start: 96000, end: 144000.5};
	try {
		await h.send('window', {start: 96000, channels: [source.slice(96000, 240000)]}, 'window-accepted');
		await command(h, 1, 0, {position: 144000 - 40 * 128, active: true, loop});
		// After forty quanta the unwrapped position is the frame before the end;
		// one more quantum carries it past the end, where the exit meets it.
		await command(h, 2, 41 * 128, {loop: null});
		const positions = [];
		for (let block = 0; block < 120; ++block) {
			h.render();
			positions.push(h.lastRender.observation.processingSourceFrame);
			if (block > 40) assert.equal(h.lastRender.observation.status, 'playing');
		}
		assert.equal(positions[40], 144000);
		// 144128 wraps to 96127.5: the source the DSP was already fed, not 144128.
		assert.equal(positions[41], 96127.5);
		assert.equal(positions[42], 96255.5);
		assert.deepEqual((await needs(h)).filter(need => need.required), []);
	} finally { h.close(); }
});

test('a loop set during playback keeps the played source behind it until the first wrap', async () => {
	const source = noise(400000, 3);
	const render = async loop => {
		const h = await openHarness(specFor(48000));
		try {
			// The loop tail is not resident: reading it as lookback would starve.
			await h.send('window', {start: 0, channels: [source.slice(0, 40000)]}, 'window-accepted');
			await command(h, 1, 0, {position: 10000, active: true});
			if (loop) await command(h, 2, 60 * 128, {loop});
			const output = [];
			for (let block = 0; block < 140; ++block) {
				output.push(h.render()[0]);
				if (block >= 60) assert.equal(h.lastRender.observation.status, 'playing');
			}
			return {output, needs: await needs(h)};
		} finally { h.close(); }
	};
	const linear = await render(null);
	const looped = await render({start: 10000 + 60 * 128, end: 10000 + 60 * 128 + 60000});
	assert.deepEqual(looped.needs.filter(need => need.required), []);
	assert.deepEqual(looped.output, linear.output);
});

test('a loop that replaces another keeps both played passes behind the position', async () => {
	const source = noise(400000, 9), h = await openHarness(specFor(48000));
	const first = {start: 96000, end: 97000}, second = {start: 96000, end: 96500};
	try {
		await h.send('window', {start: 96000, channels: [source.slice(96000, 110000)]}, 'window-accepted');
		await command(h, 1, 0, {position: 96000, active: true, loop: first});
		for (let block = 0; block < 60; ++block) h.render();
		// Seventeen loop settings in a row exceed the retained trail; each
		// processes one quantum, far less than the analysis lookback.
		for (let index = 0; index < 17; ++index) {
			await command(h, 2 + index, h.frame, {loop: index % 2 ? first : second});
			h.render();
			assert.equal(h.lastRender.observation.status, 'playing');
			assert.deepEqual([h.lastRender.validFrom, h.lastRender.validTo], [0, 128]);
		}
		await command(h, 30, h.frame, {loop: null});
		for (let block = 0; block < 60; ++block) {
			assert.ok(energy(h.render()[0]) > .002);
			assert.equal(h.lastRender.observation.status, 'playing');
		}
		// The first request after the exit prefetches past the resident source
		// and retains every loop pass still inside the analysis window.
		const all = await needs(h);
		assert.deepEqual(all.filter(need => need.required), []);
		assert.deepEqual(all[0].range, {start: 110000, end: 310000});
		const retained = all[0].retain;
		assert.equal(retained[0].start, first.start);
		assert.ok(retained.some(range => range.start < first.end && range.end >= first.end));
		assert.ok(retained.at(-1).end > first.end);
		for (const [index, range] of retained.entries()) {
			assert.ok(range.end <= 110000 && range.end > range.start);
			if (index > 0) assert.ok(range.start > retained[index - 1].end);
		}
	} finally { h.close(); }
});

test('a pause after an exit prepares again from the source before the position', async () => {
	const source = noise(400000, 13), h = await openHarness(specFor(48000)), loop = {start: 96000, end: 144000};
	try {
		await h.send('window', {start: 96000, channels: [source.slice(96000, 240000)]}, 'window-accepted');
		await command(h, 1, 0, {position: 144000 - 40 * 128, active: true, loop});
		await command(h, 2, 42 * 128, {loop: null});
		// The output passes the loop start 22.5 quanta after processing wrapped.
		await command(h, 3, 70 * 128, {active: false});
		await command(h, 4, 72 * 128, {active: true});
		for (let block = 0; block < 76; ++block) h.render();
		// A reset DSP holds no played audio, so its lookback is the accepted
		// (unlooped) source again, which was never loaded here.
		const required = (await needs(h)).filter(need => need.required);
		assert.equal(required.length, 1);
		assert.ok(required[0].range.start < loop.start);
		assert.equal(h.lastRender, null);
	} finally { h.close(); }
});

test('random exits from random loops stay audible, continuous and sample-accurate under later controls', async t => {
	const seed = Number(process.env.LOOP_EXIT_SEED ?? 20261128), next = random(seed);
	const pick = (low, high) => low + next() * (high - low);
	const source = noise(400000, 17);
	const trials = 120;
	let afterWrap = 0;
	for (let trial = 0; trial < trials; ++trial) {
		const sampleRate = next() < .5 ? 44100 : 48000;
		const plain = next() < .5, whole = plain || next() < .5;
		const loopStart = whole ? Math.floor(pick(20000, 21000)) : pick(20000, 21000);
		const loopLength = next() < .4 ? pick(64, 4000) : pick(4000, 30000);
		const loop = {start: loopStart, end: loopStart + (whole ? Math.round(loopLength) : loopLength)};
		const rate = plain ? 1 : pick(.5, 2), semitones = plain ? 0 : Math.round(pick(-4, 4));
		const exitBlock = 30 + Math.floor(pick(0, 400));
		const follow = ['none', 'reloop', 'seek', 'rate', 'semitones'][Math.floor(pick(0, 5))];
		const followBlock = exitBlock + 1 + Math.floor(pick(0, 12));
		const label = JSON.stringify({seed, trial, sampleRate, loop, rate, semitones, exitBlock, follow, followBlock});
		const h = await openHarness(specFor(sampleRate));
		try {
			const first = Math.floor(loop.start);
			await h.send('window', {start: first, channels: [source.slice(first, first + 200000)]}, 'window-accepted');
			await command(h, 1, 0, {position: loop.start, active: true, loop, rate, semitones});
			await command(h, 2, exitBlock * 128, {loop: null});
			const outputLatency = h.wasm._outputLatency(), lookback = h.history - h.wasm._inputLatency();
			const seekTo = follow === 'reloop' ? loop.start : loop.start + lookback + pick(100, 20000);
			const setting = {none: null, reloop: {position: seekTo, loop}, seek: {position: seekTo},
				rate: {rate: pick(.5, 2)}, semitones: {semitones: semitones ? 0 : 3}}[follow];
			if (setting) await command(h, 3, followBlock * 128, setting);
			const isSeek = follow === 'reloop' || follow === 'seek';
			let previous = null;
			for (let block = 0; block < followBlock + 80; ++block) {
				const output = h.render()[0];
				const observation = h.lastRender?.observation;
				if (block === exitBlock && observation.processingSourceFrame - loop.start < lookback
					&& exitBlock * 128 * rate > loop.end - loop.start) ++afterWrap;
				if (block < exitBlock || (isSeek && block >= followBlock)) continue;
				// From the exit until a later seek: no silence and no jump.
				assert.equal(observation.status, 'playing', label);
				assert.deepEqual([observation.validFrom, observation.validTo], [0, 128], label);
				assert.ok(energy(output) > .002, 'silent: ' + label);
				for (const segment of observation.outputSegments) {
					if (previous) {
						const expected = wrap(previous.sourceFrame + (segment.fromFrame - previous.fromFrame) * previous.rate, previous.loop);
						const length = previous.loop ? previous.loop.end - previous.loop.start : Infinity;
						const error = Math.abs(expected - segment.sourceFrame);
						assert.ok(Math.min(error, Math.abs(length - error)) < 1e-6, `${label} at output ${segment.fromFrame}: ${expected} then ${segment.sourceFrame}`);
						assert.equal(previous.toFrame, segment.fromFrame, label);
					}
					assert.ok(segment.sourceFrame >= loop.start, 'before the loop: ' + label);
					previous = segment;
				}
			}
			await h.flush();
			const applied = id => h.messages.find(message => message.type === 'applied' && message.commandId === id);
			assert.equal(applied(2).renderFrame, exitBlock * 128, label);
			assert.equal(applied(2).effectiveOutputFrame, exitBlock * 128 + outputLatency, label);
			if (setting) {
				// Controls in the seam take effect in their own quantum and reach the
				// output exactly one output latency later.
				const receipt = applied(3), effective = followBlock * 128 + outputLatency;
				assert.equal(receipt.renderFrame, followBlock * 128, label);
				assert.equal(receipt.effectiveOutputFrame, effective, label);
				const segments = h.messages.filter(message => message.type === 'state' || message.type === 'applied')
					.flatMap(message => message.outputSegments);
				if (isSeek) {
					assert.equal(receipt.processingSourceFrame, seekTo, label);
					assert.equal(h.lastRender.observation.status, 'playing', label);
					const landed = h.lastRender.observation.outputSegments[0];
					const expected = wrap(seekTo + (landed.fromFrame - effective) * rate, follow === 'reloop' ? loop : null);
					assert.ok(Math.abs(expected - landed.sourceFrame) < 1e-6
						|| Math.abs(Math.abs(expected - landed.sourceFrame) - (loop.end - loop.start)) < 1e-6, label);
					assert.ok(segments.every(segment => segment.fromFrame >= effective || segment.toFrame <= followBlock * 128), label);
				} else if (follow === 'rate') {
					assert.equal(h.lastRender.observation.outputRate, setting.rate, label);
					assert.ok(segments.every(segment => segment.rate === (segment.fromFrame >= effective ? setting.rate : rate)), label);
				}
			}
			assert.deepEqual((await needs(h)).filter(need => (need.required || need.range.start < first) && need.renderFrame < followBlock * 128), [], label);
		} finally { h.close(); }
	}
	t.diagnostic(JSON.stringify({seed, trials, exitsWithinLookbackOfAWrap: afterWrap}));
	assert.ok(afterWrap >= 20, `only ${afterWrap} trials exited just after a wrap`);
});
