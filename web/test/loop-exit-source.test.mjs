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
const specFor = (sampleRate, capacityFrames = 400000) => ({generation: 'loop-exit-source', sampleRate, channels: 1,
	lengthFrames: 400000, capacityFrames});
const command = (h, id, settings) => h.send('command', {command: {id, atFrame: h.frame, ...settings}}, 'queued');
const source = noise(400000, 23);

// A player whose source worker starts with nothing loaded and answers each
// request `delay` quanta later with at most one page. `clipAt` ends a page
// that starts before it there, as a worker supplying a shorter prefix may;
// `hold` keeps a request unanswered.
const openPlayer = async (sampleRate, {delay = 1, page = 24000, clipAt = Infinity, hold = () => false, capacityFrames} = {}) => {
	const h = await openHarness(specFor(sampleRate, capacityFrames));
	const pending = [], needs = [], reads = [];
	let seen = 0, block = 0;
	const serve = async () => {
		await h.flush();
		for (const message of h.messages.slice(seen)) {
			if (message.type !== 'need') continue;
			needs.push(message);
			pending.push({need: message, due: block + delay});
		}
		seen = h.messages.length;
		for (const read of pending.splice(0)) {
			if (read.due > block || hold(read.need)) { pending.push(read); continue; }
			const start = read.need.range.start;
			const end = Math.min(read.need.range.end, start + page, start < clipAt ? clipAt : Infinity);
			reads.push({start, end, block});
			// A request repeated as required names audio that may have arrived.
			await h.send('window', {start, channels: [source.slice(start, end)]}, 'window-accepted').catch(() => {});
		}
	};
	return {
		h, needs, reads,
		get block() { return block; },
		async step() {
			await serve();
			const output = h.render()[0];
			++block;
			return {output, observation: h.lastRender?.observation ?? null};
		},
		// Steps until the processing position satisfies `reached`.
		async until(reached, limit = 4000) {
			for (let count = 0; count < limit; ++count) {
				const {observation} = await this.step();
				if (observation?.status === 'playing' && reached(observation.processingSourceFrame)) return observation;
			}
			throw new Error('position never reached');
		}
	};
};
// From `from` on: every quantum plays whole and audible, and nothing was
// requested as required since the player first played.
const assertPlaysOn = async (player, quanta, label) => {
	for (let count = 0; count < quanta; ++count) {
		const {output, observation} = await player.step();
		assert.equal(observation?.status, 'playing', `${label}, quantum ${count} after the exit`);
		assert.deepEqual([observation.validFrom, observation.validTo], [0, 128], label);
		assert.ok(energy(output) > .002, `silent: ${label}, quantum ${count}`);
	}
};
const requiredSince = async (player, frame) => {
	await player.h.flush();
	return player.h.messages.filter(message => message.type === 'need' && message.required && message.renderFrame >= frame);
};

