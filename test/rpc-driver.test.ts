import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { createRpcDriver, RpcDriverError } from '../src/rpc-driver.js';
import { waitForBridge } from '../src/rpc-launch.js';

const FIXTURE = resolve(__dirname, 'fixtures', 'rpc-game.mjs');
let child: ChildProcess | undefined;

afterEach(() => { child?.kill(); child = undefined; });

/** Start the fixture engine and wait for it to announce its port. */
function startGame(): Promise<number> {
  return new Promise((res, rej) => {
    child = spawn(process.execPath, [FIXTURE, '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => rej(new Error('fixture never announced a port')), 10_000);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      out += d;
      const m = out.match(/PLAYTEST_BRIDGE_PORT=(\d+)/);
      if (m) { clearTimeout(timer); res(Number(m[1])); }
    });
    child.on('error', rej);
  });
}

describe('rpc driver', () => {
  it('observes structured state and a declared action space', async () => {
    const d = await createRpcDriver({ port: await startGame() });
    const obs = await d.start();
    expect(obs.text).toContain('Chapel Nave');
    expect(obs.text).toContain('HP 40/100');
    expect(obs.state).toMatchObject({ room: 'Chapel Nave', hp: 40, exits: ['nave', 'alcove'] });
    // The game says what is legal, so the runner can reject a bad action before
    // spending a turn on it -- the thing a text game cannot tell you.
    expect(obs.actions).toMatchObject({ kind: 'choice' });
    expect((obs.actions as any).options.map((o: any) => o.id)).toEqual(['attack', 'flee', 'look']);
    // Turn-taking is the shape of the exchange, not a guess about quiet time.
    expect(obs.reason).toBe('sentinel');
    expect(obs.done).toBe(false);
    await d.stop();
  }, 20000);

  it('applies actions and reflects them in state', async () => {
    const d = await createRpcDriver({ port: await startGame() });
    await d.start();
    const after = await d.step({ kind: 'choose', id: 'attack' });
    expect(after.state).toMatchObject({ hp: 30, turn: 1 });
    expect(after.text).toContain('HP 30/100');
    const moved = await d.step({ kind: 'choose', id: 'flee' });
    expect(moved.state).toMatchObject({ room: 'Alcove' });
    await d.stop();
  }, 20000);

  it('serialises state into text when the game sends no prose', async () => {
    // text is mandatory on an Observation because it is the channel the player
    // model reads; a state-only game gets a serialisation rather than an error.
    const d = await createRpcDriver({ port: await startGame() });
    const obs = await d.start();
    expect(typeof obs.text).toBe('string');
    expect(obs.text.length).toBeGreaterThan(0);
    await d.stop();
  }, 20000);

  it('surfaces a game-side error as a coded error naming the game as the source', async () => {
    const d = await createRpcDriver({ port: await startGame() });
    await d.start();
    await expect(d.step({ kind: 'choose', id: 'boom' })).rejects.toMatchObject({ code: 'E_RPC_DRIVER' });
    await expect(d.step({ kind: 'choose', id: 'boom' })).rejects.toThrow(/the game reported an error/);
    await d.stop();
  }, 20000);

  it('fails fast with an actionable hint when nothing is listening', async () => {
    // Port 1 is privileged and never a game; connect fails immediately.
    await expect(createRpcDriver({ port: 1, connectTimeoutMs: 3000 }))
      .rejects.toMatchObject({ code: 'E_RPC_DRIVER' });
  }, 20000);

  it('does not hang a seat when the game stops answering', async () => {
    const d = await createRpcDriver({ port: await startGame(), requestTimeoutMs: 500 });
    await d.start();
    await expect(d.step({ kind: 'call', name: 'silent' } as any)).rejects.toThrow(/did not answer/);
    await d.stop();
  }, 20000);

  it('reports the connection closing rather than waiting out the timeout', async () => {
    const d = await createRpcDriver({ port: await startGame(), requestTimeoutMs: 30_000 });
    await d.start();
    const pending = d.step({ kind: 'call', name: 'silent' } as any);
    child!.kill();
    // A closed socket must reject immediately; waiting the full timeout on a
    // five-seat run would mean five simultaneous stalls.
    await expect(pending).rejects.toThrow(/closed the connection/);
  }, 20000);
});

