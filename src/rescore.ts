// rescore.ts — score a finished run again, from its saved transcripts, without replaying it.
//
// Replaying a run to get a new judgment means replaying the game and every player
// turn; on 2026-10-02 that cost a full 25-minute Escape the Valley rerun on a rented
// GPU, only because the judges had been refused the first time. A probability judge
// reads text, so it can read the transcript.txt each seat already wrote.
//
// It also lets criteria change after the fact. `score` uses the CURRENT config's
// criteria, so a criterion rewritten as one observable claim can be checked against
// old transcripts for a fraction of a cent.

import { readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { PlaytestConfig } from './config.js';
import type { DecisionsClient } from './decisions.js';
import { createScorer, fitText, type ScorerResult } from './scorers.js';

export type RescoredSeat = { seat: string; results: ScorerResult[] };

export type RescoreOptions = {
  /** Max concurrent scorer requests across seats/scorers (default 6). */
  concurrency?: number;
};

const DEFAULT_RESCORE_CONCURRENCY = 6;

async function runBounded<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  concurrency: number,
): Promise<T[]> {
  if (tasks.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency), tasks.length));
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= tasks.length) return;
      results[idx] = await tasks[idx]();
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

function withOutcomeFooter(transcript: string, meta: Record<string, unknown>): string {
  if (typeof meta.endedBy !== 'string' || typeof meta.turnsPlayed !== 'number') return transcript;
  if (transcript.includes('[session ended by ')) return transcript;
  const errNote = typeof meta.error === 'string' && meta.error.length > 0 ? `; error: ${meta.error}` : '';
  return `${transcript.trimEnd()}\n\n[session ended by ${meta.endedBy} after ${meta.turnsPlayed} player turns${errNote}]`;
}

export async function rescoreRun(
  cfg: PlaytestConfig,
  runDir: string,
  decisions: DecisionsClient | undefined,
  opts: RescoreOptions = {},
): Promise<RescoredSeat[]> {
  type LoadedSeat = {
    name: string;
    dir: string;
    meta: Record<string, unknown>;
    text: string;
  };

  const loaded: LoadedSeat[] = [];
  for (const name of (await readdir(runDir)).sort()) {
    const dir = join(runDir, name);
    if (!(await stat(dir)).isDirectory()) continue;
    try {
      const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as Record<string, unknown>;
      const transcript = await readFile(join(dir, 'transcript.txt'), 'utf8');
      loaded.push({ name, dir, meta, text: withOutcomeFooter(transcript, meta) });
    } catch {
      continue; // not a seat directory
    }
  }

  if (loaded.length === 0) return [];

  const concurrency =
    typeof opts.concurrency === 'number' && Number.isFinite(opts.concurrency) && opts.concurrency >= 1
      ? Math.floor(opts.concurrency)
      : DEFAULT_RESCORE_CONCURRENCY;

  const perSeatResults: ScorerResult[][] = loaded.map(() => new Array<ScorerResult>(cfg.scorers.length));
  const tasks: Array<() => Promise<void>> = [];

  for (let seatIdx = 0; seatIdx < loaded.length; seatIdx++) {
    const { text } = loaded[seatIdx];
    for (let scorerIdx = 0; scorerIdx < cfg.scorers.length; scorerIdx++) {
      const sc = cfg.scorers[scorerIdx];
      tasks.push(async () => {
        const { state, clipped } = fitText(text, sc.maxStateTokens);
        perSeatResults[seatIdx][scorerIdx] = await createScorer(sc, { decisions }).scoreState(
          state,
          clipped,
          cfg.criteria,
        );
      });
    }
  }

  await runBounded(tasks, concurrency);

  const out: RescoredSeat[] = new Array<RescoredSeat>(loaded.length);
  await Promise.all(
    loaded.map(async (seat, idx) => {
      const results = perSeatResults[idx];
      // Replace this scorer's earlier reading, keep any other scorer's.
      const kept = (Array.isArray(seat.meta.scores) ? seat.meta.scores as ScorerResult[] : []).filter(
        (r) => !results.some((n) => n.scorer === r.scorer),
      );
      seat.meta.scores = [...kept, ...results];
      await writeFile(join(seat.dir, 'meta.json'), JSON.stringify(seat.meta, null, 2) + '\n', 'utf8');
      out[idx] = { seat: seat.name, results };
    }),
  );

  return out;
}