for (const sampleRate of [44100, 48000]) {
	const ms = value => Math.round(value * sampleRate / 1000);

	test(`exit just before the loop end plays on when nothing past the loop was loaded at ${sampleRate} Hz`, async () => {
		const loop = {start: 96000, end: 96000 + sampleRate};
		const player = await openPlayer(sampleRate, {clipAt: loop.end});
		try {
			// Entered from its midpoint: the worker has read nothing past the end.
			await command(player.h, 1, {position: loop.start + sampleRate / 2, active: true, loop});
			const playing = await player.until(() => true);
			await player.until(position => position >= loop.end - ms(36) - 128 && position < loop.end);
			// The engine asked for the source past the end while looping, after
			// the loop's own audio, and names it in every later retain list.
			const past = player.needs.findIndex(need => need.range.start >= loop.end);
			assert.ok(past > 0, 'no request past the loop end while looping');
			assert.equal(player.needs[past].required, false);
			assert.deepEqual(player.needs[past].acceptedLoop, loop);
			assert.ok(player.needs.slice(0, past).every(need => need.range.start < loop.end));
			assert.ok(player.needs[past].retain.some(range => range.start === loop.end && range.end >= loop.end + player.h.history * 2));
			assert.ok(player.needs[past].range.end - loop.end <= sampleRate);
			await command(player.h, 2, {loop: null});
			const exitFrame = player.h.frame;
			await assertPlaysOn(player, 200, 'exit 36 ms before the end');
			assert.deepEqual(await requiredSince(player, playing.renderFrame), []);
			// The request of the exit quantum already carries the absent loop.
			const after = player.needs.find(need => need.renderFrame >= exitFrame);
			assert.equal(after.acceptedLoop, null);
			assert.equal(player.h.lastRender.observation.processingSourceFrame > loop.end, true);
		} finally { player.h.close(); }
	});

	test(`exit 9.3 ms after a shortened 50 ms loop wraps plays on at ${sampleRate} Hz`, async () => {
		const loop = {start: 96000, end: 96000 + sampleRate}, short = {start: loop.end - ms(50), end: loop.end};
		const player = await openPlayer(sampleRate, {clipAt: loop.end});
		try {
			await command(player.h, 1, {position: loop.start + sampleRate / 2, active: true, loop});
			const playing = await player.until(() => true);
			await player.until(position => position >= short.start + 256);
			await command(player.h, 2, {loop: short});
			let previous = 0;
			await player.until(position => {
				const wrapped = position < previous;
				previous = position;
				return wrapped;
			});
			await player.until(position => position - short.start >= ms(9.3) - 128);
			await command(player.h, 3, {loop: null});
			await assertPlaysOn(player, 200, 'exit after the short loop wrapped');
			assert.deepEqual(await requiredSince(player, playing.renderFrame), []);
		} finally { player.h.close(); }
	});

	test(`exit at any phase of a 50 ms loop plays on at ${sampleRate} Hz`, async () => {
		const loop = {start: 96000, end: 96000 + ms(50)};
		for (const phase of [0, ms(9.3), ms(25), ms(48)]) {
			const player = await openPlayer(sampleRate, {clipAt: loop.end, delay: 3});
			try {
				await command(player.h, 1, {position: loop.start, active: true, loop});
				const playing = await player.until(() => true);
				// Shorter than the analysis lookahead: every exit reads past the end.
				assert.ok(loop.end - loop.start < player.h.wasm._inputLatency());
				for (let count = 0; count < 60; ++count) await player.step();
				await player.until(position => position - loop.start >= phase - 128 && position - loop.start <= phase + 128);
				await command(player.h, 2, {loop: null});
				await assertPlaysOn(player, 200, `phase ${phase}`);
				assert.deepEqual(await requiredSince(player, playing.renderFrame), [], `phase ${phase}`);
			} finally { player.h.close(); }
		}
	});
}

test('the source past a long loop is requested only near its end and after the audio the loop plays', async () => {
	const loop = {start: 96000, end: 246000}, player = await openPlayer(48000, {clipAt: loop.end});
	try {
		await command(player.h, 1, {position: loop.start, active: true, loop});
		const window = player.h.history, lookahead = player.h.wasm._inputLatency();
		// One second of horizon less the two analysis windows held past the end.
		const room = 48000 - 2 * window;
		const wanted = loop.end - room - lookahead;
		await player.until(position => position >= wanted - 2000);
		assert.ok(player.needs.every(need => need.range.start < loop.end && need.retain.every(range => range.end <= loop.end)));
		const observation = await player.until(position => position >= wanted + 2000);
		const past = player.needs.filter(need => need.range.start >= loop.end);
		assert.equal(past.length, 1);
		assert.deepEqual(past[0].range, {start: loop.end, end: loop.end + 2 * window});
		assert.ok(past[0].processingSourceFrame >= wanted && past[0].processingSourceFrame < wanted + 2000);
		// Everything the loop plays inside its horizon was resident first.
		assert.equal(player.h.transport.source.missing(observation.processingSourceFrame + lookahead, room, loop), null);
		assert.deepEqual(past[0].retain.at(-1), {start: loop.end, end: loop.end + 2 * window});
		// After the wrap the end is far again and its retention is released.
		let previous = 0;
		await player.until(position => {
			const wrapped = position < previous;
			previous = position;
			return wrapped;
		});
		const position = player.h.lastRender.observation.processingSourceFrame, count = player.needs.length;
		await player.h.send('drop', {starts: player.h.transport.source.starts().filter(start => start > position + 10000 && start < loop.end)}, 'released');
		await player.until(() => player.needs.length > count);
		assert.ok(player.needs[count].range.start < loop.end);
		assert.ok(player.needs[count].retain.every(range => range.end <= loop.end));
	} finally { player.h.close(); }
});

test('a capacity without room for it never requests the source past a loop', async () => {
	// The horizon is half of what the analysis window leaves: under two windows here.
	const loop = {start: 96000, end: 98400}, player = await openPlayer(48000, {clipAt: loop.end, capacityFrames: 5762 + 4 * 5760 - 2});
	try {
		await command(player.h, 1, {position: loop.start, active: true, loop});
		await player.until(() => true);
		for (let count = 0; count < 300; ++count) {
			const {observation} = await player.step();
			assert.equal(observation.status, 'playing');
		}
		assert.ok(player.needs.every(need => need.range.start < loop.end && need.retain.every(range => range.end <= loop.end)));
	} finally { player.h.close(); }
});

