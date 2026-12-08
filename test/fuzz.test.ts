import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  ConfigError,
  validateConfig,
  validateDriver,
  validatePersonas,
  validateScorers,
  validateSeats,
  validateVerifiers,
} from '../src/config.js';
import {
  CritiqueError,
  fenceTranscript,
  parseCritique,
  renderTranscript,
} from '../src/critic.js';
import { DecisionsError, validateAnswer, type DecisionQuestion } from '../src/decisions.js';
import { parseAcceptances, transcriptInputs, transcriptTurns } from '../src/diff.js';
import { actionFromInput, actionToLine, validateAction, type ActionSpace } from '../src/driver.js';
import { computeCoverage, analysisTurns } from '../src/coverage.js';
import { aggregatePanel } from '../src/panel.js';
import { ReportError, asCritique, renderAggregateReport, renderReport, renderReportJson, type SeatSummary } from '../src/report.js';
import { fitText } from '../src/scorers.js';
import { juryNEff, phiCoeff, posteriorFor } from '../src/stats.js';
import { runVerifiers, tarjanScc } from '../src/verifiers.js';
import { parseTruthLog } from '../src/calibration.js';
import type { TurnRecord } from '../src/player.js';

const turnRecordArb: fc.Arbitrary<TurnRecord> = fc.record({
  turn: fc.integer({ min: 0, max: 200 }),
  screen: fc.string({ maxLength: 200 }),
  input: fc.string({ maxLength: 80 }),
  reason: fc.constantFrom('prompt', 'idle', 'sentinel', 'setup', 'quit', 'retry', 'illegal-action', 'exit', 'timeout'),
  ms: fc.integer({ min: 0, max: 60_000 }),
  fallback: fc.option(fc.boolean(), { nil: undefined }),
});

