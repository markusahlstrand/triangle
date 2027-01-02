import { describe, it, expect } from 'vitest';
import {
  circleIntersection,
  findFlips,
  findSuspects,
  sideOf,
  solveGarden,
  withFlip,
  type SolveConstraint,
  type SolveMeasurement,
  type SolvePoint,
  type XY,
} from '../src/geometry.js';

// ============================================================================
// The solver, exercised on the spec/concept.md §9 numbers: house-SW is the origin,
// house-SE the 12.40 m baseline, pool-NW fixed by 7.10 m and 9.80 m — two
// mirror candidates until a side is chosen, a third distance auto-resolving,
// and the least-squares adjustment absorbing (and reporting) tape disagreement.
// ============================================================================

const P = (id: string, over: Partial<SolvePoint> = {}): SolvePoint => ({
  id,
  locked: false,
  side: null,
  x: null,
  y: null,
  ...over,
});
const M = (id: string, a: string, b: string, d: number): SolveMeasurement => ({ id, a, b, d });

// The two-circle solution for the design's numbers, derived independently.
const CX = (7.1 ** 2 - 9.8 ** 2 + 12.4 ** 2) / (2 * 12.4); // 4.3601…
const CY = Math.sqrt(7.1 ** 2 - CX ** 2); // 5.6035…

describe('circleIntersection', () => {
  it('finds both crossings, mirrored across the center line', () => {
    const [c1, c2] = circleIntersection({ x: 0, y: 0 }, 5, { x: 8, y: 0 }, 5);
    expect(c1.x).toBeCloseTo(4, 9);
    expect(c2.x).toBeCloseTo(4, 9);
    expect(c1.y).toBeCloseTo(3, 9);
    expect(c2.y).toBeCloseTo(-3, 9);
  });

  it('degrades to nearest approach when the tape numbers cannot meet', () => {
    const [c1, c2] = circleIntersection({ x: 0, y: 0 }, 1, { x: 10, y: 0 }, 1);
    expect(c1).toEqual(c2);
    expect(c1.y).toBeCloseTo(0, 9);
  });
});