describe('a full playtest through the rpc driver', () => {
  it('plays, critiques and reports against an engine that describes itself', async () => {
    const { validateConfig } = await import('../src/config.js');
    const { runAll } = await import('../src/run.js');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const port = await startGame();
    const dir = await mkdtemp(join(tmpdir(), 'ai-playtest-rpc-'));
    try {
      const cfg = validateConfig({
        name: 'rpc game',
        // No game.command and no promptPatterns: the rpc driver attaches to a
        // running game and the game says when it is ready.
        driver: { kind: 'rpc', port, requestTimeoutMs: 5000 },
        seats: [{ id: 'a', family: 'alpha', model: 'fake/alpha' }],
        turns: 3,
        persona: 'You are a cautious scout who wants to find out what is in the dark.',
        criteria: [{ id: 'reacts', check: 'the world changed in response to an action' }],
        runsDir: dir,
      }, dir);

      const client: any = async (req: any) => req.json
        ? JSON.stringify({ alive: true, summary: 's', criteria: [{ id: 'reacts', met: true, evidence: 'hp fell', turn: 1 }], highlights: [], deadSpots: [], confusions: [], wouldPlayAgain: true })
        : 'attack';

      const [r] = await runAll(cfg, { label: 'rpc', client, parallel: false });
      expect(r.turnsPlayed).toBe(3);
      expect(r.critique?.alive).toBe(true);
      // The state the engine reported actually reached the transcript.
      const text = r.history.map((h) => h.screen).join('\n');
      expect(text).toContain('Chapel Nave');
      expect(text).toContain('HP 10/100');
      expect(r.coverage.turns).toBe(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('runs a serial multi-seat rpc panel without sending quit between seats and preserves [state] lines for rescoreRun', async () => {
    const { validateConfig } = await import('../src/config.js');
    const { runAll } = await import('../src/run.js');
    const { rescoreRun } = await import('../src/rescore.js');
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const port = await startGame();
    const dir = await mkdtemp(join(tmpdir(), 'ai-playtest-rpc-serial-'));
    try {
      const cfg = validateConfig({
        name: 'rpc serial panel',
        driver: { kind: 'rpc', port, requestTimeoutMs: 5000 },
        seats: [
          { id: 'a', family: 'alpha', model: 'fake/alpha' },
          { id: 'b', family: 'beta', model: 'fake/beta' },
        ],
        turns: 2,
        persona: 'You are a cautious scout who wants to find out what is in the dark.',
        criteria: [{ id: 'reacts', check: 'the world changed in response to an action' }],
        scorers: [{ kind: 'jev' }],
        runsDir: dir,
      }, dir);

      const client: any = async (req: any) => req.json
        ? JSON.stringify({ alive: true, summary: 's', criteria: [{ id: 'reacts', met: true, evidence: 'hp fell', turn: 1 }], highlights: [], deadSpots: [], confusions: [], wouldPlayAgain: true })
        : 'attack';

      const results = await runAll(cfg, { label: 'serial-rpc', client, parallel: false });
      expect(results).toHaveLength(2);
      for (const r of results) {
        expect(r.endedBy).toBe('turns');
        expect(r.turnsPlayed).toBe(2);
        expect(r.error).toBeUndefined();
        // Serial RPC must NOT send quitInputs between seats.
        expect(r.history.some((h) => h.reason === 'quit')).toBe(false);
        // Each seat starts fresh after reset() at HP 40 and reaches HP 20 after 2 attacks.
        expect(r.history[0].state).toMatchObject({ room: 'Chapel Nave', hp: 40, turn: 0 });
        expect(r.history[r.history.length - 1].state).toMatchObject({ room: 'Chapel Nave', hp: 20, turn: 2 });
        const transcript = await readFile(join(r.dir, 'transcript.txt'), 'utf8');
        expect(transcript).toContain('[state] {"room":"Chapel Nave","hp":40,"turn":0,"exits":["nave","alcove"]}');
        expect(transcript).toContain('[state] {"room":"Chapel Nave","hp":20,"turn":2,"exits":["nave","alcove"]}');
      }

      const rescoredStates: string[] = [];
      const rescored = await rescoreRun(cfg, join(dir, 'serial-rpc'), async (req) => {
        rescoredStates.push(String(req.state));
        return { model: req.model, answers: { reacts: { type: 'noul', noul: 0.92 } } };
      });
      expect(rescored.map((s) => s.seat)).toEqual(['a', 'b']);
      for (const st of rescoredStates) {
        expect(st).toContain('[state] {"room":"Chapel Nave","hp":40,"turn":0,"exits":["nave","alcove"]}');
        expect(st).toContain('[state] {"room":"Chapel Nave","hp":20,"turn":2,"exits":["nave","alcove"]}');
        expect(st).toContain('[session ended by turns after 2 player turns]');
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe('rpc launch from game.command', () => {
  it('uses the announced port instead of driver.port', async () => {
    const { validateConfig } = await import('../src/config.js');
    const { createDriver } = await import('../src/run.js');
    const cfg = validateConfig({
      name: 'rpc launch',
      // Port 9 is closed. The fixture prints the real port; that one must win.
      driver: { kind: 'rpc', port: 9, connectTimeoutMs: 5000, requestTimeoutMs: 5000 },
      game: { command: process.execPath, args: [FIXTURE, '0'] },
      seats: [{ id: 'a', family: 'alpha', model: 'fake/alpha' }],
      persona: 'You are a cautious scout who wants to find out what is in the dark.',
      criteria: [{ id: 'reacts', check: 'the world changed in response to an action' }],
    }, process.cwd());
    const driver = await createDriver(cfg, {});
    try {
      const obs = await driver.start();
      expect(obs.text).toContain('Chapel Nave');
    } finally {
      await driver.stop();
    }
  }, 20000);

  it('refuses two parallel seats when the run launches the game', async () => {
    const { validateConfig } = await import('../src/config.js');
    const { runAll } = await import('../src/run.js');
    const cfg = validateConfig({
      name: 'rpc launch parallel',
      driver: { kind: 'rpc', port: 9 },
      game: { command: process.execPath, args: [FIXTURE, '0'] },
      seats: [
        { id: 'a', family: 'alpha', model: 'fake/alpha' },
        { id: 'b', family: 'beta', model: 'fake/beta' },
      ],
      persona: 'You are a cautious scout who wants to find out what is in the dark.',
      criteria: [{ id: 'reacts', check: 'the world changed in response to an action' }],
    }, process.cwd());
    await expect(runAll(cfg, {
      label: 'parallel',
      client: async () => 'look',
      parallel: true,
    })).rejects.toMatchObject({
      message: expect.stringMatching(/one process/),
      hint: expect.stringMatching(/--serial/),
    });
  }, 20000);
});

describe('waitForBridge bounded incremental scanning', () => {
  class FakeStream extends EventEmitter {
    encoding: string | undefined;
    resumed = false;
    setEncoding(enc: string) { this.encoding = enc; return this; }
    resume() { this.resumed = true; return this; }
  }

  function fakeChild() {
    const proc = new EventEmitter() as EventEmitter & { stdout: FakeStream; stderr: FakeStream };
    proc.stdout = new FakeStream();
    proc.stderr = new FakeStream();
    return proc;
  }

  it('finds PLAYTEST_BRIDGE_PORT split across stdout chunks and detaches listeners after settling', async () => {
    const proc = fakeChild();
    const pending = waitForBridge(proc as unknown as ChildProcess, 9999, 5_000);
    proc.stdout.emit('data', 'booting engine...\nPLAYTEST_BRIDGE_PO');
    proc.stdout.emit('data', 'RT=45678\nready\n');
    await expect(pending).resolves.toBe(45678);
    expect(proc.stdout.listenerCount('data')).toBe(0);
    expect(proc.stderr.listenerCount('data')).toBe(0);
    expect(proc.listenerCount('error')).toBe(0);
    expect(proc.listenerCount('exit')).toBe(0);
    expect(proc.stdout.resumed).toBe(true);
    expect(proc.stderr.resumed).toBe(true);
  });

  it('finds PLAYTEST_BRIDGE_PORT split across stderr chunks', async () => {
    const proc = fakeChild();
    const pending = waitForBridge(proc as unknown as ChildProcess, 9999, 5_000);
    proc.stderr.emit('data', 'PLAYTEST_BRIDGE_');
    proc.stderr.emit('data', 'PORT=45679\n');
    await expect(pending).resolves.toBe(45679);
    expect(proc.stderr.listenerCount('data')).toBe(0);
    expect(proc.stderr.resumed).toBe(true);
  });

  it('scans 4 MiB of chunked stdout in linear time without quadratic rescanning', async () => {
    const proc = fakeChild();
    const pending = waitForBridge(proc as unknown as ChildProcess, 9999, 5_000);
    const chunk = 'x'.repeat(4_096);
    const t0 = Date.now();
    for (let i = 0; i < 1_024; i++) {
      proc.stdout.emit('data', chunk);
    }
    proc.stdout.emit('data', '\nPLAYTEST_BRIDGE_PORT=51234\n');
    await expect(pending).resolves.toBe(51234);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(proc.stdout.listenerCount('data')).toBe(0);
  });

  it('falls back to fallbackPort on timeout and detaches listeners', async () => {
    const proc = fakeChild();
    await expect(waitForBridge(proc as unknown as ChildProcess, 7777, 25)).resolves.toBe(7777);
    expect(proc.stdout.listenerCount('data')).toBe(0);
    expect(proc.stderr.listenerCount('data')).toBe(0);
    expect(proc.stdout.resumed).toBe(true);
    expect(proc.stderr.resumed).toBe(true);
  });

  it('rejects with bounded tail on early exit and on spawn error', async () => {
    const proc1 = fakeChild();
    const p1 = waitForBridge(proc1 as unknown as ChildProcess, 7777, 5_000);
    proc1.stderr.emit('data', 'A'.repeat(10_000) + 'TAIL_MARKER');
    proc1.emit('exit', 1);
    const err1 = await p1.catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(RpcDriverError);
    expect((err1 as RpcDriverError).message).toContain('TAIL_MARKER');
    expect((err1 as RpcDriverError).message.length).toBeLessThan(4_500);

    const proc2 = fakeChild();
    const p2 = waitForBridge(proc2 as unknown as ChildProcess, 7777, 5_000);
    proc2.emit('error', new Error('ENOENT'));
    await expect(p2).rejects.toThrow(/could not start the game: ENOENT/);
  });
});