for (const sampleRate of [44100, 48000]) {
	test(`a seek is requested at once while a speculative read is unanswered at ${sampleRate} Hz`, async () => {
		const loop = {start: 96000, end: 96000 + sampleRate / 2}, target = 300000;
		for (const looped of [false, true]) {
			let held = null, armed = looped;
			// The worker never answers the speculative read past the loop or,
			// without a loop, the first read ahead of a playing position.
			const player = await openPlayer(sampleRate, {clipAt: looped ? loop.end : Infinity, hold: need => {
				if (armed && !held && !need.required && (!looped || need.range.start >= loop.end)) held = need;
				return need === held;
			}});
			try {
				await command(player.h, 1, {position: loop.start, active: true, loop: looped ? loop : null});
				await player.until(() => true);
				armed = true;
				await player.until(() => held !== null);
				for (let count = 0; count < 20; ++count) assert.equal((await player.step()).observation.status, 'playing');
				await command(player.h, 2, {position: target, loop: null});
				const seekFrame = player.h.frame;
				await player.step();
				await player.h.flush();
				// The quantum that accepts the seek posts its required request.
				const required = player.h.messages.filter(message => message.type === 'need' && message.required && message.renderFrame >= seekFrame);
				assert.equal(required.length, 1, looped ? 'loop' : 'linear');
				assert.equal(required[0].renderFrame, seekFrame);
				assert.ok(required[0].range.start >= target - player.h.history && required[0].range.start <= target);
				// It plays after the engine's own preparation, without the held read.
				const first = (await player.until(() => true)).renderFrame;
				assert.ok(first - seekFrame <= 128 * (Math.ceil(player.h.wasm._outputLatency() / 128) + 6), `${(first - seekFrame) / 128} quanta`);
				// The abandoned read may still arrive; its window is admitted.
				const late = await player.h.send('window', {start: held.range.start,
					channels: [source.slice(held.range.start, held.range.start + 1000)]}, 'window-accepted');
				assert.equal(late.start, held.range.start);
				for (let count = 0; count < 40; ++count) assert.equal((await player.step()).observation.status, 'playing');
			} finally { player.h.close(); }
		}
	});

	test(`a post-loop read that never answers or fails leaves the loop playing at ${sampleRate} Hz`, async () => {
		const loop = {start: 96000, end: 96000 + sampleRate / 2};
		for (const failure of ['unanswered', 'read-failed']) {
			let held = null;
			const player = await openPlayer(sampleRate, {clipAt: loop.end, hold: need => {
				if (!held && need.range.start >= loop.end) held = need;
				return need === held;
			}});
			try {
				await command(player.h, 1, {position: loop.start, active: true, loop});
				await player.until(() => held !== null);
				if (failure === 'read-failed') await player.h.send('read-failed', {}, 'read-failed');
				// Three passes of the loop with the read outstanding or failed.
				for (let count = 0; count < 3 * Math.ceil(sampleRate / 2 / 128); ++count) {
					const {output, observation} = await player.step();
					assert.equal(observation.status, 'playing', failure);
					assert.ok(energy(output) > .002, failure);
				}
				assert.equal(player.needs.filter(need => need.range.start >= loop.end).length, 1);
				// Leaving next to the end now needs that audio: the same range is
				// asked again, as required, and playback resumes once it arrives.
				await player.until(position => position >= loop.end - 1000);
				if (failure === 'read-failed') await player.h.send('retry', {}, 'retry-accepted');
				await command(player.h, 2, {loop: null});
				const exitFrame = player.h.frame;
				await player.step();
				const required = await requiredSince(player, exitFrame);
				assert.equal(required.length, 1, failure);
				assert.equal(required[0].range.start, loop.end);
				held = {};
				const resumed = await player.until(position => position >= loop.end);
				assert.equal(resumed.status, 'playing');
			} finally { player.h.close(); }
		}
	});

	test(`a loop command overtaken in its quantum does not move the exit that follows it at ${sampleRate} Hz`, async () => {
		const loop = {start: 96000, end: 96000 + sampleRate / 4}, other = {start: 120000, end: 120000 + sampleRate / 4};
		const render = async overtaken => {
			const h = await openHarness(specFor(sampleRate));
			try {
				await h.send('window', {start: 90000, channels: [source.slice(90000, 240000)]}, 'window-accepted');
				await command(h, 1, {position: loop.start, active: true, loop});
				for (let block = 0; block < 150; ++block) h.render();
				if (overtaken) await command(h, 2, {loop: other});
				await command(h, 3, {loop: null});
				const exitFrame = h.frame, output = [], positions = [];
				for (let block = 0; block < 120; ++block) {
					output.push(h.render()[0]);
					positions.push(h.lastRender.observation.processingSourceFrame);
					assert.equal(h.lastRender.observation.status, 'playing');
				}
				await h.flush();
				const applied = h.messages.filter(message => message.type === 'applied' && message.renderFrame === exitFrame);
				return {output, positions, applied, needs: h.messages.filter(message => message.type === 'need' && message.required)};
			} finally { h.close(); }
		};
		const direct = await render(false), burst = await render(true);
		assert.deepEqual(burst.applied.map(receipt => [receipt.commandId, receipt.superseded]), [[2, true], [3, false]]);
		assert.ok(direct.positions[0] >= loop.start && direct.positions[0] < loop.end);
		assert.deepEqual(burst.positions, direct.positions);
		assert.deepEqual(burst.output, direct.output);
		assert.deepEqual(burst.needs, []);
	});

	test(`the loop of a seek overtaken in its quantum leaves no lookback behind at ${sampleRate} Hz`, async () => {
		const loop = {start: 96000, end: 96000 + sampleRate};
		const render = async overtaken => {
			const h = await openHarness(specFor(sampleRate));
			try {
				// Only the source around the seek target: the loop end is absent.
				await h.send('window', {start: 90000, channels: [source.slice(90000, 110000)]}, 'window-accepted');
				await command(h, 1, {position: 96000, active: true, loop: overtaken ? loop : null});
				if (overtaken) await command(h, 2, {loop: null});
				const output = [], statuses = [];
				for (let block = 0; block < 20; ++block) {
					output.push(h.render()[0]);
					statuses.push(h.lastRender?.observation.status ?? 'missing');
				}
				await h.flush();
				return {output, statuses, required: h.messages.filter(message => message.type === 'need' && message.required).map(need => need.range)};
			} finally { h.close(); }
		};
		const plain = await render(false), overtaken = await render(true);
		assert.deepEqual(plain.required, []);
		assert.deepEqual(overtaken.required, []);
		assert.deepEqual(overtaken.statuses, plain.statuses);
		assert.deepEqual(overtaken.output, plain.output);
	});
}