describe('solveGarden', () => {
  it('places origin and baseline from the first tape pull', () => {
    const r = solveGarden(
      [P('A'), P('B')],
      [M('m1', 'A', 'B', 12.4)],
      [],
    );
    expect(r.coords.get('A')).toEqual({ x: 0, y: 0 });
    expect(r.coords.get('B')!.x).toBeCloseTo(12.4, 6);
    expect(r.coords.get('B')!.y).toBeCloseTo(0, 6);
  });

  it('holds a two-distance point for a mirror choice, then places it by side', () => {
    const points = [P('A'), P('B'), P('C')];
    const meas = [M('m1', 'A', 'B', 12.4), M('m2', 'A', 'C', 7.1), M('m3', 'B', 'C', 9.8)];

    const pending = solveGarden(points, meas, []);
    expect(pending.coords.has('C')).toBe(false);
    expect(pending.needsSide).toHaveLength(1);
    const choice = pending.needsSide[0]!;
    expect(choice.id).toBe('C');
    expect(choice.candidates[0]!.y).toBeCloseTo(CY, 3);
    expect(choice.candidates[1]!.y).toBeCloseTo(-CY, 3);

    const south = solveGarden([P('A'), P('B'), P('C', { side: -1 })], meas, []);
    const c = south.coords.get('C')!;
    expect(c.x).toBeCloseTo(CX, 3);
    expect(c.y).toBeCloseTo(-CY, 3);
    expect(south.needsSide).toHaveLength(0);
  });

  it('a third distance auto-resolves the mirror and yields a residual', () => {
    // D placed above the baseline; C's true position below it.
    const D = { x: 3.0, y: 6.5 };
    const C = { x: CX, y: -CY };
    const dAD = Math.hypot(D.x, D.y);
    const dCD = Math.hypot(C.x - D.x, C.y - D.y);
    const r = solveGarden(
      [P('A'), P('B'), P('D', { side: 1 }), P('C')],
      [
        M('m1', 'A', 'B', 12.4),
        M('m2', 'A', 'D', dAD),
        M('m3', 'B', 'D', Math.hypot(D.x - 12.4, D.y)),
        M('m4', 'A', 'C', 7.1),
        M('m5', 'B', 'C', 9.8),
        M('m6', 'D', 'C', dCD),
      ],
      [],
    );
    const c = r.coords.get('C')!;
    expect(c.x).toBeCloseTo(CX, 2);
    expect(c.y).toBeCloseTo(-CY, 2); // picked the south side without a choice
    expect(r.needsSide).toHaveLength(0);
    // Perfectly consistent tape → residuals near zero.
    expect(r.measurementResiduals.get('m6')!).toBeLessThan(0.005);
    expect(r.rms).toBeLessThan(0.005);
  });

  it('reports tape disagreement as a residual instead of hiding it', () => {
    // A 12.40 × 8.20 rectangle taped fully — four sides and both diagonals —
    // with one diagonal 6 cm off on purpose. Six pulls against five free
    // coordinates: one redundancy, so the lie has nowhere to hide.
    const diag = Math.hypot(12.4, 8.2);
    const r = solveGarden(
      [P('A'), P('B'), P('C', { side: 1 }), P('D', { side: 1 })],
      [
        M('m1', 'A', 'B', 12.4),
        M('m2', 'B', 'C', 8.2),
        M('m3', 'C', 'D', 12.4),
        M('m4', 'D', 'A', 8.2),
        M('m5', 'A', 'C', diag),
        M('m6', 'B', 'D', diag + 0.06),
      ],
      [],
    );
    expect(r.coords.has('C')).toBe(true);
    expect(r.coords.has('D')).toBe(true);
    const worst = Math.max(...r.measurementResiduals.values());
    expect(worst).toBeGreaterThan(0.005);
    expect(worst).toBeLessThan(0.06); // adjustment spreads the error, never eats it
  });

  it('an unmeasured point stays unplaced and says why', () => {
    const r = solveGarden(
      [P('A'), P('B'), P('E')],
      [M('m1', 'A', 'B', 12.4), M('m2', 'A', 'E', 4)],
      [],
    );
    expect(r.coords.has('E')).toBe(false);
    expect(r.unplaced).toEqual([{ id: 'E', distances: 1 }]);
  });

  it('a right-angle constraint nudges the corner and reports its own residual', () => {
    // A rectangle-ish corner at A between B and D, deliberately 2° off square.
    const angle = (92 * Math.PI) / 180;
    const D = { x: 8.2 * Math.cos(angle), y: 8.2 * Math.sin(angle) };
    const meas = [
      M('m1', 'A', 'B', 12.4),
      M('m2', 'A', 'D', 8.2),
      M('m3', 'B', 'D', Math.hypot(D.x - 12.4, D.y)),
    ];
    const square: SolveConstraint = { id: 'c1', kind: 'right-angle', points: ['A', 'B', 'D'] };

    const free = solveGarden([P('A'), P('B'), P('D', { side: 1 })], meas, []);
    const constrained = solveGarden([P('A'), P('B'), P('D', { side: 1 })], meas, [square]);

    const angleOf = (r: typeof free) => {
      const d = r.coords.get('D')!;
      const b = r.coords.get('B')!;
      return Math.abs(Math.atan2(d.y, d.x) - Math.atan2(b.y, b.x));
    };
    // The constraint pulls the corner toward 90°…
    expect(Math.abs(angleOf(constrained) - Math.PI / 2)).toBeLessThan(
      Math.abs(angleOf(free) - Math.PI / 2),
    );
    // …but the tape still resists (constraints weigh less than measurements),
    // and the leftover disagreement is on the record.
    expect(constrained.constraintResiduals.get('c1')!).toBeGreaterThan(0);
  });

  it('a locked point does not move during adjustment', () => {
    const r = solveGarden(
      [P('A'), P('B'), P('F', { locked: true, x: 5, y: 5 })],
      [M('m1', 'A', 'B', 12.4), M('m2', 'A', 'F', 7.2), M('m3', 'B', 'F', 9.0)],
      [],
    );
    expect(r.coords.get('F')).toEqual({ x: 5, y: 5 });
  });
});

