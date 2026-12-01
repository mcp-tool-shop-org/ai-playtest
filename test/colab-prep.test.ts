import { describe, it, expect, afterEach, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadSeatsFile, validateConfig, ConfigError, type PlaytestConfig } from '../src/config.js';
import { loadResumedSeat, runAll, type SeatResult } from '../src/run.js';
import { createProgressWriter, main } from '../src/cli.js';
import type { ChatClient } from '../src/openrouter.js';
import type { Driver } from '../src/driver.js';

const execFileAsync = promisify(execFile);
const FIXTURE_GAME = resolve('test/fixtures/echo-game.mjs');
const BUILT_CLI = resolve('dist/cli.js');

const temps: string[] = [];
const servers: Server[] = [];

function makeTemp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((r) => s.close(() => r()));
  }
  for (const d of temps.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function makeConfig(runsDir: string, overrides: Record<string, unknown> = {}): PlaytestConfig {
  return validateConfig({
    name: 'colab-prep test',
    game: {
      command: process.execPath,
      args: [FIXTURE_GAME],
      promptPatterns: ['What do you do\\?\\s*$', 'Character name:\\s*$'],
      promptQuietMs: 50,
      idleQuietMs: 500,
      screenTimeoutMs: 10_000,
      quitInputs: ['quit'],
    },
    setup: [{ match: 'Character name:\\s*$', answer: 'Ada' }],
    seats: [
      { id: 'qwen', family: 'qwen', model: 'qwen3:14b', provider: 'ollama' },
      { id: 'mistral', family: 'mistral', model: 'mistral-nemo:12b', provider: 'ollama' },
    ],
    turns: 2,
    persona: 'You are a careful adventurer exploring a small ruined chapel. Try concrete actions.',
    criteria: [
      { id: 'reacts', check: 'The game responds to the player input.' },
    ],
    runsDir,
    ...overrides,
  }, runsDir);
}

const VALID_CRITIQUE = JSON.stringify({
  alive: true,
  summary: 'World responds clearly.',
  criteria: [{ id: 'reacts', met: true, evidence: 'Turn 1 responded.' }],
  highlights: ['Clear prompt'],
  deadSpots: [],
  confusions: [],
  wouldPlayAgain: true,
});

function scriptedClient(): { client: ChatClient; calls: number } {
  const box = { calls: 0 };
  const client: ChatClient = async (req) => {
    box.calls += 1;
    if (req.json) return VALID_CRITIQUE;
    return 'look';
  };
  return {
    get calls() { return box.calls; },
    client,
  };
}

describe('loadSeatsFile', () => {
  it('loads a bare array or { seats } object and validates family uniqueness & local-only Ollama tags', async () => {
    const dir = makeTemp('playtest-seats-');
    const arrPath = join(dir, 'arr.json');
    const objPath = join(dir, 'obj.json');
    const badJson = join(dir, 'bad.json');
    const cloudPath = join(dir, 'cloud.json');

    writeFileSync(arrPath, JSON.stringify([
      { id: 'qwen', family: 'qwen', model: 'qwen3:14b', provider: 'ollama' },
      { id: 'gemma', family: 'google', model: 'gemma3:12b', provider: 'ollama' },
    ]), 'utf8');
    writeFileSync(objPath, JSON.stringify({
      seats: [{ id: 'mistral', family: 'mistral', model: 'mistral-small:24b', provider: 'ollama' }],
    }), 'utf8');
    writeFileSync(badJson, '{not-json', 'utf8');
    writeFileSync(cloudPath, JSON.stringify([
      { id: 'bad', family: 'qwen', model: 'qwen3:32b-cloud', provider: 'ollama' },
    ]), 'utf8');

    const a = await loadSeatsFile(arrPath);
    expect(a).toHaveLength(2);
    expect(a[0].provider).toBe('ollama');

    const b = await loadSeatsFile(objPath);
    expect(b).toHaveLength(1);
    expect(b[0].id).toBe('mistral');

    await expect(loadSeatsFile(join(dir, 'missing.json'))).rejects.toThrow(ConfigError);
    await expect(loadSeatsFile(badJson)).rejects.toThrow(ConfigError);
    await expect(loadSeatsFile(cloudPath)).rejects.toThrow(ConfigError);
  });
});

describe('createProgressWriter', () => {
  it('no-ops when dir is undefined and writes sequential step_NNNNNN.json files when set', () => {
    const noop = createProgressWriter(undefined);
    expect(() => noop('start', { label: 'x' })).not.toThrow();

    const dir = join(makeTemp('playtest-prog-'), 'nested', 'progress');
    const tick = createProgressWriter(dir);
    tick('start', { label: 'run1' });
    tick('turn', { label: 'run1', seat: 'qwen', turn: 1 });
    const files = readdirSync(dir).sort();
    expect(files).toEqual(['step_000000.json', 'step_000001.json']);
    const first = JSON.parse(readFileSync(join(dir, files[0]), 'utf8')) as { seq: number; event: string; label: string };
    expect(first.seq).toBe(0);
    expect(first.event).toBe('start');
    expect(first.label).toBe('run1');
  });
});

describe('resume support (loadResumedSeat + runAll --resume)', () => {
  it('skips completed seats with matching model on resume and re-runs changed/errored/degraded seats', async () => {
    const runsDir = makeTemp('playtest-resume-');
    const cfg = makeConfig(runsDir);
    const first = scriptedClient();

    const r1 = await runAll(cfg, { label: 'smoke', client: first.client, parallel: false });
    expect(r1).toHaveLength(2);
    expect(first.calls).toBeGreaterThan(0);

    // Second run with resume=true should make zero model calls and mark both resumed.
    const second = scriptedClient();
    const doneEvents: SeatResult[] = [];
    const r2 = await runAll(cfg, {
      label: 'smoke',
      client: second.client,
      parallel: false,
      resume: true,
      onSeatDone: (r) => doneEvents.push(r),
    });
    expect(second.calls).toBe(0);
    expect(r2.map((r) => r.seat.id)).toEqual(['qwen', 'mistral']);
    expect(r2.every((r) => r.resumed === true)).toBe(true);
    expect(doneEvents).toHaveLength(2);

    // Model change on mistral -> qwen resumes, mistral re-runs.
    const changedCfg = makeConfig(runsDir, {
      seats: [
        { id: 'qwen', family: 'qwen', model: 'qwen3:14b', provider: 'ollama' },
        { id: 'mistral', family: 'mistral', model: 'mistral-small:24b', provider: 'ollama' },
      ],
    });
    const third = scriptedClient();
    const r3 = await runAll(changedCfg, { label: 'smoke', client: third.client, parallel: false, resume: true });
    expect(r3[0].resumed).toBe(true);
    expect(r3[1].resumed).toBeUndefined();
    expect(third.calls).toBeGreaterThan(0);

    // Degraded empty panel or endedBy=error refuses resume.
    const qwenMetaPath = join(runsDir, 'smoke', 'qwen', 'meta.json');
    const meta = JSON.parse(readFileSync(qwenMetaPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(qwenMetaPath, JSON.stringify({ ...meta, panel: { jurors: [], alive: false, degraded: 'all failed', critiques: [] } }), 'utf8');
    expect(await loadResumedSeat(changedCfg, 'smoke', changedCfg.seats[0])).toBeNull();

    writeFileSync(qwenMetaPath, JSON.stringify({ ...meta, endedBy: 'error' }), 'utf8');
    expect(await loadResumedSeat(changedCfg, 'smoke', changedCfg.seats[0])).toBeNull();

    writeFileSync(qwenMetaPath, '{corrupt', 'utf8');
    expect(await loadResumedSeat(changedCfg, 'smoke', changedCfg.seats[0])).toBeNull();
  });

  it('does not start a serial rpc driver when all seats are already resumed', async () => {
    const runsDir = makeTemp('playtest-rpc-resume-');
    const cfg = makeConfig(runsDir, {
      driver: { kind: 'rpc', port: 7799 },
      game: { command: '', args: [] },
    });
    const fakeDriver = (): Driver => ({
      modality: 'rpc',
      diagnostics: '',
      async start() { return { text: 'Hallway. What do you do?', reason: 'prompt', ms: 1, done: false, exitCode: null }; },
      async step() { return { text: 'Still hallway.', reason: 'prompt', ms: 1, done: false, exitCode: null }; },
      async reset() { return { text: 'Hallway. What do you do?', reason: 'prompt', ms: 1, done: false, exitCode: null }; },
      async stop() {},
    });

    let driverCreations = 0;
    const c1 = scriptedClient();
    await runAll(cfg, {
      label: 'rpc1',
      client: c1.client,
      parallel: false,
      makeDriver: async () => { driverCreations += 1; return fakeDriver(); },
    });
    expect(driverCreations).toBe(1);

    const c2 = scriptedClient();
    const r2 = await runAll(cfg, {
      label: 'rpc1',
      client: c2.client,
      parallel: false,
      resume: true,
      makeDriver: async () => { driverCreations += 1; return fakeDriver(); },
    });
    expect(driverCreations).toBe(1);
    expect(c2.calls).toBe(0);
    expect(r2.every((r) => r.resumed === true)).toBe(true);
  });
});

describe('CLI overrides + progress + resume end-to-end against local HTTP Ollama stub', () => {
  it('supports --seats-file, --runs-dir, --game-cmd, --progress-dir, and --resume via main() and built dist/cli.js', async () => {
    const work = makeTemp('playtest-cli-e2e-');
    const runsDir = join(work, 'out-runs');
    const progressDir = join(work, 'progress');
    const configPath = join(work, 'game.playtest.json');
    const seatsPath = join(work, 'colab-seats.json');

    writeFileSync(configPath, JSON.stringify({
      name: 'cli-e2e',
      game: {
        command: 'PLACEHOLDER_WINDOWS_BIN.exe',
        args: [FIXTURE_GAME],
        promptPatterns: ['What do you do\\?\\s*$', 'Character name:\\s*$'],
        promptQuietMs: 50,
        idleQuietMs: 500,
        screenTimeoutMs: 10_000,
        quitInputs: ['quit'],
      },
      setup: [{ match: 'Character name:\\s*$', answer: 'Ada' }],
      seats: [
        { id: 'orig', family: 'openai', model: 'openai/gpt-4o-mini', provider: 'openrouter' },
      ],
      turns: 2,
      persona: 'You are a careful adventurer exploring a small ruined chapel. Try concrete actions.',
      criteria: [{ id: 'reacts', check: 'The game responds to the player input.' }],
      runsDir: 'E:/DOES/NOT/EXIST/runs',
    }, null, 2), 'utf8');

    writeFileSync(seatsPath, JSON.stringify([
      { id: 'qwen', family: 'qwen', model: 'qwen3:14b', provider: 'ollama' },
      { id: 'gemma', family: 'google', model: 'gemma3:12b', provider: 'ollama' },
    ], null, 2), 'utf8');

    // Start local HTTP Ollama stub server.
    let chatCalls = 0;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += String(chunk); });
      req.on('end', () => {
        chatCalls += 1;
        const parsed = JSON.parse(body) as { format?: string };
        const content = parsed.format === 'json' ? VALID_CRITIQUE : 'look';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: { content }, done_reason: 'stop', prompt_eval_count: 100 }));
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const prevOllama = process.env.OLLAMA_HOST;
    const prevKey = process.env.OPENROUTER_API_KEY;
    const prevProg = process.env.AI_PLAYTEST_PROGRESS_DIR;
    process.env.OLLAMA_HOST = `http://127.0.0.1:${port}`;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.AI_PLAYTEST_PROGRESS_DIR;

    let captured = '';
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { captured += s; return true; }) as never);
    try {
      // 1. `check` with overrides succeeds in-process (for V8 patch coverage).
      await main(['check', configPath, '--seats-file', seatsPath, '--runs-dir', runsDir, '--game-cmd', process.execPath]);
      expect(captured).toContain('2 seats');

      // 2. First `run` executes both seats, writes REPORT.md + monotonic progress steps.
      captured = '';
      await main([
        'run', configPath,
        '--label', 'p1',
        '--serial',
        '--resume',
        '--seats-file', seatsPath,
        '--runs-dir', runsDir,
        '--game-cmd', process.execPath,
        '--progress-dir', progressDir,
      ]);
      expect(captured).toContain('report:');
      expect(existsSync(join(runsDir, 'p1', 'REPORT.md'))).toBe(true);
      const stepsAfterRun1 = readdirSync(progressDir).filter((f) => f.startsWith('step_'));
      expect(stepsAfterRun1.length).toBeGreaterThanOrEqual(4);
      const callsAfterRun1 = chatCalls;
      expect(callsAfterRun1).toBeGreaterThan(0);

      // 3. Second `run` with `--resume` + AI_PLAYTEST_PROGRESS_DIR env makes ZERO Ollama HTTP calls.
      captured = '';
      const envProgDir = join(work, 'progress-env');
      process.env.AI_PLAYTEST_PROGRESS_DIR = envProgDir;
      await main([
        'run', configPath,
        '--label', 'p1',
        '--serial',
        '--resume',
        '--seats-file', seatsPath,
        '--runs-dir', runsDir,
        '--game-cmd', process.execPath,
      ]);
      expect(chatCalls).toBe(callsAfterRun1);
      expect(captured).toContain('[resumed]');
      expect(readdirSync(envProgDir).filter((f) => f.startsWith('step_')).length).toBeGreaterThanOrEqual(3);
    } finally {
      stdoutSpy.mockRestore();
      if (prevOllama === undefined) delete process.env.OLLAMA_HOST; else process.env.OLLAMA_HOST = prevOllama;
      if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = prevKey;
      if (prevProg === undefined) delete process.env.AI_PLAYTEST_PROGRESS_DIR; else process.env.AI_PLAYTEST_PROGRESS_DIR = prevProg;
    }

    // 4. Real shipped-binary check when dist/cli.js is built.
    if (existsSync(BUILT_CLI)) {
      const cliOut = await execFileAsync(process.execPath, [
        BUILT_CLI, 'run', configPath,
        '--label', 'p1',
        '--serial',
        '--resume',
        '--seats-file', seatsPath,
        '--runs-dir', runsDir,
        '--game-cmd', process.execPath,
      ], { env: { ...process.env, OLLAMA_HOST: `http://127.0.0.1:${port}`, OPENROUTER_API_KEY: '' } });
      expect(cliOut.stdout).toContain('[resumed]');
    }
  });
});
