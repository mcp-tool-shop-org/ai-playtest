import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateConfig } from '../src/config.js';
import { rescoreRun } from '../src/rescore.js';
import type { DecisionsClient } from '../src/decisions.js';

let tempRoot: string;

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'ai-playtest-rescore-'));
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe('rescoreRun bounded concurrency [9572c361]', () => {
  it('scores seats and scorers concurrently with bounded concurrency while preserving deterministic order', async () => {
    const runDir = join(tempRoot, 'run-concurrent');
    await mkdir(runDir, { recursive: true });
    // Non-seat file and empty dir must be skipped cleanly
    await writeFile(join(runDir, 'notes.txt'), 'ignore me', 'utf8');
    await mkdir(join(runDir, 'not-a-seat'), { recursive: true });

    const seatNames = ['seat-a', 'seat-b', 'seat-c', 'seat-d'];
    for (const s of seatNames) {
      const dir = join(runDir, s);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, 'meta.json'),
        JSON.stringify({
          seat: s,
          endedBy: 'turns',
          turnsPlayed: 3,
          scores: [{ scorer: 'other-scorer', kind: 'jev', model: 'keep/me', band: [0.35, 0.65], scores: [], stateChars: 10, clipped: false }],
        }),
        'utf8',
      );
      await writeFile(join(dir, 'transcript.txt'), `Transcript for ${s}\n`, 'utf8');
    }

    const cfg = validateConfig(
      {
        name: 'rescore-test',
        game: { command: process.execPath, args: ['-e', 'process.exit(0)'], promptPatterns: ['>\\s*$'] },
        seats: [{ id: 'seat-a', family: 'alpha', model: 'fake/a' }],
        turns: 3,
        persona: 'You are a curious playtest evaluator verifying concurrent rescoring.',
        criteria: [{ id: 'c1', check: 'something happened' }],
        scorers: [
          { id: 'jev-1', kind: 'jev', model: 'typesafe/jev-1.13' },
          { id: 'jev-2', kind: 'jev', model: 'typesafe/jev-1.13' },
        ],
        runsDir: tempRoot,
      },
      tempRoot,
    );

    let inFlight = 0;
    let peakInFlight = 0;
    const decisions: DecisionsClient = async (req) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      // Reverse-order artificial delay: seat-d finishes faster than seat-a to verify deterministic ordering
      const stateStr = typeof req.state === 'string' ? req.state : '';
      const delayMs = stateStr.includes('seat-a') ? 40 : stateStr.includes('seat-b') ? 30 : stateStr.includes('seat-c') ? 20 : 10;
      await new Promise((r) => setTimeout(r, delayMs));
      inFlight--;
      return {
        model: req.model,
        answers: { c1: { type: 'noul', noul: 0.9 } },
        cost: 0.001,
      };
    };

    const res = await rescoreRun(cfg, runDir, decisions, { concurrency: 3 });

    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(3);
    expect(res.map((r) => r.seat)).toEqual(seatNames);
    for (const seat of res) {
      expect(seat.results.map((r) => r.scorer)).toEqual(['jev-1', 'jev-2']);
      expect(seat.results[0].scores[0].p).toBe(0.9);
      const savedMeta = JSON.parse(await readFile(join(runDir, seat.seat, 'meta.json'), 'utf8')) as {
        scores: Array<{ scorer: string }>;
      };
      expect(savedMeta.scores.map((s) => s.scorer)).toEqual(['other-scorer', 'jev-1', 'jev-2']);
    }
  });

  it('returns empty array for a run directory with no seat directories', async () => {
    const emptyDir = join(tempRoot, 'run-empty');
    await mkdir(emptyDir, { recursive: true });
    const cfg = validateConfig(
      {
        name: 'rescore-empty',
        game: { command: process.execPath, args: ['-e', 'process.exit(0)'], promptPatterns: ['>\\s*$'] },
        seats: [{ id: 'a', family: 'alpha', model: 'fake/a' }],
        turns: 1,
        persona: 'You are a curious playtest evaluator verifying empty run directories.',
        criteria: [{ id: 'c1', check: 'ok' }],
        scorers: [{ id: 'jev', kind: 'jev' }],
        runsDir: tempRoot,
      },
      tempRoot,
    );
    const res = await rescoreRun(cfg, emptyDir, undefined);
    expect(res).toEqual([]);
  });
});