describe('sideOf', () => {
  it('is the sign of the cross product against the anchor pair', () => {
    expect(sideOf({ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0.5, y: 1 })).toBe(1);
    expect(sideOf({ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0.5, y: -1 })).toBe(-1);
  });
});

describe('findSuspects', () => {
  // A 10 × 6 m rectangle A B C D with a stake E inside, every side, both diagonals and E to
  // every corner taped: ten pulls for seven unknowns, so any one pull is checked by the rest.
  const corners = { A: { x: 0, y: 0 }, B: { x: 10, y: 0 }, C: { x: 10, y: 6 }, D: { x: 0, y: 6 }, E: { x: 4, y: 2 } };
  type K = keyof typeof corners;
  const d = (c: Record<K, XY>, p: K, q: K) => Math.hypot(c[p].x - c[q].x, c[p].y - c[q].y);
  const pts = [P('A'), P('B'), P('C', { side: 1 }), P('D', { side: 1 }), P('E', { side: 1 })];
  const pairs = [
    ['ab', 'A', 'B'], ['bc', 'B', 'C'], ['cd', 'C', 'D'], ['da', 'D', 'A'], ['ac', 'A', 'C'],
    ['bd', 'B', 'D'], ['ea', 'E', 'A'], ['eb', 'E', 'B'], ['ec', 'E', 'C'], ['ed', 'E', 'D'],
  ] as const;
  const survey = (bad?: { id: string; by: number }, c: Record<K, XY> = corners, only = pairs.map((p) => p[0] as string)) =>
    pairs.filter(([id]) => only.includes(id)).map(([id, a, b]) => M(id, a, b, d(c, a, b) + (bad?.id === id ? bad.by : 0)));

  it('accuses nobody when the tape agrees', () => {
    expect(findSuspects(pts, survey(), [])).toEqual([]);
  });

  it('names the one bad pull and what it should have read', () => {
    const s = findSuspects(pts, survey({ id: 'ac', by: 0.25 }), []);
    expect(s[0]).toMatchObject({ kind: 'measurement', id: 'ac' });
    expect(s[0]!.expected!).toBeCloseTo(d(corners, 'A', 'C'), 2);
    expect(s[0]!.offBy).toBeCloseTo(0.25, 2);
    expect(s[0]!.worstWithout).toBeLessThan(0.005);
    expect(s[0]!.explains - (s[1]?.explains ?? 0)).toBeGreaterThan(0.2);
  });

  it('blames the bad pull, not the right angle it bent', () => {
    const square: SolveConstraint = { id: 'sq', kind: 'right-angle', points: ['A', 'B', 'D'] };
    const s = findSuspects(pts, survey({ id: 'da', by: 0.3 }), [square]);
    expect(s[0]).toMatchObject({ kind: 'measurement', id: 'da' });
  });

  it('blames a right angle the tape contradicts', () => {
    // The tape is consistent, but the corner it describes is not square.
    const skew = { ...corners, D: { x: 0.4, y: 6 }, C: { x: 10.4, y: 6 } };
    const square: SolveConstraint = { id: 'sq', kind: 'right-angle', points: ['A', 'B', 'D'] };
    const s = findSuspects(pts, survey(undefined, skew), [square]);
    expect(s[0]).toMatchObject({ kind: 'constraint', id: 'sq' });
  });

  it('cannot tell which pull of a single loop is wrong — and says so by a tie', () => {
    // Without E: six pulls, five unknowns. One spare pull catches the error but cannot place it.
    const loop = ['ab', 'bc', 'cd', 'da', 'ac', 'bd'];
    const s = findSuspects(pts.slice(0, 4), survey({ id: 'ac', by: 0.25 }, corners, loop), [], undefined, 6);
    expect(s.length).toBeGreaterThan(1);
    expect(s[0]!.explains - s[1]!.explains).toBeLessThan(0.05);
  });

  it('never accuses a verified pull', () => {
    const meas = survey({ id: 'ac', by: 0.25 }).map((m) => (m.id === 'ac' ? { ...m, verified: true } : m));
    const s = findSuspects(pts, meas, []);
    expect(s.map((x) => x.id)).not.toContain('ac');
  });

  it('heals a wrong side that meets an independent cross-check, and accuses nobody', () => {
    // F and C are each fixed by two pulls (to A and B), so each side is a choice: F's was
    // right, C's wrong. E is pulled to A, B, F and C — all true distances — and cannot agree
    // with both F and a mirrored C. A wrong side only shows where it meets points placed
    // independently of it; a point placed only from C would simply follow it into the mirror.
    const truth = { A: { x: 0, y: 0 }, B: { x: 10, y: 0 }, F: { x: 2, y: 6 }, C: { x: 4, y: 3 }, E: { x: 7, y: 4 } };
    type T = keyof typeof truth;
    const t = (p: T, q: T) => Math.hypot(truth[p].x - truth[q].x, truth[p].y - truth[q].y);
    const pairs: [T, T][] = [['A', 'B'], ['A', 'F'], ['B', 'F'], ['A', 'C'], ['B', 'C'], ['A', 'E'], ['B', 'E'], ['F', 'E'], ['C', 'E']];
    const meas = pairs.map(([p, q]) => M(`${p}${q}`, p, q, t(p, q)));
    const order = [P('A'), P('B'), P('F', { side: 1 }), P('C', { side: -1 }), P('E', { side: 1 })];
    // The adjustment itself carries C back across A–B: a wrong side that meets an independent
    // cross-check heals, and nothing — not a pull, not a side — is accused.
    const r = solveGarden(order, meas, []);
    expect(r.coords.get('C')!.y).toBeCloseTo(3, 3);
    expect(findSuspects(order, meas, [])).toEqual([]);
  });

  it('lets a verified pull win over an unverified pull of the same pair', () => {
    const meas = [...survey(), M('ac2', 'A', 'C', d(corners, 'A', 'C') + 0.3)];
    const s = solveGarden(pts, meas.map((m) => (m.id === 'ac' ? { ...m, verified: true } : m)), []);
    // The verified pull fits; the stray re-pull carries the whole disagreement.
    expect(s.measurementResiduals.get('ac')!).toBeLessThan(0.002);
    expect(s.measurementResiduals.get('ac2')!).toBeCloseTo(0.3, 2);
  });
});

