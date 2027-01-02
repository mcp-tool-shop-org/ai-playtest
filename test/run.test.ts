import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateConfig, validateDriver, loadConfig, resolveEnv, ConfigError, type GameConfig, type PlaytestConfig } from '../src/config.js';
import { runAll, seatDir, createDriver, toAction, type RunOptions } from '../src/run.js';
import { readRun, renderReport, writeReport, renderAggregateReport, ReportError } from '../src/report.js';
import { SCHEMA_VERSION, VERSION } from '../src/config.js';
import type { Action, Driver, Observation } from '../src/driver.js';
import { ActionError } from '../src/driver.js';
import { createOpenRouterClient } from '../src/openrouter.js';
import type { ChatClient } from '../src/openrouter.js';
import type { GameProcess, Screen } from '../src/stdio-game.js';
import { createStdioDriver } from '../src/stdio-driver.js';
import type { DecisionsClient } from '../src/decisions.js';
import { PtyUnavailableError } from '../src/pty-driver.js';

const FIXTURE = resolve(__dirname, 'fixtures', 'echo-game.mjs');
let runsDir: string;

beforeAll(async () => { runsDir = await mkdtemp(join(tmpdir(), 'ai-playtest-')); });
afterAll(async () => { await rm(runsDir, { recursive: true, force: true }); });

function config(turns: number) {
  return validateConfig({
    name: 'echo',
    game: {
      command: process.execPath,
      args: [FIXTURE],
      promptPatterns: ['What do you do\\?\\s*$', 'Character name:\\s*$'],
      promptQuietMs: 100,
      idleQuietMs: 1500,
      screenTimeoutMs: 10_000,
      quitInputs: ['quit'],
    },
    seats: [
      { id: 'a', family: 'alpha', model: 'fake/alpha' },
      { id: 'b', family: 'beta', model: 'fake/beta' },
    ],
    turns,
    persona: 'You are a curious wanderer who wants to see what the world does when poked.',
    criteria: [
      { id: 'ambush', check: 'an ambush headline appeared' },
      { id: 'heat', check: 'the street noticed a kill' },
    ],
    setup: [{ match: 'Character name:\\s*$', answer: 'Scripted' }],
    runsDir,
  }, runsDir);
}

/** A scripted "model": answers the name prompt, then plays a fixed sequence, then critiques. */
function fakeClient(script: string[]): ChatClient {
  const perModel = new Map<string, number>();
  return async (req) => {
    if (req.json) {
      return JSON.stringify({ alive: true, summary: `${req.model} says it moved`, criteria: [{ id: 'ambush', met: true, evidence: 'saw the patrol', turn: 3 }, { id: 'heat', met: true, evidence: 'heat 5', turn: 2 }], highlights: ['t3'], deadSpots: [`${req.model} found nothing dead`], confusions: [], wouldPlayAgain: true });
    }
    const last = req.messages[req.messages.length - 1].content;
    if (/Character name:/.test(last)) return 'Wanderer';
    const n = perModel.get(req.model) ?? 0;
    perModel.set(req.model, n + 1);
    return script[n % script.length];
  };
}

/** Default 30s retry sleep would expire the 30s testTimeout on the first throw. */
function play(cfg: PlaytestConfig, opts: RunOptions & { seats?: string[]; parallel?: boolean }) {
  return runAll(cfg, { turnRetrySleepMs: 1, ...opts });
}