test('random exits play on when the source past the loop was never loaded', async t => {
	const seed = Number(process.env.LOOP_EXIT_SEED ?? 20261129), next = random(seed);
	const pick = (low, high) => low + next() * (high - low);
	const trials = 60;
	let nearEnd = 0, short = 0;
	for (let trial = 0; trial < trials; ++trial) {
		const sampleRate = next() < .5 ? 44100 : 48000;
		const whole = next() < .5;
		const start = whole ? Math.floor(pick(60000, 61000)) : pick(60000, 61000);
		const length = next() < .4 ? pick(64, 4000) : next() < .6 ? pick(4000, 30000) : pick(30000, 120000);
		const loop = {start, end: start + (whole ? Math.round(length) : length)};
		const rate = next() < .4 ? 1 : pick(.5, 2);
		const delay = 1 + Math.floor(pick(0, 6));
		// Leave at a random moment, or aimed at the last lookahead before the end.
		const aimed = next() < .5, wait = Math.floor(pick(40, 500)), offset = pick(1, 3000);
		const label = JSON.stringify({seed, trial, sampleRate, loop, rate, delay, aimed, wait, offset});
		const player = await openPlayer(sampleRate, {clipAt: Math.ceil(loop.end), delay});
		try {
			await command(player.h, 1, {position: loop.start, active: true, loop, rate});
			const playing = await player.until(() => true);
			for (let count = 0; count < wait; ++count) await player.step();
			if (aimed && loop.end - loop.start > offset + 128 * rate) {
				await player.until(position => loop.end - position <= offset + 128 * rate && position < loop.end, 8000);
			}
			const lookahead = player.h.wasm._inputLatency();
			if (loop.end - player.h.lastRender.observation.processingSourceFrame < lookahead + 128 * rate) ++nearEnd;
			if (loop.end - loop.start < lookahead) ++short;
			await command(player.h, 2, {loop: null});
			await assertPlaysOn(player, 150, label);
			assert.deepEqual((await requiredSince(player, playing.renderFrame)).map(need => need.range), [], label);
		} finally { player.h.close(); }
	}
	t.diagnostic(JSON.stringify({seed, trials, exitsWithinLookaheadOfTheEnd: nearEnd, loopsShorterThanLookahead: short}));
	assert.ok(nearEnd >= 20, `only ${nearEnd} trials left within the lookahead of the loop end`);
});