describe('global start', () => {
  // A baseline A–B and a rigid triangle P, Q, R held to it by three pulls, one from each corner:
  // rigid as a whole, yet no corner has two PLACED neighbours when the incremental placement
  // reaches it — the shape of a house tied to a garden baseline by three verified pulls.
  const truth = { A: { x: 0, y: 0 }, B: { x: 10, y: 0 }, P: { x: 3, y: 5 }, Q: { x: 7, y: 6 }, R: { x: 5, y: 9 } };
  type T = keyof typeof truth;
  const t = (p: T, q: T) => Math.hypot(truth[p].x - truth[q].x, truth[p].y - truth[q].y);
  // Three pulls hold the triangle, and one more (B–R) makes the shape unique: with exactly as
  // many pulls as unknowns, a network can close in more than one shape.
  const pairs: [T, T][] = [['A', 'B'], ['P', 'Q'], ['Q', 'R'], ['P', 'R'], ['A', 'P'], ['B', 'Q'], ['A', 'R'], ['B', 'R']];
  const meas = pairs.map(([p, q]) => M(`${p}${q}`, p, q, t(p, q)));
  const pts = [P('A'), P('B'), P('P'), P('Q'), P('R')];

  it('places a rigid cluster no single point can be placed into', () => {
    const r = solveGarden(pts, meas, []);
    expect(r.placed.sort()).toEqual(['A', 'B', 'P', 'Q', 'R']);
    // Every pull is met to within tape noise. (Where the shape itself is weakly determined —
    // long, near-parallel pulls — tape noise allows it to sit a little off the truth; more
    // cross distances, not more iterations, are what pin it.)
    expect(Math.max(...r.measurementResiduals.values())).toBeLessThan(0.01);
  });
});