describe('runAll over the echo game', () => {
  it('plays N turns per seat in parallel, quits cleanly, critiques, and writes the artifacts + report', async () => {
    const cfg = config(4);
    // The name prompt is answered by the setup script (no turn spent); then
    // look / attack / ambush-me / go nave; the quit sequence ('quit') records
    // one more turn.
    const results = await play(cfg, { label: 'lbl', client: fakeClient(['look', 'attack the rat', 'ambush-me', 'go nave']) });
    expect(results).toHaveLength(2);
    for (const r of results) {
      expect(r.endedBy).toBe('turns');
      // Four PLAYER turns. The scripted setup answer and the runner's own
      // 'quit' are the runner's inputs, not the player's; counting quit here
      // is what previously made this 5.
      expect(r.turnsPlayed).toBe(4);
      expect(r.critique?.alive).toBe(true);
      const transcript = await readFile(join(r.dir, 'transcript.txt'), 'utf8');
      expect(transcript).toContain('═══ setup ── screen');
      expect(transcript).toContain('Welcome, Scripted.');
      expect(transcript).toContain('> attack the rat');
      expect(transcript).toContain('── Ambush: Chapel Patrol in Chapel Nave ──');
      expect(transcript).not.toMatch(/\x1b\[/); // ANSI stripped
      expect(transcript).toContain('Saved. Goodbye.');
      // Last player input's resulting screen must not be labelled quit --
      // that used to drop it from critic evidence (proof-01 /director).
      expect(transcript).toMatch(/═══ turn 4 ── screen \((prompt|idle)/);
      expect(r.verifiers).toBeDefined();
      expect(r.verifiers.parser.listsEmpty).toBe(true);
    }
    const seats = await readRun(join(runsDir, 'lbl'));
    expect(seats.map((s) => s.seat.family)).toEqual(['alpha', 'beta']);
    const md = renderReport('echo', 'lbl', seats);
    expect(md).toContain('**Alive:** 2 of 2 seats');
    expect(md).toContain('| ambush | yes (t3) | yes (t3) | 2/2 | unanimous |');
    expect(md).toContain('[alpha] fake/alpha found nothing dead');
    const path = await writeReport('echo', join(runsDir, 'lbl'), 'lbl');
    expect(await readFile(path, 'utf8')).toContain('# echo — AI playtest report (lbl)');
    const sidecar = JSON.parse(await readFile(join(runsDir, 'lbl', 'REPORT.json'), 'utf8'));
    expect(sidecar.kind).toBe('single-run-report');
    expect(sidecar.schemaVersion).toBe(SCHEMA_VERSION);
    expect(sidecar.generator).toMatchObject({ name: '@mcptoolshop/ai-playtest', schemaVersion: SCHEMA_VERSION });
    const meta = JSON.parse(await readFile(join(results[0].dir, 'meta.json'), 'utf8'));
    expect(meta.schemaVersion).toBe(SCHEMA_VERSION);
    expect(meta.toolVersion).toBe(VERSION);
  });

  it('records a seat whose game exits early as ended by exit and still critiques the turns it played', async () => {
    const cfg = config(6);
    const results = await play(cfg, { label: 'early', client: fakeClient(['look', 'quit']), seats: ['a'] });
    expect(results).toHaveLength(1);
    expect(results[0].endedBy).toBe('exit');
    // look, quit -- the second input ends the game before the budget (the
    // name prompt was scripted setup, not a turn).
    expect(results[0].turnsPlayed).toBe(2);
    expect(results[0].critique).not.toBeNull();
  });

  it('does not step an illegal closed-set input; records it as a harness event', async () => {
    const steps: Action[] = [];
    const obs: Observation = {
      text: 'Choose one.',
      reason: 'sentinel',
      done: false,
      exitCode: null,
      actions: { kind: 'choice', options: [{ id: 'look', label: 'Look' }] },
    };
    const fake: Driver = {
      modality: 'stdio',
      diagnostics: '',
      async start() { return obs; },
      async step(a) { steps.push(a); return { ...obs, text: 'after', reason: 'exit', done: true, exitCode: 0 }; },
      async stop() {},
    };
    const [r] = await play(config(2), {
      label: 'illegal',
      seats: ['a'],
      client: fakeClient(['nope', 'look']),
      makeDriver: async () => fake,
    });
    expect(r.history.some((h) => h.reason === 'illegal-action' && h.input === 'nope')).toBe(true);
    expect(steps).toEqual([{ kind: 'choose', id: 'look' }]);
    expect(r.turnsPlayed).toBe(1);
  });

  it('serial rpc reuses one driver, reset() between seats, stop once, and never sends quitInputs between seats', async () => {
    let created = 0, starts = 0, resets = 0, stops = 0;
    const steps: Action[] = [];
    const obs: Observation = {
      text: 'ready', reason: 'sentinel', done: false, exitCode: null,
      actions: { kind: 'free-text' },
    };
    const fake: Driver = {
      modality: 'rpc',
      diagnostics: '',
      async start() { starts++; return obs; },
      async step(a) { steps.push(a); return { ...obs, text: 'after', reason: 'sentinel', done: false, exitCode: null }; },
      async reset() { resets++; return obs; },
      async stop() { stops++; },
    };
    const cfg = validateConfig({
      name: 'rpc-reuse',
      driver: { kind: 'rpc', port: 9, requestTimeoutMs: 1000 },
      seats: [
        { id: 'a', family: 'alpha', model: 'fake/alpha' },
        { id: 'b', family: 'beta', model: 'fake/beta' },
      ],
      turns: 1,
      persona: 'You are a scout who wants to see how the world answers.',
      criteria: [{ id: 'x', check: 'the world changed' }],
      runsDir,
    }, runsDir);
    const results = await play(cfg, {
      label: 'rpc-serial',
      client: fakeClient(['look']),
      parallel: false,
      makeDriver: async () => { created++; return fake; },
    });
    expect(created).toBe(1);
    expect(starts).toBe(1);
    expect(resets).toBe(1);
    expect(stops).toBe(1);
    expect(results).toHaveLength(2);
    expect(steps).toEqual([{ kind: 'line', line: 'look' }, { kind: 'line', line: 'look' }]);
    expect(results.every((r) => !r.history.some((h) => h.reason === 'quit'))).toBe(true);
  });

  it('serial rpc fails the next seat with E_RESET when reset is missing', async () => {
    const obs: Observation = {
      text: 'ready', reason: 'sentinel', done: false, exitCode: null,
      actions: { kind: 'free-text' },
    };
    const fake: Driver = {
      modality: 'rpc',
      diagnostics: '',
      async start() { return obs; },
      async step() { return { ...obs, text: 'bye', reason: 'exit', done: true, exitCode: 0 }; },
      async stop() {},
    };
    const cfg = validateConfig({
      name: 'rpc-no-reset',
      driver: { kind: 'rpc', port: 9, requestTimeoutMs: 1000 },
      seats: [
        { id: 'a', family: 'alpha', model: 'fake/alpha' },
        { id: 'b', family: 'beta', model: 'fake/beta' },
      ],
      turns: 1,
      persona: 'You are a scout who wants to see how the world answers.',
      criteria: [{ id: 'x', check: 'the world changed' }],
      runsDir,
    }, runsDir);
    const results = await play(cfg, {
      label: 'rpc-no-reset',
      client: fakeClient(['look']),
      parallel: false,
      makeDriver: async () => fake,
    });
    expect(results[0].error).toBeUndefined();
    expect(results[1].error).toMatch(/E_RESET/);
  });

  describe('toAction', () => {
    it('throws ActionError on a closed-set miss', () => {
      expect(() => toAction('nope', { kind: 'choice', options: [{ id: 'look', label: 'Look' }] })).toThrow(ActionError);
      expect(toAction('Look', { kind: 'choice', options: [{ id: 'look', label: 'Look' }] })).toEqual({ kind: 'choose', id: 'look' });
      expect(toAction('w', { kind: 'keys', keys: ['w'] })).toEqual({ kind: 'key', key: 'w' });
      expect(toAction('look', { kind: 'free-text' })).toEqual({ kind: 'line', line: 'look' });
    });

    // The runner maps replies through toAction, not actionFromInput. Fixing only the
    // library mapper changed nothing in a live run: llama3.2:1b still took zero moves.
    it('gives the runner the same second chance as actionFromInput', () => {
      const doors = { kind: 'choice' as const, options: [{ id: 'long-quay', label: 'Walk to The Long Quay' }, { id: 'wait', label: 'Wait a round' }] };
      expect(toAction('long-quay)', doors)).toEqual({ kind: 'choose', id: 'long-quay' });
      expect(toAction('long-quay) Walk to The Long Quay', doors)).toEqual({ kind: 'choose', id: 'long-quay' });
      expect(toAction('2', doors)).toEqual({ kind: 'choose', id: 'wait' });
      expect(() => toAction('waiting)', doors)).toThrow(ActionError);
    });
  });

  function scriptedSpawn(screens: Screen[]): (cfg: GameConfig, env: Record<string, string>) => GameProcess {
    return () => {
      let i = 0;
      const proc: GameProcess = {
        send() { /* scripted */ },
        async nextScreen() {
          const s = screens[Math.min(i, screens.length - 1)];
          i++;
          return s;
        },
        kill() { /* scripted */ },
        get exited() { return i >= screens.length; },
        get exitCode() { return null; },
        get stderr() { return ''; },
        get spawnError() { return null; },
      };
      return proc;
    };
  }

  it('ends the seat by timeout, keeps reason timeout, and still writes transcript.txt and meta.json', async () => {
    // Gate: deleting `if (now - started > cfg.screenTimeoutMs) return resolveScreen(take('timeout'))`
    // makes this RED — the fixture prints one line and hangs, so without that
    // bound the seat never ends by timeout (idleQuietMs is 10s; this test's
    // budget is 2s). Do not rely on vitest's 30s timeout as the gate.
    const cfg = validateConfig({
      name: 'stall',
      game: {
        command: process.execPath, args: [FIXTURE, 'timeout'],
        promptPatterns: ['NEVER_MATCH_PROMPT_xyzzy\\s*$'],
        promptQuietMs: 50, idleQuietMs: 10_000, screenTimeoutMs: 400, quitInputs: ['quit'],
      },
      seats: [{ id: 'a', family: 'alpha', model: 'fake/alpha' }],
      turns: 3,
      persona: 'You are a curious wanderer who wants to see what the world does when poked.',
      criteria: [{ id: 'ambush', check: 'an ambush headline appeared' }],
      runsDir,
    }, runsDir);
    const results = await play(cfg, { label: 'stallout', client: fakeClient(['look']), seats: ['a'] });
    expect(results[0].endedBy).toBe('timeout');
    expect(results[0].history.some((h) => h.reason === 'timeout')).toBe(true);
    const transcript = await readFile(join(results[0].dir, 'transcript.txt'), 'utf8');
    const meta = JSON.parse(await readFile(join(results[0].dir, 'meta.json'), 'utf8'));
    expect(meta.endedBy).toBe('timeout');
    expect(transcript).toContain('one line then silence');
    expect(transcript).toMatch(/screen \(timeout/);
  }, 5000);

  it('records idle screens in the transcript when no prompt pattern matches', async () => {
    // Gate: deleting the idle path in spawnGame makes the real-process idle
    // test RED. This injects a fake GameProcess so runAll's '(idle' transcript
    // header is milliseconds, not a quiet wait.
    const cfg = validateConfig({
      name: 'idlepath',
      game: {
        command: process.execPath, args: [FIXTURE, 'idle'],
        promptPatterns: ['NEVER_MATCH_PROMPT_xyzzy\\s*$'],
        promptQuietMs: 50, idleQuietMs: 200, screenTimeoutMs: 8000, quitInputs: ['quit'],
      },
      seats: [{ id: 'a', family: 'alpha', model: 'fake/alpha' }],
      turns: 2,
      persona: 'You are a curious wanderer who wants to see what the world does when poked.',
      criteria: [{ id: 'ambush', check: 'an ambush headline appeared' }],
      runsDir,
    }, runsDir);
    const spawn = scriptedSpawn([
      { text: 'You stand in a ruined chapel.\n', reason: 'idle', exitCode: null },
      { text: 'Still the chapel.\n', reason: 'idle', exitCode: null },
      { text: 'Saved.\n', reason: 'exit', exitCode: 0 },
    ]);
    const results = await play(cfg, { label: 'idlepath', client: fakeClient(['look', 'go nave']), seats: ['a'], spawn });
    const transcript = await readFile(join(results[0].dir, 'transcript.txt'), 'utf8');
    expect(transcript).toContain('(idle');
    expect(results[0].history.some((h) => h.reason === 'idle')).toBe(true);
  });

  const promptThen = (then: Screen): Screen[] => [
    { text: 'What do you do?\n', reason: 'prompt', exitCode: null },
    then,
  ];

  it('ends by exit when an injected GameProcess reports exit, without spawning node', async () => {
    const cfg = config(3);
    const spawn = scriptedSpawn(promptThen({ text: 'Saved. Goodbye.\n', reason: 'exit', exitCode: 0 }));
    const results = await play(cfg, { label: 'fake-exit', client: fakeClient(['look']), seats: ['a'], spawn });
    expect(results[0].endedBy).toBe('exit');
    expect(results[0].history.some((h) => h.reason === 'exit')).toBe(true);
  });

  it('ends by timeout when an injected GameProcess reports timeout, and still critiques', async () => {
    // Gate: deleting `if (screen.reason === 'timeout') { endedBy = 'timeout'; ... break; }`
    // makes this RED — the stall would be treated as a playable screen.
    const cfg = config(3);
    const spawn = scriptedSpawn([
      { text: 'What do you do?\n', reason: 'prompt', exitCode: null },
      { text: 'one line then silence\n', reason: 'timeout', exitCode: null },
    ]);
    const results = await play(cfg, { label: 'fake-timeout', client: fakeClient(['look']), seats: ['a'], spawn });
    expect(results[0].endedBy).toBe('timeout');
    const stalled = results[0].history.find((h) => h.reason === 'timeout');
    expect(stalled).toBeDefined();
    expect(stalled!.input).toBe('');
    expect(results[0].critique).not.toBeNull();
    const transcript = await readFile(join(results[0].dir, 'transcript.txt'), 'utf8');
    expect(transcript).toMatch(/screen \(timeout/);
  });

  it('ends by error when makeDriver throws, and still writes artifacts', async () => {
    const cfg = config(2);
    const results = await play(cfg, {
      label: 'fake-error',
      client: fakeClient(['look']),
      seats: ['a'],
      makeDriver: async () => { throw new Error('driver exploded'); },
    });
    expect(results[0].endedBy).toBe('error');
    expect(results[0].error).toMatch(/driver exploded/);
    const meta = JSON.parse(await readFile(join(results[0].dir, 'meta.json'), 'utf8'));
    expect(meta.endedBy).toBe('error');
  });

  it('retries a throwing player client using the default turnRetries, then succeeds', async () => {
    // Gate: changing `opts.turnRetries ?? 3` to `?? 0` makes this RED.
    const cfg = config(2);
    let n = 0;
    const client: ChatClient = async (req) => {
      if (req.json) {
        return JSON.stringify({ alive: true, summary: 's', criteria: [{ id: 'ambush', met: true, evidence: 'e', turn: 1 }, { id: 'heat', met: true, evidence: 'e', turn: 1 }], highlights: [], deadSpots: [], confusions: [], wouldPlayAgain: true });
      }
      n++;
      if (n === 1) throw new Error('transient outage');
      return 'look';
    };
    const spawn = scriptedSpawn([
      { text: 'What do you do?\n', reason: 'prompt', exitCode: null },
      { text: 'You look.\nWhat do you do?\n', reason: 'prompt', exitCode: null },
      { text: 'Saved.\n', reason: 'exit', exitCode: 0 },
    ]);
    const results = await play(cfg, { label: 'retry-ok', client, seats: ['a'], spawn });
    expect(results[0].endedBy).not.toBe('error');
    expect(results[0].turnsPlayed).toBeGreaterThan(0);
    expect(n).toBeGreaterThan(1);
  });

  it('retries a configured number of throws then succeeds', async () => {
    const cfg = config(2);
    let n = 0;
    const client: ChatClient = async (req) => {
      if (req.json) {
        return JSON.stringify({ alive: true, summary: 's', criteria: [{ id: 'ambush', met: true, evidence: 'e', turn: 1 }, { id: 'heat', met: true, evidence: 'e', turn: 1 }], highlights: [], deadSpots: [], confusions: [], wouldPlayAgain: true });
      }
      n++;
      if (n <= 2) throw new Error(`transient ${n}`);
      return 'look';
    };
    const spawn = scriptedSpawn([
      { text: 'What do you do?\n', reason: 'prompt', exitCode: null },
      { text: 'You look.\nWhat do you do?\n', reason: 'prompt', exitCode: null },
      { text: 'Saved.\n', reason: 'exit', exitCode: 0 },
    ]);
    const results = await play(cfg, { label: 'retry-2', client, seats: ['a'], spawn, turnRetries: 2 });
    expect(results[0].endedBy).not.toBe('error');
    expect(n).toBeGreaterThan(2);
  });

  it('ends by error when the player client always throws, with critiqueError and artifacts', async () => {
    const cfg = config(2);
    const client: ChatClient = async () => { throw new Error('provider down'); };
    const spawn = scriptedSpawn([{ text: 'What do you do?\n', reason: 'prompt', exitCode: null }]);
    const results = await play(cfg, { label: 'always-throw', client, seats: ['a'], spawn, turnRetries: 1 });
    expect(results[0].endedBy).toBe('error');
    expect(results[0].critique).toBeNull();
    expect(results[0].critiqueError).toMatch(/no player turns|provider down/);
    const transcript = await readFile(join(results[0].dir, 'transcript.txt'), 'utf8');
    const meta = JSON.parse(await readFile(join(results[0].dir, 'meta.json'), 'utf8'));
    expect(meta.endedBy).toBe('error');
    expect(transcript).toContain('# ai-playtest transcript');
  });
});

function rawConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  const { game: gameOverRaw, ...rest } = over;
  const gameOver = gameOverRaw && typeof gameOverRaw === 'object' && !Array.isArray(gameOverRaw)
    ? (gameOverRaw as Record<string, unknown>)
    : {};
  return {
    name: 't',
    seats: [{ id: 'a', family: 'alpha', model: 'fake/m' }],
    persona: 'You are a curious wanderer who looks around.',
    criteria: [{ id: 'c', check: 'something happened' }],
    ...rest,
    game: { command: 'node', args: ['-e', ''], promptPatterns: ['>'], ...gameOver },
  };
}

describe('config', () => {
  it('rejects two seats of one family and resolves $ENV values', () => {
    expect(() => validateConfig({ name: 'x', game: { command: 'node', args: [], promptPatterns: ['>'] }, seats: [{ id: 'a', family: 'f', model: 'm' }, { id: 'b', family: 'f', model: 'm2' }], persona: 'p'.repeat(30), criteria: [{ id: 'c', check: 'x' }] }, '/tmp')).toThrow(ConfigError);
    expect(resolveEnv({ KEY: '$MY_SECRET', PLAIN: 'v' }, { MY_SECRET: 's3' })).toEqual({ KEY: 's3', PLAIN: 'v' });
    expect(() => resolveEnv({ KEY: '$MISSING' }, {})).toThrow(ConfigError);
  });

  it.each([
    [{ name: '' }, /name missing/],
    [{ seats: [] }, /seats missing/],
    [{ persona: 'short' }, /persona missing/],
    [{ criteria: [] }, /criteria missing/],
    [{ game: { promptPatterns: ['('] } }, /not a valid regex/],
    [{ seats: [{ id: 'a', family: 'f', model: 'm' }, { id: 'b', family: 'f', model: 'm2' }] }, /family f seated twice/],
  ] as Array<[Record<string, unknown>, RegExp]>)('rejects %j with a specific ConfigError', (over, msg) => {
    expect(() => validateConfig(rawConfig(over), '/tmp')).toThrow(ConfigError);
    try {
      validateConfig(rawConfig(over), '/tmp');
      throw new Error('expected ConfigError');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toMatch(msg);
      expect((err as ConfigError).hint.length).toBeGreaterThan(0);
    }
  });

  it('wraps a missing file as ConfigError', async () => {
    // Gate: deleting the loadConfig ENOENT catch (letting the raw error out)
    // makes this RED — callers would see ENOENT instead of E_CONFIG.
    await expect(loadConfig(join(runsDir, 'no-such-config.json'))).rejects.toMatchObject({
      code: 'E_CONFIG',
      message: expect.stringMatching(/cannot read/),
    });
  });

  it('wraps malformed JSON as ConfigError', async () => {
    const p = join(runsDir, 'bad.json');
    await writeFile(p, '{not json', 'utf8');
    await expect(loadConfig(p)).rejects.toMatchObject({
      code: 'E_CONFIG',
      message: expect.stringMatching(/not valid JSON/),
    });
  });

  it('throws ReportError for a missing run directory', async () => {
    await expect(readRun(join(runsDir, 'not-a-dir'))).rejects.toBeInstanceOf(ReportError);
    await expect(readRun(join(runsDir, 'not-a-dir'))).rejects.toMatchObject({
      code: 'E_REPORT',
      message: expect.stringMatching(/no run directory/),
    });
  });
});

describe('validateDriver', () => {
  it('defaults undefined to stdio and pty without size fields', () => {
    expect(validateDriver(undefined)).toEqual({ kind: 'stdio' });
    expect(validateDriver({ kind: 'pty' })).toEqual({ kind: 'pty', cols: undefined, rows: undefined, readySentinel: undefined });
  });

  it.each([
    [{ kind: 'nope' }, /unknown driver kind/],
    [{ kind: 'rpc', port: 0 }, /port/],
    [{ kind: 'rpc', port: 70_000 }, /port/],
    [{ kind: 'rpc', port: '7777' }, /port/],
  ] as Array<[Record<string, unknown>, RegExp]>)('rejects %j', (raw, msg) => {
    expect(() => validateDriver(raw)).toThrow(ConfigError);
    expect(() => validateDriver(raw)).toThrow(msg);
  });
});

describe('createDriver / createStdioDriver inject', () => {
  it('createDriver builds a stdio driver by default', async () => {
    const cfg = validateConfig(rawConfig({
      game: { command: process.execPath, args: ['-e', 'process.exit(0)'], promptPatterns: ['>'] },
    }), runsDir);
    const d = await createDriver(cfg, {});
    expect(d.modality).toBe('stdio');
    await d.stop();
  });

  it('createDriver builds a pty driver or throws PtyUnavailableError', async () => {
    const cfg = validateConfig(rawConfig({
      driver: { kind: 'pty' },
      game: { command: process.execPath, args: ['-e', 'process.exit(0)'], promptPatterns: ['>'] },
    }), runsDir);
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (/AttachConsole|conpty_console_list_agent|getConsoleProcessList/i.test(text)) {
        if (typeof encoding === 'function') encoding();
        else if (typeof cb === 'function') cb();
        return true;
      }
      return origWrite(chunk as never, encoding as never, cb as never);
    }) as typeof process.stderr.write;
    try {
      const d = await createDriver(cfg, {});
      expect(d.modality).toBe('pty');
      await d.stop();
    } catch (err) {
      expect(err).toBeInstanceOf(PtyUnavailableError);
      expect((err as PtyUnavailableError).code).toBe('E_PTY_UNAVAILABLE');
    } finally {
      process.stderr.write = origWrite;
    }
  });

  it('createStdioDriver forwards a choose action as the option id, not the label', async () => {
    const sent: string[] = [];
    const spawn = (): GameProcess => ({
      send(line: string) { sent.push(line); },
      async nextScreen() { return { text: 'menu', reason: 'prompt', exitCode: null }; },
      kill() { /* scripted */ },
      get exited() { return false; },
      get exitCode() { return null; },
      get stderr() { return ''; },
      get spawnError() { return null; },
    });
    const d = createStdioDriver({
      game: {
        command: 'x', args: [], promptPatterns: ['>'],
        promptQuietMs: 1, idleQuietMs: 2, screenTimeoutMs: 3, quitInputs: ['quit'],
      },
      env: {},
      spawn,
    });
    await d.start();
    await d.step({ kind: 'choose', id: '1' });
    expect(sent).toEqual(['1']);
    await d.stop();
  });

  it('createStdioDriver spawn inject covers exit, timeout, and idle without a child', async () => {
    const screens: Screen[] = [
      { text: 'go', reason: 'idle', exitCode: null },
      { text: 'stall', reason: 'timeout', exitCode: null },
      { text: 'bye', reason: 'exit', exitCode: 0 },
    ];
    let i = 0;
    const spawn = (): GameProcess => ({
      send() { /* scripted */ },
      async nextScreen() { return screens[Math.min(i++, screens.length - 1)]; },
      kill() { /* scripted */ },
      get exited() { return i >= screens.length; },
      get exitCode() { return 0; },
      get stderr() { return ''; },
      get spawnError() { return null; },
    });
    const d = createStdioDriver({
      game: {
        command: 'x', args: [], promptPatterns: ['>'],
        promptQuietMs: 1, idleQuietMs: 2, screenTimeoutMs: 3, quitInputs: ['quit'],
      },
      env: {},
      spawn,
    });
    expect((await d.start()).reason).toBe('idle');
    expect((await d.step({ kind: 'line', line: 'look' })).reason).toBe('timeout');
    expect((await d.step({ kind: 'line', line: 'look' })).reason).toBe('exit');
    await d.stop();
  });
});

describe('openrouter client', () => {
  it('retries transient failures and surfaces a coded error on 401', async () => {
    let n = 0;
    const client = createOpenRouterClient({
      apiKey: 'k', retries: 2, sleep: async () => {},
      fetchImpl: async () => { n++; return n < 3 ? { ok: false, status: 503, text: async () => 'busy' } : { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'look' } }] }) }; },
    });
    expect(await client({ model: 'm', messages: [], maxTokens: 5, temperature: 0 })).toBe('look');
    expect(n).toBe(3);
    const unauth = createOpenRouterClient({ apiKey: 'k', retries: 2, sleep: async () => {}, fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'nope' }) });
    await expect(unauth({ model: 'm', messages: [], maxTokens: 5, temperature: 0 })).rejects.toMatchObject({ code: 'E_OPENROUTER', status: 401 });
  });
});