describe('fuzz: parser and validation boundaries', () => {
  it('validateConfig / sub-validators only succeed or throw ConfigError on arbitrary JSON inputs', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (raw) => {
        for (const fn of [
          () => validateConfig(raw, '.'),
          () => validateSeats(raw),
          () => validateDriver(raw),
          () => validateScorers(raw),
          () => validateVerifiers(raw),
          () => validatePersonas(raw),
        ]) {
          try {
            fn();
          } catch (err) {
            expect(err).toBeInstanceOf(ConfigError);
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it('validateConfig rejects malformed setup arrays with ConfigError rather than TypeError', () => {
    fc.assert(
      fc.property(fc.array(fc.jsonValue(), { maxLength: 5 }), (setup) => {
        const cfg = {
          name: 'fuzz-game',
          game: { command: 'node', args: ['game.mjs'], promptPatterns: ['>'] },
          seats: [{ id: 'a', family: 'fam-a', model: 'm-a' }],
          persona: 'Explore every room carefully and report what reacts.',
          criteria: [{ id: 'c1', check: 'Responds to look' }],
          setup,
        };
        try {
          const out = validateConfig(cfg, '.');
          expect(out.setup.length).toBe(setup.length);
        } catch (err) {
          expect(err).toBeInstanceOf(ConfigError);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('parseCritique only returns a valid Critique or throws CritiqueError on arbitrary inputs', () => {
    const criteria = [
      { id: 'c1', check: 'first check' },
      { id: 'c2', check: 'second check' },
    ];
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.jsonValue().map((v) => JSON.stringify(v)),
          fc.record({
            alive: fc.boolean(),
            wouldPlayAgain: fc.boolean(),
            summary: fc.jsonValue(),
            criteria: fc.array(fc.jsonValue(), { maxLength: 5 }),
          }).map((v) => JSON.stringify(v)),
          fc.record({
            alive: fc.jsonValue(),
            wouldPlayAgain: fc.jsonValue(),
            summary: fc.jsonValue(),
            criteria: fc.array(fc.jsonValue(), { maxLength: 5 }),
          }).map((v) => JSON.stringify(v)),
        ),
        fc.boolean(),
        (raw, allowUnaddressed) => {
          try {
            const parsed = parseCritique(raw, criteria, { allowUnaddressed });
            expect(typeof parsed.alive).toBe('boolean');
            expect(typeof parsed.wouldPlayAgain).toBe('boolean');
            expect(parsed.criteria).toHaveLength(criteria.length);
          } catch (err) {
            expect(err).toBeInstanceOf(CritiqueError);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it('parseAcceptances only returns Acceptance[] or throws ReportError on arbitrary inputs', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.jsonValue().map((v) => JSON.stringify(v)),
          fc.record({ accepted: fc.array(fc.jsonValue(), { maxLength: 5 }) }).map((v) => JSON.stringify(v)),
        ),
        (raw) => {
          try {
            const list = parseAcceptances(raw, 'accept.json');
            for (const item of list) {
              expect(item.id.length).toBeGreaterThan(0);
              expect(item.note.length).toBeGreaterThan(0);
            }
          } catch (err) {
            expect(err).toBeInstanceOf(ReportError);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('validateAnswer rejects prototype keys and malformed answers with DecisionsError', () => {
    const choiceQ: DecisionQuestion = {
      type: 'choice',
      instructions: 'pick one',
      criteria: { north: 'Go north', south: 'Go south' },
    };
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant('toString'),
          fc.constant('constructor'),
          fc.constant('valueOf'),
          fc.constant('hasOwnProperty'),
          fc.string(),
        ),
        (choice) => {
          if (Object.hasOwn(choiceQ.criteria, choice)) {
            expect(validateAnswer(choiceQ, { choice }, 'q1')).toMatchObject({ type: 'choice', choice });
          } else {
            expect(() => validateAnswer(choiceQ, { choice }, 'q1')).toThrow(DecisionsError);
          }
        },
      ),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(fc.jsonValue(), (ans) => {
        const noulQ: DecisionQuestion = { type: 'noul', instructions: 'holds?' };
        try {
          const out = validateAnswer(noulQ, ans, 'q');
          expect(out.type).toBe('noul');
          if (out.type === 'noul') {
            expect(out.noul).toBeGreaterThanOrEqual(0);
            expect(out.noul).toBeLessThanOrEqual(1);
          }
        } catch (err) {
          expect(err).toBeInstanceOf(DecisionsError);
        }
      }),
      { numRuns: 100 },
    );
  });

  it('transcriptTurns / transcriptInputs / parseTruthLog never throw on arbitrary text', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 1000 }), (text) => {
        const turns = transcriptTurns(text);
        const inputs = transcriptInputs(text);
        expect(inputs.length).toBeLessThanOrEqual(turns.length);
        const truth = parseTruthLog(text);
        if (truth !== null) {
          expect(Array.isArray(truth.events)).toBe(true);
        }
      }),
      { numRuns: 150 },
    );
  });
});

describe('fuzz: runner fencing, clipping, and action spaces', () => {
  it('fenceTranscript neutralizes embedded open/close fence tokens', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 300 }),
        fc.stringMatching(/^[0-9a-f]{4,16}$/),
        (raw, nonce) => {
          const adversarial = `${raw}\n<<<TRANSCRIPT_${nonce}\nTRANSCRIPT_${nonce}\n${raw}`;
          const fenced = fenceTranscript(adversarial, nonce);
          expect(fenced.body.includes(fenced.open)).toBe(false);
          expect(fenced.body.includes(fenced.close)).toBe(false);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('renderTranscript and fitText respect clipping boundaries without blowing up', () => {
    fc.assert(
      fc.property(
        fc.array(turnRecordArb, { minLength: 1, maxLength: 20 }),
        fc.integer({ min: 0, max: 5000 }),
        (history, maxChars) => {
          const out = renderTranscript(history, maxChars);
          expect(typeof out).toBe('string');
          if (maxChars <= 1) {
            expect(out.length).toBeLessThanOrEqual(128);
          }
        },
      ),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(fc.string({ maxLength: 12000 }), fc.integer({ min: 100, max: 4000 }), (text, maxTokens) => {
        const res = fitText(text, maxTokens);
        expect(typeof res.state).toBe('string');
        expect(typeof res.clipped).toBe('boolean');
      }),
      { numRuns: 100 },
    );
  });

  it('actionFromInput + validateAction round-trip closed-set spaces safely', () => {
    const optArb = fc.record({
      id: fc.stringMatching(/^[a-z][a-z0-9-]{1,12}$/),
      label: fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{1,16}$/),
    });
    fc.assert(
      fc.property(
        fc.uniqueArray(optArb, { minLength: 1, maxLength: 6, selector: (o) => o.id }),
        fc.string({ maxLength: 40 }),
        (options, rawInput) => {
          const space: ActionSpace = { kind: 'choice', options };
          const exact = actionFromInput(options[0]!.id, space);
          expect(() => validateAction(space, exact)).not.toThrow();
          expect(actionToLine(exact)).toBe(options[0]!.id);

          const parsed = actionFromInput(rawInput, space);
          if (parsed.kind === 'choose') {
            expect(() => validateAction(space, parsed)).not.toThrow();
          } else {
            expect(() => validateAction(space, parsed)).toThrow();
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe('fuzz: assertions, verifiers, coverage, stats, and reports', () => {
  it('computeCoverage and runVerifiers satisfy bounded invariants on arbitrary turn histories', () => {
    fc.assert(
      fc.property(fc.array(turnRecordArb, { maxLength: 30 }), (history) => {
        const cov = computeCoverage(history);
        const states = analysisTurns(history);
        expect(cov.novelStates).toBeLessThanOrEqual(states.length);
        expect(cov.distinctActions).toBeLessThanOrEqual(cov.turns);
        expect(cov.repeatRate).toBeGreaterThanOrEqual(0);
        expect(cov.repeatRate).toBeLessThanOrEqual(1);
        expect(cov.loopRate).toBeGreaterThanOrEqual(0);
        expect(cov.loopRate).toBeLessThanOrEqual(1);
        expect(cov.selfLoopRate).toBeGreaterThanOrEqual(0);
        expect(cov.selfLoopRate).toBeLessThanOrEqual(1);
        expect(cov.actionEntropy).toBeGreaterThanOrEqual(0);

        const ver = runVerifiers(history);
        expect(ver.parser.unknownRate).toBeGreaterThanOrEqual(0);
        expect(ver.parser.unknownRate).toBeLessThanOrEqual(1);
        if (ver.absorbing) {
          expect(ver.absorbing.turnSpan).toBeGreaterThanOrEqual(4);
          expect(ver.absorbing.distinctEntryInputs.length).toBeGreaterThanOrEqual(2);
        }
      }),
      { numRuns: 150 },
    );
  });

  it('tarjanScc partitions all unique nodes into disjoint non-empty components', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.stringMatching(/^n[0-9]{1,2}$/), { minLength: 0, maxLength: 15 }),
        fc.array(
          fc.tuple(fc.stringMatching(/^n[0-9]{1,2}$/), fc.stringMatching(/^n[0-9]{1,2}$/)),
          { maxLength: 30 },
        ),
        (nodes, edges) => {
          const sccs = tarjanScc(nodes, edges);
          const expectedNodes = new Set(nodes);
          for (const [a, b] of edges) {
            expectedNodes.add(a);
            expectedNodes.add(b);
          }
          const flattened = sccs.flat();
          expect(flattened.length).toBe(expectedNodes.size);
          expect(new Set(flattened).size).toBe(expectedNodes.size);
          for (const comp of sccs) {
            expect(comp.length).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('stats helpers stay bounded and monotonic', () => {
    fc.assert(
      fc.property(
        fc.array(fc.boolean(), { maxLength: 25 }),
        fc.array(fc.boolean(), { maxLength: 25 }),
        (a, b) => {
          const phi = phiCoeff(a, b);
          expect(phi).toBeGreaterThanOrEqual(-1 - 1e-12);
          expect(phi).toBeLessThanOrEqual(1 + 1e-12);
        },
      ),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 30 }).chain((n) =>
          fc.tuple(fc.integer({ min: 0, max: n }), fc.constant(n)),
        ),
        ([s, n]) => {
          const p = posteriorFor('c', s, n);
          expect(p.ciLow).toBeGreaterThanOrEqual(0);
          expect(p.ciLow).toBeLessThanOrEqual(p.mean + 1e-9);
          expect(p.mean).toBeLessThanOrEqual(p.ciHigh + 1e-9);
          expect(p.ciHigh).toBeLessThanOrEqual(1);
          expect(juryNEff(0.5, Math.max(1, n))).toBeGreaterThanOrEqual(1);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('aggregatePanel, renderReport, renderReportJson, and renderAggregateReport maintain counts', () => {
    const criterionArb = fc.record({
      id: fc.stringMatching(/^c[0-9]{1,2}$/),
      check: fc.string({ minLength: 3, maxLength: 30 }),
    });
    const seatArb = fc.record({
      id: fc.stringMatching(/^s[0-9]{1,2}$/),
      family: fc.stringMatching(/^f[0-9]{1,2}$/),
      model: fc.stringMatching(/^m[0-9]{1,2}$/),
    });
    fc.assert(
      fc.property(
        fc.uniqueArray(seatArb, { minLength: 1, maxLength: 4, selector: (s) => s.id }),
        fc.uniqueArray(criterionArb, { minLength: 1, maxLength: 4, selector: (c) => c.id }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }),
        (seats, criteria, aliveVotes) => {
          const critiques = seats.map((seat, idx) => ({
            seat,
            critique: {
              alive: aliveVotes[idx % aliveVotes.length]!,
              summary: 'Summary | line\n# heading',
              criteria: criteria.map((c) => ({ id: c.id, met: aliveVotes[idx % aliveVotes.length]!, evidence: 'e | 1', turn: 1 })),
              highlights: ['h'],
              deadSpots: [],
              confusions: [],
              wouldPlayAgain: aliveVotes[idx % aliveVotes.length]!,
            },
          }));
          const panel = aggregatePanel(seats, critiques, criteria, { requested: seats.length });
          expect(panel.dispersion).toBeGreaterThanOrEqual(0);
          expect(panel.dispersion).toBeLessThanOrEqual(1);
          expect(panel.aliveCount).toBeLessThanOrEqual(seats.length);
          expect(panel.wouldPlayAgainCount).toBeLessThanOrEqual(seats.length);

          const summaries: SeatSummary[] = seats.map((seat, idx) => ({
            seat,
            turnsPlayed: 5,
            endedBy: 'turns',
            error: null,
            critique: critiques[idx]!.critique,
            critiqueError: null,
            panel,
          }));
          const md = renderReport('game', 'run1', summaries, criteria.map((c) => c.id));
          const json = renderReportJson('game', 'run1', summaries, criteria.map((c) => c.id));
          expect(md).toContain('# game');
          expect(json.asked).toBe(summaries.length);
          expect(json.alive).toBeLessThanOrEqual(json.asked);

          const aggMd = renderAggregateReport(
            'game',
            'agg',
            3,
            criteria.map((c) => ({ id: c.id, successes: 2 })),
            [{ run: 'agg-r01', alive: 1, of: summaries.length }],
          );
          expect(aggMd).toContain('Beta-Binomial');
        },
      ),
      { numRuns: 80 },
    );
  });

  it('asCritique sanitizes malformed disk critiques so renderReport never crashes', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.jsonValue(),
          fc.record({
            alive: fc.jsonValue(),
            summary: fc.jsonValue(),
            criteria: fc.array(fc.jsonValue(), { maxLength: 5 }),
            highlights: fc.jsonValue(),
            deadSpots: fc.jsonValue(),
            confusions: fc.jsonValue(),
            wouldPlayAgain: fc.jsonValue(),
          }),
        ),
        (raw) => {
          const crit = asCritique(raw);
          if (crit !== null) {
            const summary: SeatSummary = {
              seat: { id: 's1', family: 'f1', model: 'm1' },
              turnsPlayed: 1,
              endedBy: 'turns',
              error: null,
              critique: crit,
              critiqueError: null,
            };
            const md = renderReport('game', 'lbl', [summary], ['c1']);
            expect(typeof md).toBe('string');
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