describe('adding a point to a real survey', () => {
  // A surveyed garden whose tape disagrees by a few cm, so it is solved from a global start. The
  // palm hangs on two distances: it can say nothing about where anything else is. It once turned
  // the whole garden over and took the misfit from 1 cm to 12.
  const sides: [string, 1 | -1 | null][] = [
    ['terraceSW', null], ['poolWest', null], ['poolNW', -1], ['poolNE', -1], ['pillarSE', -1], ['poolSW', -1],
    ['mainSW', 1], ['mainSE', -1], ['kitchenSW', -1], ['kitchenSE', 1], ['pillarNE', 1], ['terraceNW', -1], ['poolSE', -1],
  ];
  const pull = (a: string, b: string, cm: number, verified = false): SolveMeasurement => ({ id: `${a}-${b}-${cm}`, a, b, d: cm / 100, verified });
  const tape = [
    pull('poolWest', 'terraceSW', 961), pull('poolNE', 'poolNW', 491), pull('poolWest', 'poolNW', 231, true),
    pull('poolNW', 'pillarSE', 287), pull('pillarSE', 'terraceSW', 713), pull('poolSW', 'terraceSW', 1343),
    pull('poolSW', 'poolWest', 938), pull('poolNW', 'mainSW', 428), pull('poolNW', 'mainSE', 674),
    pull('mainSE', 'mainSW', 600, true), pull('pillarSE', 'mainSE', 915), pull('kitchenSE', 'kitchenSW', 314, true),
    pull('kitchenSE', 'mainSW', 98, true), pull('kitchenSW', 'poolNW', 645, true), pull('poolNW', 'mainSW', 429),
    pull('poolNE', 'mainSE', 423), pull('poolNE', 'mainSW', 702), pull('kitchenSW', 'pillarNE', 443, true),
    pull('pillarNE', 'kitchenSE', 404, true), pull('pillarNE', 'poolWest', 382, true), pull('pillarNE', 'poolNW', 287),
    pull('pillarNE', 'pillarSE', 34, true), pull('poolNW', 'terraceNW', 781), pull('terraceNW', 'pillarNE', 541),
    pull('terraceSW', 'kitchenSW', 811, true), pull('poolWest', 'mainSW', 653, true),
    pull('poolSE', 'poolNE', 1169), pull('poolSE', 'poolNW', 1267),
  ];
  const assumed: SolveConstraint[] = [
    { id: 'square', kind: 'right-angle', points: ['poolNW', 'poolNE', 'poolWest'] },
    { id: 'wall', kind: 'colinear', points: ['kitchenSW', 'mainSW', 'kitchenSE', 'mainSE'] },
  ];
  const palmTape = [pull('palm', 'poolWest', 908), pull('palm', 'poolSW', 403)];
  const garden = (stored?: Map<string, XY>) => sides.map(([id, side]) => P(id, { side, ...stored?.get(id) }));
  /** The map as stored before the palm, the house lying the given way round. The pool's SW corner
   *  hangs on the baseline alone, on the side chosen for it, whichever way the house lies. */
  const storedMap = (north: 1 | -1) => {
    const any = solveGarden(garden(), tape, assumed).coords;
    const turn = Math.sign(any.get('mainSE')!.y) === north ? 1 : -1;
    const guess = new Map([...any].map(([id, c]) => [id, { x: c.x, y: id === 'poolSW' ? c.y : turn * c.y }]));
    return solveGarden(garden(guess), tape, assumed);
  };

  it.each([1, -1] as const)('moves nothing else, whichever way round the map lies (%i)', (north) => {
    const before = storedMap(north);
    expect(Math.sign(before.coords.get('mainSE')!.y)).toBe(north);
    expect(before.rms).toBeLessThan(0.015);
    for (const side of [1, -1, null] as const) {
      const after = solveGarden([...garden(before.coords), P('palm', { side })], [...tape, ...palmTape], assumed);
      for (const [id, c] of before.coords) {
        expect(Math.hypot(after.coords.get(id)!.x - c.x, after.coords.get(id)!.y - c.y), id).toBeLessThan(0.001);
      }
      expect(after.coords.has('palm')).toBe(side !== null);
    }
  });

  it('turns a map back that lies against the sides chosen from the baseline', () => {
    // The palms tie into the pool corner here: a second cluster, meeting the house only in the
    // baseline. Both were stored upside down, which the chosen sides of the corner and palm deny.
    const right = storedMap(1);
    const all = [...tape, ...palmTape, pull('palm', 'terraceSW', 978), pull('palmW', 'palm', 592), pull('palmW', 'terraceSW', 662)];
    const withPalms = (stored: Map<string, XY>) =>
      solveGarden([...garden(stored), P('palm', { side: -1, ...stored.get('palm') }), P('palmW', { side: -1, ...stored.get('palmW') })], all, assumed);
    const good = withPalms(right.coords);
    const upsideDown = new Map([...good.coords].map(([id, c]) => [id, { x: c.x, y: -c.y }]));
    const healed = withPalms(upsideDown);
    expect(good.rms).toBeLessThan(0.03);
    for (const [id, c] of good.coords) {
      expect(Math.hypot(healed.coords.get(id)!.x - c.x, healed.coords.get(id)!.y - c.y), id).toBeLessThan(0.001);
    }
    expect(healed.coords.get('mainSE')!.y).toBeGreaterThan(0);
    expect(healed.coords.get('poolSW')!.y).toBeLessThan(0);
  });

  it('suggests a reading near the taped one, not one from the far side of the mirror', () => {
    // Two palms more, and a palm triangle that does not close (by some 25 cm).
    const before = storedMap(1);
    const pts = [...garden(before.coords), P('palm', { side: -1 }), P('palmW', { side: -1 })];
    const all = [...tape, ...palmTape, pull('palmW', 'palm', 592), pull('palm', 'terraceSW', 978), pull('terraceSW', 'palmW', 662)];
    const suspects = findSuspects(pts, all, assumed);
    expect(suspects.length).toBeGreaterThan(0);
    for (const s of suspects) expect(s.offBy, s.id).toBeLessThan(0.6);
  });

  it('keeps every two-distance point on its chosen side', () => {
    const { coords } = storedMap(1);
    const side = (a: string, b: string, p: string) => sideOf(coords.get(a)!, coords.get(b)!, coords.get(p)!);
    expect(side('terraceSW', 'poolWest', 'poolSW')).toBe(-1);
    expect(side('poolNW', 'pillarNE', 'terraceNW')).toBe(-1);
    expect(side('poolNW', 'poolNE', 'poolSE')).toBe(-1);
    // Which makes the pool a pool: the side nobody taped comes out as long as the one opposite.
    expect(dist(coords.get('poolSW')!, coords.get('poolSE')!)).toBeCloseTo(4.91, 0);
  });
});