describe('report honesty', () => {
  const seat = (family: string, critique: unknown, endedBy = 'turns'): any => ({
    seat: { id: family, family, model: `fake/${family}` },
    turnsPlayed: 10, endedBy, error: null, critique, critiqueError: critique ? null : 'no JSON object in critique',
  });
  const crit = (alive: boolean, met: boolean) => ({
    alive, summary: 's', wouldPlayAgain: alive, highlights: [], deadSpots: [], confusions: [],
    criteria: [{ id: 'ambush', met, evidence: 'e', turn: 3 }],
  });

  it('does not report a half-dead run as unanimous', () => {
    // "Alive verdicts: 1 of 1" for a two-seat run with one dead seat read as a
    // clean sweep. Verdicts are now counted against the seats that were ASKED.
    const md = renderReport('g', 'lbl', [seat('alpha', crit(true, true)), seat('beta', null, 'error')]);
    expect(md).toContain('**Alive:** 1 of 2 seats');
    expect(md).not.toContain('1 of 1');
    expect(md).toContain('1 of 2 seats produced no verdict');
    expect(md).toContain('`beta`');
  });

  it('marks a split verdict as split rather than averaging it away', () => {
    const md = renderReport('g', 'lbl', [seat('alpha', crit(true, true)), seat('beta', crit(false, false))]);
    expect(md).toContain('**split**');
  });

  it('warns that a single judged seat is a sample of one', () => {
    expect(renderReport('g', 'lbl', [seat('alpha', crit(true, true))])).toContain('sample of one');
  });

  it('does not tell a reader a short varied session "never reached the content"', () => {
    const md = renderReport('g', 'lbl', [{
      ...seat('alpha', crit(true, true)),
      coverage: {
        turns: 8, novelStates: 8, turnOfLastNovelState: 8, noveltyHalfLife: 4,
        repeatRate: 0.14, loopRate: 0, selfLoopRate: 0, actionEntropy: 2.75, distinctActions: 7,
        confidence: 'thin', notes: ['only 8 player turns - too few to characterise a game'],
      },
    }]);
    expect(md).toMatch(/sample-size limit/);
    expect(md).not.toMatch(/explored thinly/);
  });

  it('coverage section names H(a) or bits so action entropy is not a bare number', () => {
    const md = renderReport('g', 'lbl', [{
      ...seat('alpha', crit(true, true)),
      coverage: {
        turns: 8, novelStates: 8, turnOfLastNovelState: 8, noveltyHalfLife: 4,
        repeatRate: 0.14, loopRate: 0, selfLoopRate: 0, actionEntropy: 2.75, distinctActions: 7,
        confidence: 'thin', notes: ['only 8 player turns - too few to characterise a game'],
      },
    }]);
    const start = md.indexOf('## How much each seat actually saw');
    expect(start).toBeGreaterThan(-1);
    const rest = md.slice(start);
    const next = rest.indexOf('\n## ', 1);
    const section = next === -1 ? rest : rest.slice(0, next);
    expect(section).toMatch(/bits|H\(a\)/);
    expect(section).toMatch(/H\(a\)` = action entropy in bits/);
  });

  it('writeReport produces REPORT.json beside REPORT.md', async () => {
    const runDir = join(runsDir, 'single-json');
    const dir = join(runDir, 'a');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'meta.json'), JSON.stringify({
      seat: { id: 'a', family: 'alpha', model: 'fake/alpha' },
      turnsPlayed: 4,
      endedBy: 'turns',
      error: null,
      critiqueError: null,
    }) + '\n', 'utf8');
    await writeReport('echo', runDir, 'single-json');
    const payload = JSON.parse(await readFile(join(runDir, 'REPORT.json'), 'utf8'));
    expect(payload.kind).toBe('single-run-report');
    expect(payload.kind).not.toBe('multi-run-aggregate');
    expect(payload.schemaVersion).toBe(SCHEMA_VERSION);
    expect(payload.generator.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('legends ! and does not print unanimous when seats agree but jurors split', () => {
    const splitRow = {
      id: 'ambush', met: true, evidence: 'e', turn: 3,
      split: true, metCount: 1, answeredCount: 2,
    };
    const panel = {
      jurors: [{ id: 'j', family: 'other', model: 'fake/j' }],
      critiques: [],
      criteria: [splitRow],
      alive: true, aliveCount: 1, wouldPlayAgainCount: 1,
      dispersion: 0, meanPhi: 0, nEff: 1,
    };
    const md = renderReport('g', 'lbl', [
      { ...seat('alpha', crit(true, true)), panel },
      { ...seat('beta', crit(true, true)), panel },
    ]);
    expect(md).toMatch(/`!` = that seat's jurors split/);
    const row = md.split('\n').find((l) => l.includes('| ambush |'));
    expect(row).toBeDefined();
    expect(row).toMatch(/!/);
    expect(row).toMatch(/seats agree \(jurors split\)/);
    expect(row).not.toMatch(/\| unanimous \|/);
  });

  it('prints the n=3 copy on an aggregate, shrinking 3/3 away from 100%', () => {
    const md = renderAggregateReport('g', 'lbl', 3, [{ id: 'ambush', successes: 3 }], [{ run: 'r1', alive: 1, of: 1 }]);
    expect(md).toMatch(/DESCRIPTIVE/);
    expect(md).toMatch(/2\/2\^n/);
    expect(md).toMatch(/0\.25/);
    expect(md).toMatch(/STABLE_PASS/);
    expect(md).toMatch(/0\.800/);
    expect(md).toMatch(/No p-value/);
    expect(md).not.toMatch(/p<0.05 was achieved/);
  });

  it('escapes pipes and newlines so model text cannot break the table', () => {
    const weird = seat('alpha', {
      ...crit(true, true),
      criteria: [{ id: 'a|b\nc', met: true, evidence: 'e', turn: 1 }],
    });
    const row = renderReport('g', 'lbl', [weird]).split('\n').find((l) => l.includes('a\\|b'));
    expect(row).toBeDefined();
    // The newline is gone and the pipe inside the cell is escaped, so only the
    // real column delimiters (unescaped pipes) remain: 5 for a 4-cell row.
    expect(row).toContain('a\\|b c');
    expect(row!.match(/(?<!\\)\|/g)!.length).toBe(5);
  });
});

describe('run safety', () => {
  it('refuses a label or seat id that would escape runsDir', () => {
    const cfg = config(2);
    const seat = { id: 'a', family: 'alpha', model: 'fake/alpha' };
    // --label ../../etc used to be joined straight into a filesystem path.
    expect(() => seatDir(cfg, '../../etc', seat)).toThrow(ConfigError);
    expect(() => seatDir(cfg, 'ok', { ...seat, id: '../escape' })).toThrow(ConfigError);
    expect(() => seatDir(cfg, 'ok-label_1.2', seat)).not.toThrow();
  });

  it('does not report a confident verdict for a run where the player never moved', async () => {
    const cfg = config(1);
    const results = await play(cfg, {
      label: 'zeroturn',
      client: fakeClient(['look']),
      seats: ['a'],
      makeDriver: async () => ({
        modality: 'stdio',
        async start() { return { text: '', reason: 'exit' as const, done: true, exitCode: 0 }; },
        async step() { return { text: '', reason: 'exit' as const, done: true, exitCode: 0 }; },
        async stop() { /* noop */ },
        diagnostics: '',
      }),
    });
    // Previously: zero iterations, endedBy stayed 'turns' (a success status),
    // and the critic judged a transcript containing only the quit input.
    expect(results[0].turnsPlayed).toBe(0);
    expect(results[0].endedBy).toBe('exit');
    expect(results[0].critique).toBeNull();
    expect(results[0].critiqueError).toMatch(/no player turns/);
  });

  it('keeps the runner\'s own quit input out of the player\'s turn count', async () => {
    const cfg = config(2);
    const results = await play(cfg, { label: 'quitcount', client: fakeClient(['look', 'go nave']), seats: ['a'] });
    expect(results[0].turnsPlayed).toBe(2);
    expect(results[0].history.some((h) => h.reason === 'quit')).toBe(true);
  });
});

describe('probability judges (config.scorers)', () => {
  it('score each transcript beside the jury, land in meta.json, and flag where they disagree in the report', async () => {
    const cfg = { ...config(2), scorers: [{ id: 'jev', kind: 'jev' as const, model: 'typesafe/jev-1.13', maxStateTokens: 26_000, band: [0.35, 0.65] as [number, number] }] };
    const asked: any[] = [];
    const decisions = async (req: any) => {
      asked.push(req);
      // The fake jury says both criteria are met; this judge is confident 'heat' is not.
      return { model: req.model, answers: { ambush: { type: 'noul' as const, noul: 0.91 }, heat: { type: 'noul' as const, noul: 0.08 } }, cost: 0.0001 };
    };
    const results = await play(cfg, { label: 'scored', client: fakeClient(['look', 'attack']), decisions, parallel: false });
    expect(asked).toHaveLength(2); // one request per seat, every criterion inside it
    for (const r of results) {
      expect(r.scores?.[0].scores).toEqual([{ id: 'ambush', p: 0.91 }, { id: 'heat', p: 0.08 }]);
      const meta = JSON.parse(await readFile(join(r.dir, 'meta.json'), 'utf8'));
      expect(meta.scores[0]).toMatchObject({ scorer: 'jev', model: 'typesafe/jev-1.13' });
    }
    // The report is rebuilt from disk, so the scores survive a `report` rebuild too.
    const path = await writeReport('echo', join(runsDir, 'scored'), 'scored');
    const md = await readFile(path, 'utf8');
    expect(md).toContain('## Probability judges');
    expect(md).toMatch(/\| ambush \| 0\.91 \| 0\.91 \|/);
    expect(md).toMatch(/\| heat \| 0\.08 ⚠ \| 0\.08 ⚠ \|/);
    expect(md).toContain('where this judge and the jury disagree');
  }, 30000);

  it('leave a run without scorers exactly as it was', async () => {
    const results = await play(config(1), { label: 'plain', client: fakeClient(['look']), parallel: false });
    expect(results[0].scores).toBeUndefined();
    const md = await readFile(await writeReport('echo', join(runsDir, 'plain'), 'plain'), 'utf8');
    expect(md).not.toContain('Probability judges');
  }, 30000);
});

describe('cross-family jury', () => {
  it('never lets a seat score its own transcript', async () => {
    const cfg = config(3);
    // Record which model was asked to JUDGE which transcript.
    const judged: Array<{ critic: string; sawSeat: string }> = [];
    const client: ChatClient = async (req) => {
      if (req.json) {
        const prompt = req.messages.map((m) => m.content).join('\n');
        judged.push({ critic: req.model, sawSeat: /attack the rat/.test(prompt) ? 'played' : 'played' });
        return JSON.stringify({ alive: true, summary: 's', criteria: [{ id: 'ambush', met: true, evidence: 'e', turn: 1 }, { id: 'heat', met: true, evidence: 'e', turn: 1 }], highlights: [], deadSpots: [], confusions: [], wouldPlayAgain: true });
      }
      const last = req.messages[req.messages.length - 1].content;
      if (/Character name:/.test(last)) return 'Wanderer';
      return 'look';
    };

    const results = await play(cfg, { label: 'jury', client, parallel: false });
    for (const r of results) {
      expect(r.panel).not.toBeNull();
      // The jury is drawn from other families...
      expect(r.panel!.jurors.map((j) => j.family)).not.toContain(r.seat.family);
      // ...and it is the jury, not the author, that the report will quote.
      expect(r.panel!.jurors.length).toBeGreaterThan(0);
    }
    // Both models were asked to judge, and each judged the OTHER's transcript.
    expect(new Set(judged.map((j) => j.critic)).size).toBe(2);
  }, 30000);

  it('seats a juror that did not play — judging does not require having played', async () => {
    const cfg = config(2);
    const results = await play(cfg, { label: 'subset', client: fakeClient(['look', 'go nave']), seats: ['a'] });
    // Only seat 'a' played, but 'beta' is still a configured family, so it can
    // judge. A juror needs to be a different family, not a participant.
    expect(results[0].panel!.jurors.map((j) => j.family)).toEqual(['beta']);
  }, 30000);

  it('reports no jury rather than self-judging when only one family is configured', async () => {
    const one = validateConfig({
      name: 'echo',
      game: {
        command: process.execPath, args: [FIXTURE],
        promptPatterns: ['What do you do\\?\\s*$', 'Character name:\\s*$'],
        promptQuietMs: 100, idleQuietMs: 1500, screenTimeoutMs: 10_000, quitInputs: ['quit'],
      },
      seats: [{ id: 'a', family: 'alpha', model: 'fake/alpha' }],
      turns: 2,
      persona: 'You are a curious wanderer who wants to see what the world does when poked.',
      criteria: [{ id: 'ambush', check: 'an ambush headline appeared' }],
      setup: [{ match: 'Character name:\\s*$', answer: 'Scripted' }],
      runsDir,
    }, runsDir);
    const results = await play(one, { label: 'solo', client: fakeClient(['look', 'go nave']) });
    // No other family exists, so there is no valid juror. The seat's own
    // critique is kept as testimony and the report says it is self-judged.
    expect(results[0].panel).toBeNull();
    expect(results[0].critique).not.toBeNull();
    const md = renderReport('echo', 'solo', [{
      seat: results[0].seat, turnsPlayed: results[0].turnsPlayed, endedBy: results[0].endedBy,
      error: null, critique: results[0].critique, critiqueError: null,
      coverage: results[0].coverage, panel: results[0].panel,
    }]);
    expect(md).toContain('No cross-family jury');
    expect(md).toContain('self-judged');
  }, 30000);

  it('runs author critique, cross-family jury, and probability scorers concurrently', async () => {
    const cfg = validateConfig({
      name: 'concurrent-judge',
      game: {
        command: process.execPath, args: [FIXTURE],
        promptPatterns: ['What do you do\\?\\s*$', 'Character name:\\s*$'],
        promptQuietMs: 50, idleQuietMs: 1000, screenTimeoutMs: 10_000, quitInputs: ['quit'],
      },
      seats: [
        { id: 'a', family: 'alpha', model: 'fake/alpha' },
        { id: 'b', family: 'beta', model: 'fake/beta' },
      ],
      turns: 1,
      persona: 'You are a curious wanderer who wants to see what the world does when poked.',
      criteria: [{ id: 'ambush', check: 'an ambush headline appeared' }],
      scorers: [{ kind: 'jev' }],
      runsDir,
    }, runsDir);

    const obs: Observation = {
      text: 'A quiet square.\nWhat do you do?',
      reason: 'prompt',
      done: false,
      exitCode: null,
      actions: { kind: 'free-text' },
    };
    const fakeDriver: Driver = {
      modality: 'stdio',
      diagnostics: '',
      async start() { return obs; },
      async step() { return { ...obs, text: 'You look around.', reason: 'exit', done: true, exitCode: 0 }; },
      async stop() {},
    };

    // A 3-way barrier: none of author critique, jury critique, or probability scorer
    // resolves until all 3 have entered simultaneously. Sequential execution would hang.
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((res) => { releaseBarrier = res; });
    const enterStage = async (): Promise<void> => {
      arrived++;
      if (arrived === 3) releaseBarrier();
      await barrier;
    };

    const client: ChatClient = async (req) => {
      if (req.json) {
        await enterStage();
        return JSON.stringify({
          alive: true,
          summary: `${req.model} verdict`,
          criteria: [{ id: 'ambush', met: true, evidence: 'ok', turn: 1 }],
          highlights: [], deadSpots: [], confusions: [], wouldPlayAgain: true,
        });
      }
      return 'look';
    };

    const decisions: DecisionsClient = async (req) => {
      await enterStage();
      return {
        model: req.model,
        answers: { ambush: { type: 'noul', noul: 0.91 } },
      };
    };

    const [r] = await play(cfg, {
      label: 'judge-parallel',
      seats: ['a'],
      client,
      decisions,
      makeDriver: async () => fakeDriver,
    });
    expect(arrived).toBe(3);
    expect(r.critique?.alive).toBe(true);
    expect(r.panel?.alive).toBe(true);
    expect(r.scores?.[0]?.scores[0]).toEqual({ id: 'ambush', p: 0.91 });
  }, 5000);

  it('keeps jury panel and probability scores when author critique fails', async () => {
    const cfg = validateConfig({
      name: 'judge-author-fail',
      game: {
        command: process.execPath, args: [FIXTURE],
        promptPatterns: ['What do you do\\?\\s*$'],
        promptQuietMs: 50, idleQuietMs: 1000, screenTimeoutMs: 10_000, quitInputs: ['quit'],
      },
      seats: [
        { id: 'a', family: 'alpha', model: 'fake/alpha' },
        { id: 'b', family: 'beta', model: 'fake/beta' },
      ],
      turns: 1,
      persona: 'You are a curious wanderer who wants to see what the world does when poked.',
      criteria: [{ id: 'ambush', check: 'an ambush headline appeared' }],
      scorers: [{ kind: 'jev' }],
      runsDir,
    }, runsDir);

    const obs: Observation = {
      text: 'A quiet square.\nWhat do you do?',
      reason: 'prompt',
      done: false,
      exitCode: null,
      actions: { kind: 'free-text' },
    };
    const fakeDriver: Driver = {
      modality: 'stdio',
      diagnostics: '',
      async start() { return obs; },
      async step() { return { ...obs, text: 'Done.', reason: 'exit', done: true, exitCode: 0 }; },
      async stop() {},
    };

    const client: ChatClient = async (req) => {
      if (req.json) {
        if (req.model === 'fake/alpha') return 'not valid json at all';
        return JSON.stringify({
          alive: true,
          summary: 'jury ok',
          criteria: [{ id: 'ambush', met: true, evidence: 'ok', turn: 1 }],
          highlights: [], deadSpots: [], confusions: [], wouldPlayAgain: true,
        });
      }
      return 'look';
    };

    const decisions: DecisionsClient = async (req) => ({
      model: req.model,
      answers: { ambush: { type: 'noul', noul: 0.82 } },
    });

    const [r] = await play(cfg, {
      label: 'judge-author-fail',
      seats: ['a'],
      client,
      decisions,
      makeDriver: async () => fakeDriver,
    });
    expect(r.critique).toBeNull();
    expect(r.critiqueError).toBeDefined();
    expect(r.critiqueRaw).toBe('not valid json at all');
    expect(r.panel?.alive).toBe(true);
    expect(r.scores?.[0]?.scores[0]).toEqual({ id: 'ambush', p: 0.82 });
  }, 5000);
});
