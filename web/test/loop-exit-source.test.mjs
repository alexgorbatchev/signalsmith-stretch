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
const specFor = sampleRate => ({generation: 'loop-exit-source', sampleRate, channels: 1,
	lengthFrames: 400000, capacityFrames: 400000});
const command = (h, id, settings) => h.send('command', {command: {id, atFrame: h.frame, ...settings}}, 'queued');
const source = noise(400000, 23);

// A player whose source worker holds only the `resident` ranges at first and
// answers each request `delay` quanta later with at most one page.
const openPlayer = async (sampleRate, {delay = 1, page = 24000, resident = []} = {}) => {
	const h = await openHarness(specFor(sampleRate));
	for (const [start, end] of resident) {
		await h.send('window', {start, channels: [source.slice(start, end)]}, 'window-accepted');
	}
	const pending = [], needs = [];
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
			if (read.due > block) { pending.push(read); continue; }
			const start = read.need.range.start, end = Math.min(read.need.range.end, start + page);
			await h.send('window', {start, channels: [source.slice(start, end)]}, 'window-accepted');
		}
	};
	return {
		h, needs,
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

for (const sampleRate of [44100, 48000]) {
	const ms = value => Math.round(value * sampleRate / 1000);

	test(`exit next to the loop end waits for a required read when the source past the loop is absent at ${sampleRate} Hz`, async () => {
		const loop = {start: 96000, end: 96000 + sampleRate};
		const player = await openPlayer(sampleRate);
		try {
			// Entered from its midpoint: the worker has read nothing past the end.
			await command(player.h, 1, {position: loop.start + sampleRate / 2, active: true, loop});
			await player.until(() => true);
			const lookahead = player.h.wasm._inputLatency();
			await player.until(position => position >= loop.end - ms(36) - 128 && position < loop.end);
			// A loop asks for nothing past its end and retains nothing there.
			assert.ok(player.needs.length > 0);
			for (const need of player.needs) {
				assert.deepEqual(Object.keys(need).sort(),
					['generation', 'processingSourceFrame', 'range', 'renderFrame', 'required', 'retain', 'type']);
				assert.ok(need.range.end <= loop.end);
				assert.ok(need.retain.every(range => range.start >= loop.start && range.end <= loop.end));
			}
			const count = player.needs.length;
			await command(player.h, 2, {loop: null});
			const exitFrame = player.h.frame;
			const statuses = [];
			let silent = 0, position = null;
			for (let block = 0; block < 60; ++block) {
				const {output, observation} = await player.step();
				statuses.push(observation.status);
				if (energy(output) === 0) ++silent;
				if (observation.status === 'playing') position ??= observation.processingSourceFrame;
			}
			// The exit quantum reads past the end, finds nothing and asks once.
			const asked = player.needs.slice(count);
			assert.equal(asked[0].required, true);
			assert.equal(asked[0].renderFrame, exitFrame);
			assert.equal(asked[0].range.start, loop.end);
			assert.ok(asked[0].range.end > loop.end + lookahead);
			assert.equal(asked.filter(need => need.required).length, 1);
			// The tail already analysed drains, the output mutes while the DSP
			// primes again, and playback resumes past the loop end.
			assert.equal(statuses[0], 'draining');
			assert.ok(statuses.includes('preparing'));
			assert.equal(statuses.at(-1), 'playing');
			const prepare = Math.ceil(player.h.wasm._outputLatency() / 128);
			assert.ok(silent >= prepare - 1 && silent <= prepare + 4, `${silent} silent quanta`);
			assert.ok(position >= loop.end - ms(36) - 256 && position < loop.end + player.h.history, `resumed at ${position}`);
			assert.ok(player.h.lastRender.observation.processingSourceFrame > loop.end);
		} finally { player.h.close(); }
	});

	test(`the request after an exit retains exactly the analysis window that quantum read at ${sampleRate} Hz`, async () => {
		const loop = {start: 96000, end: 96000 + sampleRate};
		// Everything the loop plays and a little past it: the first request after
		// the exit is the read-ahead of the exit quantum itself.
		const player = await openPlayer(sampleRate, {resident: [[loop.start, loop.end + 6000]]});
		try {
			await command(player.h, 1, {position: loop.start, active: true, loop});
			await player.until(() => true);
			await player.until(position => position >= loop.start + sampleRate / 2);
			assert.deepEqual(player.needs, []);
			await command(player.h, 2, {loop: null});
			const exitFrame = player.h.frame;
			await player.step();
			await player.step();
			const [need] = player.needs;
			assert.equal(need.renderFrame, exitFrame);
			assert.equal(need.required, false);
			// Read as the pass just played and the unlooped source after it, the
			// ranges cover the window around the position once, with nothing more.
			const first = Math.floor(need.processingSourceFrame + player.h.wasm._inputLatency() - player.h.history);
			assert.deepEqual(need.retain, [{start: first, end: first + player.h.history + 1}]);
		} finally { player.h.close(); }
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

	test(`exiting a loop accepted during pause resumes at the held frame at ${sampleRate} Hz`, async () => {
		const h = await openHarness(specFor(sampleRate));
		try {
			await h.send('window', {start: 0, channels: [source]}, 'window-accepted');
			await command(h, 1, {position: 48000, active: true});
			for (let block = 0; block < 100; ++block) h.render();
			await command(h, 2, {active: false});
			h.render();
			await command(h, 3, {loop: {start: 120000.375, end: 132000.625}});
			h.render();
		await h.flush();
		const held = h.messages.findLast(message => message.type === 'applied').nextSourceFrame;
			await command(h, 4, {active: true, loop: null});
			h.render();
			assert.equal(h.lastRender.observation.processingSourceFrame, held);
		} finally { h.close(); }
	});

	test(`exiting after a host frame gap starts from the last presented frame at ${sampleRate} Hz`, async () => {
		const h = await openHarness(specFor(sampleRate));
		try {
			await h.send('window', {start: 0, channels: [source]}, 'window-accepted');
			const loop = {start: 96000.375, end: 108000.625};
			await command(h, 1, {position: loop.start, active: true, loop});
			for (let block = 0; block < 100; ++block) h.render();
			await command(h, 2, {loop: {start: 120000.375, end: 132000.625}});
			h.render();
			const held = h.lastRender.observation.nextSourceFrame;
			const afterGap = h.frame + 128;
			await h.send('command', {command: {id: 3, atFrame: afterGap, loop: null}}, 'queued');
			h.render(afterGap);
			assert.equal(h.lastRender.observation.processingSourceFrame, held);
		} finally { h.close(); }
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

test('random exits play on when the source past the loop is resident and nothing before it is', async t => {
	const seed = Number(process.env.LOOP_EXIT_SEED ?? 20261129), next = random(seed);
	const pick = (low, high) => low + next() * (high - low);
	const trials = 60;
	let afterWrap = 0, nearEnd = 0, short = 0;
	for (let trial = 0; trial < trials; ++trial) {
		const sampleRate = next() < .5 ? 44100 : 48000;
		const whole = next() < .5;
		const start = whole ? Math.floor(pick(60000, 61000)) : pick(60000, 61000);
		const length = next() < .4 ? pick(64, 4000) : next() < .6 ? pick(4000, 30000) : pick(30000, 120000);
		const loop = {start, end: start + (whole ? Math.round(length) : length)};
		const rate = next() < .4 ? 1 : pick(.5, 2);
		const delay = 1 + Math.floor(pick(0, 6));
		// Leave at a random moment, just after a wrap, or just before the end.
		const aim = next(), wait = Math.floor(pick(40, 500)), offset = pick(1, 3000);
		const label = JSON.stringify({seed, trial, sampleRate, loop, rate, delay, aim, wait, offset});
		// The worker holds three analysis windows past the loop end, as an
		// application that keeps that source resident does, and reads on from
		// there after the exit. It never holds the source before the loop.
		const past = Math.ceil(loop.end);
		const player = await openPlayer(sampleRate, {delay, resident: [[past, past + 18000]]});
		try {
			await command(player.h, 1, {position: loop.start, active: true, loop, rate});
			const playing = await player.until(() => true);
			for (let count = 0; count < wait; ++count) await player.step();
			if (aim < .35) {
				let previous = Infinity;
				await player.until(position => {
					const wrapped = position < previous;
					previous = position;
					return wrapped;
				}, 8000);
				await player.until(position => position - loop.start >= Math.min(offset, length) - 128 * rate, 8000);
			} else if (aim < .7 && loop.end - loop.start > offset + 128 * rate) {
				await player.until(position => loop.end - position <= offset + 128 * rate && position < loop.end, 8000);
			}
			const lookahead = player.h.wasm._inputLatency(), lookback = player.h.history - lookahead;
			const position = player.h.lastRender.observation.processingSourceFrame;
			if (position - loop.start < lookback) ++afterWrap;
			if (loop.end - position < lookahead + 128 * rate) ++nearEnd;
			if (loop.end - loop.start < lookahead) ++short;
			await command(player.h, 2, {loop: null});
			for (let count = 0; count < 150; ++count) {
				const {output, observation} = await player.step();
				assert.equal(observation?.status, 'playing', `quantum ${count} after the exit, ${label}`);
				assert.deepEqual([observation.validFrom, observation.validTo], [0, 128], label);
				assert.ok(energy(output) > .002, `silent quantum ${count} after the exit, ${label}`);
			}
			await player.h.flush();
			assert.deepEqual(player.h.messages.filter(message => message.type === 'need' && message.required
				&& message.renderFrame >= playing.renderFrame).map(need => need.range), [], label);
			// Nothing before the loop was ever requested.
			assert.deepEqual(player.needs.filter(need => need.range.start < Math.floor(loop.start)), [], label);
		} finally { player.h.close(); }
	}
	t.diagnostic(JSON.stringify({seed, trials, exitsWithinLookbackOfTheStart: afterWrap,
		exitsWithinLookaheadOfTheEnd: nearEnd, loopsShorterThanLookahead: short}));
	assert.ok(afterWrap >= 15, `only ${afterWrap} trials left within the lookback of the loop start`);
	assert.ok(nearEnd >= 15, `only ${nearEnd} trials left within the lookahead of the loop end`);
});