describe('flips — what the tape allows both ways', () => {
  it('turns the side although an unplaced point is taped to it', () => {
    const pts = [P('A'), P('B'), P('U'), P('C', { side: 1 }), P('H', { side: 1 })];
    const ms = [M('1', 'A', 'B', 10), M('2', 'A', 'C', 8), M('3', 'B', 'C', 8), M('4', 'A', 'H', 6), M('5', 'C', 'H', 6), M('6', 'U', 'H', 3)];
    const { coords } = solveGarden(pts, ms, []);
    const flip = findFlips(pts, ms, [], coords)[0]!;
    expect(flip.points).toEqual(['H']);
    const turned = withFlip(pts, ms, flip, coords);
    const h = solveGarden(turned, ms, []).coords.get('H')!;
    expect(dist(h, coords.get('H')!)).toBeGreaterThan(1);
    expect(dist(h, turned[4] as XY)).toBeLessThan(0.001);
  });

  const at: Record<string, XY> = {
    A: { x: 0, y: 0 }, B: { x: 10, y: 0 }, C: { x: 10, y: 8 }, D: { x: 0, y: 8 },
    // A rigid group north of D–C, and one stake that hangs on it.
    E: { x: 2, y: 12 }, F: { x: 7, y: 13 }, G: { x: 5, y: 17 }, H: { x: 9, y: 18 },
  };
  const pull = (a: string, b: string, off = 0): SolveMeasurement => ({ id: a + b, a, b, d: dist(at[a]!, at[b]!) + off });
  const survey = (off = 0) => [
    ...['AB', 'AC', 'AD', 'BC', 'BD', 'CD', 'DE', 'CE', 'DF', 'CF', 'EF', 'EG', 'FG', 'DG', 'FH', 'GH'].map((k) => pull(k[0]!, k[1]!, k === 'DG' ? off : 0)),
  ];
  const points = Object.entries(at).map(([id, c]) => P(id, { side: id < 'C' ? null : 1, ...c }));

  it('finds the lone stake and the group, and never the frame', () => {
    const { coords } = solveGarden(points, survey(), []);
    expect(findFlips(points, survey(), [], coords)).toEqual([
      { across: ['F', 'G'], points: ['H'] },
      { across: ['C', 'D'], points: ['E', 'F', 'G', 'H'] },
      { across: ['A', 'B'], points: ['C', 'D', 'E', 'F', 'G', 'H'] },
    ]);
  });

  it('is held by a lock, and by an assumption that reaches outside the group', () => {
    const { coords } = solveGarden(points, survey(), []);
    const locked = points.map((p) => (p.id === 'E' ? { ...p, locked: true } : p));
    expect(findFlips(locked, survey(), [], coords).map((f) => f.points)).toEqual([['H']]);
    const line: SolveConstraint = { id: 'l', kind: 'parallel', points: ['A', 'B', 'G', 'H'] };
    expect(findFlips(points, survey(), [line], coords).map((f) => f.points.join(''))).not.toContain('H');
  });

  // With a slip in the group the solver goes looking from a global start, which knows no sides.
  // And a point the tape placed without asking has no side to go by at all.
  it.each([
    [0, true], [0.06, true], [0.2, true], [0, false], [0.06, false], [0.2, false],
  ])('mirrors exactly the group, keeps the fit, stays put, and undoes itself (slip %f m, sides %s)', (off, sided) => {
    const ms = survey(off);
    const asked = sided ? points : points.map((p) => ({ ...p, side: null }));
    const first = solveGarden(asked, ms, []);
    const pts = asked.map((p) => ({ ...p, x: null, y: null, ...first.coords.get(p.id) }));
    const base = solveGarden(pts, ms, []);
    expect(findFlips(pts, ms, [], base.coords).length).toBeGreaterThan(0);
    for (const flip of findFlips(pts, ms, [], base.coords)) {
      const turned = withFlip(pts, ms, flip, base.coords);
      const once = solveGarden(turned, ms, []);
      expect(once.rms).toBeCloseTo(base.rms, 5);
      for (const p of turned.filter((q) => base.coords.has(q.id))) expect(dist(once.coords.get(p.id)!, { x: p.x!, y: p.y! }), `${flip.points} ${p.id}`).toBeLessThan(0.002);
      const stored = turned.map((p) => ({ ...p, ...once.coords.get(p.id) }));
      const again = solveGarden(stored, ms, []);
      for (const [id, c] of once.coords) expect(dist(again.coords.get(id)!, c), id).toBeLessThan(0.002);
      const back = solveGarden(withFlip(stored, ms, flip, again.coords), ms, []);
      for (const [id, c] of base.coords) expect(dist(back.coords.get(id)!, c), id).toBeLessThan(0.004);
    }
  });
});

const dist = (p: XY, q: XY) => Math.hypot(p.x - q.x, p.y - q.y);
