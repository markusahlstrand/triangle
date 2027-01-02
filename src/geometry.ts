// ============================================================================
// The triangulation solver — PURE geometry, no kernel imports, no I/O. The
// garden module feeds it points + tape distances + constraints and writes the
// result back; this file never touches a database.
//
// Model (concept §2):
//   - The FIRST point (creation order) is the origin, fixed at (0,0).
//   - The SECOND point is the baseline: it sits on the +x axis (y = 0), its x
//     given by the measured origin→baseline distance.
//   - Every later point needs distances to ≥2 placed points. Two distances give
//     two mirror candidates — the point stays unplaced until a side is chosen
//     (side = sign of the cross product against its first two anchors) or a
//     third distance auto-resolves it.
//   - LOCKED points keep their stored coordinates; the adjustment moves the
//     others around them.
//   - After placement, a damped Gauss-Newton adjustment refines all free
//     coordinates against every distance and constraint. Constraints are
//     ASSUMPTIONS, so they enter at lower weight than tape measurements —
//     the solver will never bend real numbers far to satisfy one; the
//     constraint's own residual grows instead (concept §2).
// ============================================================================

export interface SolvePoint {
  id: string;
  locked: boolean;
  /** Mirror choice: sign of cross(anchorB−anchorA, P−anchorA); null = not chosen. */
  side: -1 | 1 | null;
  /** Stored coordinates (the last solve). Trusted as a position only when `locked`; otherwise they
   *  only settle which way round the survey lies when the tape cannot tell it from its mirror image. */
  x: number | null;
  y: number | null;
}

export interface SolveMeasurement {
  id: string;
  a: string;
  b: string;
  /** meters */
  d: number;
  /** Re-measured and confirmed by the owner: weighs more, and is never a suspect. */
  verified?: boolean;
}

export type SolveConstraint =
  | { id: string; kind: 'right-angle'; points: [string, string, string] } // [at, from, to]
  | { id: string; kind: 'parallel'; points: [string, string, string, string] } // seg a1→a2 ∥ b1→b2
  | { id: string; kind: 'equal-length'; points: [string, string, string, string] }
  | { id: string; kind: 'colinear'; points: string[] }; // ≥3 points on one line

export interface XY {
  x: number;
  y: number;
}

export interface MirrorChoice {
  id: string;
  anchors: [string, string];
  candidates: [XY, XY];
}

export interface SolveResult {
  coords: Map<string, XY>;
  placed: string[];
  /** Points the solver could not place, with how many usable distances they have. */
  unplaced: { id: string; distances: number }[];
  /** Points blocked on a mirror choice (exactly two distances, no side chosen). */
  needsSide: MirrorChoice[];
  /** Per measurement: |computed − taped| in meters (only when both ends placed). */
  measurementResiduals: Map<string, number>;
  /** Per constraint: displacement-equivalent residual in meters (only when all points placed). */
  constraintResiduals: Map<string, number>;
  /** Root-mean-square of all measurement residuals, meters. */
  rms: number;
}

const EPS = 1e-9;

/** Constraints are assumptions, not measurements — they pull with half the weight. */
const CONSTRAINT_WEIGHT = 0.5;
/** A pull the owner re-measured and confirmed pulls this many times harder than an ordinary one. */
const VERIFIED_WEIGHT = 4;

function dist(p: XY, q: XY): number {
  return Math.hypot(p.x - q.x, p.y - q.y);
}

/**
 * Intersect circles (centerA, rA) and (centerB, rB). Returns the two solutions
 * (identical when tangent). When the circles do not meet — the tape numbers are
 * inconsistent — returns the nearest-approach point on the center line for
 * both, so the point still lands somewhere sensible and the residual reports
 * the disagreement instead of the point silently vanishing.
 */
export function circleIntersection(a: XY, ra: number, b: XY, rb: number): [XY, XY] {
  const d = dist(a, b);
  if (d < EPS) {
    // Coincident centers: no geometry to work with; drop the point on top.
    return [
      { x: a.x + ra, y: a.y },
      { x: a.x - ra, y: a.y },
    ];
  }
  const ux = (b.x - a.x) / d;
  const uy = (b.y - a.y) / d;
  // Along-axis coordinate of the crossing.
  const along = (ra * ra - rb * rb + d * d) / (2 * d);
  const h2 = ra * ra - along * along;
  if (h2 <= 0) {
    // No intersection (too far apart or one inside the other): nearest approach.
    const p = { x: a.x + ux * along, y: a.y + uy * along };
    return [p, { ...p }];
  }
  const h = Math.sqrt(h2);
  return [
    { x: a.x + ux * along - uy * h, y: a.y + uy * along + ux * h },
    { x: a.x + ux * along + uy * h, y: a.y + uy * along - ux * h },
  ];
}

function cross(o: XY, a: XY, b: XY): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/** The side (−1 | 1) point p lies on relative to the directed line a→b. */
export function sideOf(a: XY, b: XY, p: XY): -1 | 1 {
  return cross(a, b, p) >= 0 ? 1 : -1;
}

/** P reflected in the line a→b — the other point at the same two distances. */
function mirrored(a: XY, b: XY, p: XY): XY {
  const ux = b.x - a.x;
  const uy = b.y - a.y;
  const t = ((p.x - a.x) * ux + (p.y - a.y) * uy) / Math.max(ux * ux + uy * uy, EPS);
  return { x: 2 * (a.x + t * ux) - p.x, y: 2 * (a.y + t * uy) - p.y };
}

interface DistanceTo {
  anchor: string;
  d: number;
}

/**
 * Solve the whole garden. `points` MUST be in creation order — the first two
 * define the coordinate frame (concept §2).
 */
export function solveGarden(
  points: SolvePoint[],
  measurements: SolveMeasurement[],
  constraints: SolveConstraint[],
): SolveResult {
  // Placing one point at a time from two placed neighbours is exact while the tape agrees, but
  // a network can be rigid without any point having two placed neighbours in turn (two rigid
  // clusters held by three pulls between them), and one bad pull early in the order sends every
  // later side choice the wrong way, past where the adjustment can pull it back. So when the
  // incremental placement leaves anything unplaced or the tape disagrees, also start from a
  // GLOBAL guess — every point at once, from all the distances (classical MDS over the
  // shortest-path distances), in both mirror images — and keep whichever result places the
  // most points and fits the tape best.
  const incremental = solveFrom(points, measurements, constraints);
  const worst = Math.max(0, ...incremental.measurementResiduals.values());
  const allPlaced = incremental.placed.length + incremental.needsSide.length === placeable(points, measurements);
  if (allPlaced && worst <= GLOBAL_FALLBACK_M) return incremental;
  // A global guess does not know which way round a group lay that hangs on two points: both ways
  // fit the same. So the map as it was is a start too, and it stands unless another fits better.
  const wanted = intendedMap(points, measurements);
  const found = solveGlobally(points, measurements, constraints, incremental, wanted);
  // With a locked point the stored map needs no reading: the lock holds it one way round.
  const start = points.some((p) => p.locked)
    ? new Map(points.flatMap((p) => (p.x === null || p.y === null ? [] : [[p.id, { x: p.x, y: p.y }] as const])))
    : wanted;
  return start.size > 0 ? betterOf(solveFrom(points, measurements, constraints, start), found) : found;
}

/** The best placement from every start that does not rely on placing one point at a time. */
function solveGlobally(
  points: SolvePoint[],
  measurements: SolveMeasurement[],
  constraints: SolveConstraint[],
  incremental: SolveResult,
  wanted: Map<string, XY>,
): SolveResult {
  // What hangs on two distances says nothing about where the others are, but it does shift the
  // global guess for all of them, enough to walk the survey into a worse fit. The same goes for
  // two clusters that meet only in the baseline. So solve each rigid cluster by itself, put them
  // together the way round the map has them, and hang the rest on that.
  const clusters = clustersOf(points, measurements, constraints);
  const held = clusters.map((c) =>
    c.length === points.length - 2
      ? solveAnyStart(points, measurements, constraints, incremental) // nothing hangs: the cluster is the survey
      : solveAnyStart([...points.slice(0, 2), ...c], measurements, constraints),
  );
  const seeds = new Map<string, XY>();
  clusters.forEach((c, i) => facing(c, held[i]!.coords, wanted).forEach((at, id) => seeds.set(id, at)));
  const hung = solveFrom(points, measurements, constraints, seeds);
  const everyone = hung.placed.length + hung.needsSide.length === placeable(points, measurements);
  // The clusters fit together about as well as they fit alone: no other start will do better.
  if (everyone && fitOf(hung) <= 1.1 * held.reduce((t, h) => t + fitOf(h), 0) + FIT_TIE_M2) return hung;

  const best = betterOf(hung, solveAnyStart(points, measurements, constraints, incremental));
  if (best === hung) return hung;
  // Another start won: turn its clusters the way the map has them, if the tape allows it.
  const turned = new Map<string, XY>();
  for (const c of clusters) facing(c, best.coords, wanted).forEach((at, id) => turned.set(id, at));
  if ([...turned].every(([id, at]) => at.y === best.coords.get(id)!.y)) return best;
  return betterOf(solveFrom(points, measurements, constraints, turned), best);
}

/** `b` only when it places more points or fits genuinely better; a tie stays with `a`. */
function betterOf(a: SolveResult, b: SolveResult): SolveResult {
  if (b.placed.length !== a.placed.length) return b.placed.length > a.placed.length ? b : a;
  return fitOf(b) < fitOf(a) - FIT_TIE_M2 ? b : a;
}

/** The best of the incremental placement and the two global starts. */
function solveAnyStart(
  points: SolvePoint[],
  measurements: SolveMeasurement[],
  constraints: SolveConstraint[],
  incremental: SolveResult = solveFrom(points, measurements, constraints),
): SolveResult {
  const worst = Math.max(0, ...incremental.measurementResiduals.values());
  if (incremental.placed.length === points.length && worst <= GLOBAL_FALLBACK_M) return incremental;
  return globalSeeds(points, measurements).reduce(
    (best, seeds) => betterOf(best, solveFrom(points, measurements, constraints, seeds)),
    incremental,
  );
}

/**
 * The stored map, as the person means it. The tape cannot tell a cluster from its mirror image
 * across the baseline, so the stored map decides which one is shown: a survey never turns over
 * because something was added to it. But a side chosen against the baseline itself does say which
 * way is up, so a stored map that contradicts those choices is read turned over.
 */
function intendedMap(points: SolvePoint[], measurements: SolveMeasurement[]): Map<string, XY> {
  if (points.some((p) => p.locked)) return new Map(); // locked points already hold the survey one way round
  const [origin, baseline] = points;
  const tapedTo = (id: string, other: string) =>
    measurements.some((m) => m.d > 0 && ((m.a === id && m.b === other) || (m.b === id && m.a === other)));
  let agree = 0;
  const map = new Map<string, XY>();
  for (const p of points.slice(2)) {
    if (p.x === null || p.y === null) continue;
    map.set(p.id, { x: p.x, y: p.y });
    if (p.side !== null && tapedTo(p.id, origin!.id) && tapedTo(p.id, baseline!.id)) agree += Math.sign(p.y) * p.side;
  }
  if (agree < 0) for (const [id, at] of map) map.set(id, { x: at.x, y: -at.y });
  return map;
}

/** A cluster's positions, or their mirror image across the baseline — whichever is nearer the map. */
function facing(cluster: SolvePoint[], coords: Map<string, XY>, map: Map<string, XY>): Map<string, XY> {
  const own = new Map(cluster.filter((p) => coords.has(p.id)).map((p) => [p.id, coords.get(p.id)!]));
  // |c − m|² against |mirror(c) − m|² differ only by the cross term in y.
  let along = 0;
  for (const [id, c] of own) along += c.y * (map.get(id)?.y ?? 0);
  return along < 0 ? new Map([...own].map(([id, c]) => [id, { x: c.x, y: -c.y }])) : own;
}

/**
 * The core, without the two frame points, split into the clusters that hold together by
 * themselves: taped to each other, or in one constraint, without going through the frame.
 */
function clustersOf(points: SolvePoint[], measurements: SolveMeasurement[], constraints: SolveConstraint[]): SolvePoint[][] {
  const frame = new Set(points.slice(0, 2).map((p) => p.id));
  const inner = coreOf(points, measurements, constraints).filter((p) => !frame.has(p.id));
  const group = new Map(inner.map((p) => [p.id, p.id]));
  const join = (ids: string[]) => {
    const own = ids.filter((id) => group.has(id)).map((id) => group.get(id)!);
    for (const [id, g] of group) if (own.includes(g)) group.set(id, own[0]!);
  };
  for (const m of measurements) if (m.d > 0) join([m.a, m.b]);
  for (const c of constraints) join(c.points);
  return [...new Set(group.values())].map((g) => inner.filter((p) => group.get(p.id) === g));
}

/** Fits closer than this (m², summed) are the same fit — typically a survey and its mirror image. */
const FIT_TIE_M2 = 1e-6;

/**
 * The points that hold each other in place: what is left after repeatedly taking away every
 * point with at most two taped neighbours. The frame (the first two points), locked points and
 * points in a constraint always stay.
 */
function coreOf(points: SolvePoint[], measurements: SolveMeasurement[], constraints: SolveConstraint[]): SolvePoint[] {
  const keep = new Set([...points.slice(0, 2).map((p) => p.id), ...constraints.flatMap((c) => c.points as string[])]);
  let core = points;
  for (;;) {
    const ids = new Set(core.map((p) => p.id));
    const nbrs = new Map(core.map((p) => [p.id, new Set<string>()]));
    for (const m of measurements) {
      if (!ids.has(m.a) || !ids.has(m.b) || m.a === m.b || !(m.d > 0)) continue;
      nbrs.get(m.a)!.add(m.b);
      nbrs.get(m.b)!.add(m.a);
    }
    const next = core.filter((p) => p.locked || keep.has(p.id) || nbrs.get(p.id)!.size > 2);
    if (next.length === core.length) return core;
    core = next;
  }
}

/** Below this worst residual the incremental placement is trusted as it stands. */
const GLOBAL_FALLBACK_M = 0.02;

/** Points with at least two distinct taped neighbours — the most any placement can place. */
function placeable(points: SolvePoint[], measurements: SolveMeasurement[]): number {
  const ids = new Set(points.map((p) => p.id));
  const nbrs = new Map<string, Set<string>>();
  for (const m of measurements) {
    if (!ids.has(m.a) || !ids.has(m.b) || m.a === m.b || !(m.d > 0)) continue;
    (nbrs.get(m.a) ?? nbrs.set(m.a, new Set()).get(m.a)!).add(m.b);
    (nbrs.get(m.b) ?? nbrs.set(m.b, new Set()).get(m.b)!).add(m.a);
  }
  return points.filter((p, i) => i < 2 || p.locked || (nbrs.get(p.id)?.size ?? 0) >= 2).length;
}

/** The weighted misfit a solve leaves — what "fits best" compares. */
function fitOf(r: SolveResult): number {
  let s = 0;
  for (const v of r.measurementResiduals.values()) s += v * v;
  for (const v of r.constraintResiduals.values()) s += (CONSTRAINT_WEIGHT * v) ** 2;
  return s;
}

/**
 * A rough position for every point reachable from the origin, at once: classical MDS over the
 * shortest-path distances of the tape network, turned into the survey's frame (origin at 0,0,
 * baseline on +x). Returned in BOTH mirror images — the tape cannot tell them apart; the
 * adjustment and the side choices can.
 */
export function globalSeeds(points: SolvePoint[], measurements: SolveMeasurement[]): Map<string, XY>[] {
  const ids = points.map((p) => p.id);
  const n = ids.length;
  if (n < 3) return [];
  const at = new Map(ids.map((id, i) => [id, i]));
  const D: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 0 : Infinity)));
  for (const m of measurements) {
    const i = at.get(m.a);
    const j = at.get(m.b);
    if (i === undefined || j === undefined || i === j || !(m.d > 0)) continue;
    D[i]![j] = D[j]![i] = Math.min(D[i]![j]!, m.d);
  }
  for (let k = 0; k < n; k++)
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++) if (D[i]![k]! + D[k]![j]! < D[i]![j]!) D[i]![j] = D[i]![k]! + D[k]![j]!;
  const S = ids.map((_, i) => i).filter((i) => Number.isFinite(D[0]![i]!));
  if (S.length < 3) return [];
  const m = S.length;
  // B = −½ J D² J, the Gram matrix of centred positions.
  const D2 = S.map((i) => S.map((j) => D[i]![j]! ** 2));
  const rowMean = D2.map((r) => r.reduce((a, b) => a + b, 0) / m);
  const all = rowMean.reduce((a, b) => a + b, 0) / m;
  const Bm = D2.map((r, i) => r.map((v, j) => -0.5 * (v - rowMean[i]! - rowMean[j]! + all)));
  const eig = (deflate: number[][]): [number[], number] => {
    let v = Array.from({ length: m }, (_, i) => Math.sin(i + 1) + 0.5);
    let lambda = 0;
    for (let it = 0; it < 200; it++) {
      const w = Bm.map((r) => r.reduce((a, b, j) => a + b * v[j]!, 0));
      for (const [u, l] of deflate.map((u) => [u, u.reduce((a, b, j) => a + b * w[j]!, 0)] as const)) {
        for (let j = 0; j < m; j++) w[j]! -= l * u[j]!;
      }
      const norm = Math.hypot(...w);
      if (norm < EPS) break;
      lambda = norm;
      v = w.map((x) => x / norm);
    }
    return [v, lambda];
  };
  const [v1, l1] = eig([]);
  const [v2, l2] = eig([v1]);
  const raw = S.map((_, k) => ({ x: v1[k]! * Math.sqrt(l1), y: v2[k]! * Math.sqrt(Math.max(l2, 0)) }));
  // Into the survey's frame: origin to (0,0), baseline onto +x.
  const o = raw[0]!;
  const bIdx = S.indexOf(1);
  const angle = bIdx >= 0 ? Math.atan2(raw[bIdx]!.y - o.y, raw[bIdx]!.x - o.x) : 0;
  const [c, s] = [Math.cos(-angle), Math.sin(-angle)];
  const framed = raw.map((p) => ({ x: (p.x - o.x) * c - (p.y - o.y) * s, y: (p.x - o.x) * s + (p.y - o.y) * c }));
  const asMap = (flip: 1 | -1) => new Map(S.map((i, k) => [ids[i]!, { x: framed[k]!.x, y: flip * framed[k]!.y }]));
  return [asMap(1), asMap(-1)];
}

function solveFrom(
  points: SolvePoint[],
  measurements: SolveMeasurement[],
  constraints: SolveConstraint[],
  seeds?: Map<string, XY>,
): SolveResult {
  const byId = new Map(points.map((p) => [p.id, p]));

  // Average duplicate tape pulls over the same pair (a re-measure refines, not stacks).
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  // A pair with a verified pull is fixed by its verified pulls alone: an unverified pull of
  // the same pair still reports its own residual, but no longer drags the average.
  const usable = measurements.filter((m) => byId.has(m.a) && byId.has(m.b) && m.a !== m.b && m.d > 0);
  const verifiedPairs = new Set(usable.filter((m) => m.verified).map((m) => pairKey(m.a, m.b)));
  const pairDist = new Map<string, number[]>();
  for (const m of usable) {
    const key = pairKey(m.a, m.b);
    if (verifiedPairs.has(key) && !m.verified) continue;
    (pairDist.get(key) ?? pairDist.set(key, []).get(key)!).push(m.d);
  }
  const distOf = (a: string, b: string): number | null => {
    const ds = pairDist.get(pairKey(a, b));
    return ds ? ds.reduce((s, v) => s + v, 0) / ds.length : null;
  };
  const neighboursOf = (id: string): DistanceTo[] => {
    const seen = new Set<string>();
    const out: DistanceTo[] = [];
    for (const m of measurements) {
      const other = m.a === id ? m.b : m.b === id ? m.a : null;
      if (!other || !byId.has(other) || seen.has(other)) continue;
      seen.add(other);
      const d = distOf(id, other);
      if (d !== null) out.push({ anchor: other, d });
    }
    return out;
  };

  const coords = new Map<string, XY>();
  const needsSide: MirrorChoice[] = [];
  const order = new Map(points.map((p, i) => [p.id, i]));

  // Locked points are placed first, at their stored coordinates, and never move.
  for (const p of points) {
    if (p.locked && p.x !== null && p.y !== null) coords.set(p.id, { x: p.x, y: p.y });
  }

  // The frame: origin at (0,0); baseline on the +x axis at the taped distance.
  const origin = points[0];
  const baseline = points[1];
  if (origin && !coords.has(origin.id)) coords.set(origin.id, { x: 0, y: 0 });
  if (origin && baseline && !coords.has(baseline.id)) {
    const d = distOf(origin.id, baseline.id);
    if (d !== null) coords.set(baseline.id, { x: d, y: 0 });
  }

  // A global start: every point with two or more taped neighbours begins at its seed, and the
  // adjustment below does the rest. A point with EXACTLY two neighbours is where a side is a real
  // choice — the seed is put on the side the person chose, the one fact the tape cannot give.
  if (seeds) {
    for (const p of points) {
      const ns = neighboursOf(p.id).length;
      if (coords.has(p.id) || !seeds.has(p.id) || ns < 2) continue;
      // Two distances and no side chosen: that point waits for the person, as it always has.
      if (ns === 2 && p.side === null) continue;
      coords.set(p.id, { ...seeds.get(p.id)! });
    }
    for (const p of points) {
      const ns = neighboursOf(p.id);
      if (p.locked || p.side === null || ns.length !== 2 || !coords.has(p.id)) continue;
      const [a, b] = ns.sort((m, n) => order.get(m.anchor)! - order.get(n.anchor)!);
      const A = coords.get(a!.anchor);
      const B = coords.get(b!.anchor);
      const P = coords.get(p.id)!;
      if (!A || !B || sideOf(A, B, P) === p.side) continue;
      coords.set(p.id, mirrored(A, B, P));
    }
  }

  // Two-distance points with no side, met on a global start: offered after the adjustment.
  const waiting = new Set<string>();

  // Incremental trilateration until nothing more places.
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const p of points) {
      if (coords.has(p.id)) continue;
      const placedNs = neighboursOf(p.id)
        .filter((n) => coords.has(n.anchor))
        .sort((m, n) => order.get(m.anchor)! - order.get(n.anchor)!);
      if (placedNs.length < 2) continue;

      const [nA, nB] = [placedNs[0]!, placedNs[1]!];
      // From a global start the anchors sit at rough positions, where two circles can look
      // tangent: a two-distance point with no side chosen still waits for the person.
      if (seeds && p.side === null && neighboursOf(p.id).length === 2) {
        waiting.add(p.id);
        continue;
      }
      const A = coords.get(nA.anchor)!;
      const B = coords.get(nB.anchor)!;
      const [c1, c2] = circleIntersection(A, nA.d, B, nB.d);
      const ambiguous = dist(c1, c2) > 0.01; // > 1 cm apart

      let chosen: XY | null = null;
      if (placedNs.length >= 3 && ambiguous) {
        // A third distance settles the mirror on its own.
        const fit = (c: XY) =>
          placedNs.slice(2).reduce((s, n) => s + Math.abs(dist(c, coords.get(n.anchor)!) - n.d), 0);
        chosen = fit(c1) <= fit(c2) ? c1 : c2;
      } else if (!ambiguous) {
        chosen = c1;
      } else if (p.side !== null) {
        chosen = sideOf(A, B, c1) === p.side ? c1 : c2;
      } else {
        // Once per point, however many passes the loop takes.
        if (!needsSide.some((n) => n.id === p.id)) {
          needsSide.push({ id: p.id, anchors: [nA.anchor, nB.anchor], candidates: [c1, c2] });
        }
        continue;
      }
      coords.set(p.id, chosen);
      progressed = true;
    }
  }

  // ── Least-squares adjustment ──────────────────────────────────────────────
  // Free variables: every placed point's coordinates, except the origin (fully
  // fixed), the baseline's y (fixed — it defines the axis), and locked points.
  const vars: { id: string; axis: 'x' | 'y' }[] = [];
  for (const p of points) {
    if (!coords.has(p.id) || p.locked) continue;
    if (origin && p.id === origin.id) continue;
    vars.push({ id: p.id, axis: 'x' });
    if (!(baseline && p.id === baseline.id)) vars.push({ id: p.id, axis: 'y' });
  }

  type ResidualFn = () => number;
  const residualFns: { fn: ResidualFn; weight: number; of: readonly string[] }[] = [];
  const measResidual = new Map<string, ResidualFn>();
  const consResidual = new Map<string, ResidualFn>();

  for (const [key, ds] of pairDist) {
    const [a, b] = key.split('|') as [string, string];
    if (!coords.has(a) || !coords.has(b)) continue;
    const d = ds.reduce((s, v) => s + v, 0) / ds.length;
    residualFns.push({
      fn: () => dist(coords.get(a)!, coords.get(b)!) - d,
      weight: verifiedPairs.has(key) ? VERIFIED_WEIGHT : 1,
      of: [a, b],
    });
    // The FIT uses the pair average, but each tape pull REPORTS against its own
    // number — two disagreeing pulls of the same pair must both show it.
    for (const m of measurements) {
      if (pairKey(m.a, m.b) === key) {
        measResidual.set(m.id, () => dist(coords.get(a)!, coords.get(b)!) - m.d);
      }
    }
  }

  const seg = (a: string, b: string): XY => {
    const pa = coords.get(a)!;
    const pb = coords.get(b)!;
    return { x: pb.x - pa.x, y: pb.y - pa.y };
  };
  const len = (v: XY) => Math.hypot(v.x, v.y);

  for (const c of constraints) {
    if (c.points.some((id) => !coords.has(id))) continue;
    const fns: ResidualFn[] = [];
    if (c.kind === 'right-angle') {
      const [at, from, to] = c.points;
      fns.push(() => {
        const u = seg(at, from);
        const v = seg(at, to);
        return (u.x * v.x + u.y * v.y) / Math.max(len(u), len(v), EPS);
      });
    } else if (c.kind === 'parallel') {
      const [a1, a2, b1, b2] = c.points;
      fns.push(() => {
        const u = seg(a1, a2);
        const v = seg(b1, b2);
        return ((u.x * v.y - u.y * v.x) / Math.max(len(u) * len(v), EPS)) * Math.min(len(u), len(v));
      });
    } else if (c.kind === 'equal-length') {
      const [a1, a2, b1, b2] = c.points;
      fns.push(() => len(seg(a1, a2)) - len(seg(b1, b2)));
    } else {
      // colinear: each middle point's perpendicular distance from the end line.
      const ends = [c.points[0]!, c.points[c.points.length - 1]!] as const;
      for (const mid of c.points.slice(1, -1)) {
        fns.push(() => {
          const u = seg(ends[0], ends[1]);
          const w = seg(ends[0], mid);
          return (u.x * w.y - u.y * w.x) / Math.max(len(u), EPS);
        });
      }
    }
    for (const fn of fns) residualFns.push({ fn, weight: CONSTRAINT_WEIGHT, of: c.points });
    const all = fns;
    consResidual.set(c.id, () => Math.max(...all.map((f) => Math.abs(f())), 0));
  }

  if (vars.length > 0 && residualFns.length > 0) {
    gaussNewton(vars, coords, residualFns);
    // From a rough start the adjustment can carry a two-distance point across the line between
    // its anchors. The mirror fits the tape equally well, so only the chosen side tells: put the
    // point back on it, in creation order (an anchor may be such a point itself), and adjust again.
    let crossed = false;
    for (const p of points) {
      if (p.locked || p.side === null || !coords.has(p.id) || p === origin || p === baseline) continue;
      const ns = neighboursOf(p.id).filter((n) => coords.has(n.anchor));
      if (ns.length !== 2) continue;
      const [a, b] = ns.sort((m, n) => order.get(m.anchor)! - order.get(n.anchor)!);
      const A = coords.get(a!.anchor);
      const B = coords.get(b!.anchor);
      const P = coords.get(p.id)!;
      if (!A || !B || sideOf(A, B, P) === p.side) continue;
      coords.set(p.id, mirrored(A, B, P));
      crossed = true;
    }
    if (crossed) gaussNewton(vars, coords, residualFns);
  }

  // The points that waited on a global start: their two candidates, from where the adjusted
  // anchors finally are.
  for (const id of waiting) {
    const [nA, nB] = neighboursOf(id)
      .filter((n) => coords.has(n.anchor))
      .sort((m, n) => order.get(m.anchor)! - order.get(n.anchor)!);
    if (!nA || !nB) continue;
    const [c1, c2] = circleIntersection(coords.get(nA.anchor)!, nA.d, coords.get(nB.anchor)!, nB.d);
    needsSide.push({ id, anchors: [nA.anchor, nB.anchor], candidates: [c1, c2] });
  }

  // ── Report ────────────────────────────────────────────────────────────────
  const measurementResiduals = new Map<string, number>();
  for (const [id, fn] of measResidual) measurementResiduals.set(id, Math.abs(fn()));
  const constraintResiduals = new Map<string, number>();
  for (const [id, fn] of consResidual) constraintResiduals.set(id, fn());

  const placed = points.filter((p) => coords.has(p.id)).map((p) => p.id);
  const pendingSide = new Set(needsSide.map((n) => n.id));
  const unplaced = points
    .filter((p) => !coords.has(p.id) && !pendingSide.has(p.id))
    .map((p) => ({ id: p.id, distances: neighboursOf(p.id).length }));

  const resids = [...measurementResiduals.values()];
  const rms = resids.length ? Math.sqrt(resids.reduce((s, r) => s + r * r, 0) / resids.length) : 0;

  return { coords, placed, unplaced, needsSide, measurementResiduals, constraintResiduals, rms };
}

/**
 * Damped Gauss-Newton over the free coordinates, numeric Jacobian. The system
 * is tiny (a garden survey is tens of points), so a dense normal-equation
 * solve is plenty.
 */
function gaussNewton(
  vars: { id: string; axis: 'x' | 'y' }[],
  coords: Map<string, XY>,
  /** `of`: the points a residual depends on — moving any other leaves it unchanged. */
  residualFns: { fn: () => number; weight: number; of: readonly string[] }[],
): void {
  const n = vars.length;
  const touching = vars.map((v) => residualFns.flatMap((r, i) => (r.of.includes(v.id) ? [i] : [])));
  const get = (i: number) => coords.get(vars[i]!.id)![vars[i]!.axis];
  const set = (i: number, v: number) => {
    coords.get(vars[i]!.id)![vars[i]!.axis] = v;
  };
  const residuals = () => residualFns.map((r) => r.fn() * r.weight);

  let lambda = 1e-3;
  let cost = residuals().reduce((s, r) => s + r * r, 0);

  // Enough to walk in from a rough global start; a warm start converges in a handful and breaks early.
  for (let iter = 0; iter < 200; iter++) {
    const r0 = residuals();
    const m = r0.length;
    // Numeric Jacobian.
    const J: number[][] = Array.from({ length: m }, () => new Array<number>(n).fill(0));
    const h = 1e-7;
    for (let j = 0; j < n; j++) {
      const v0 = get(j);
      set(j, v0 + h);
      for (const i of touching[j]!) J[i]![j] = (residualFns[i]!.fn() * residualFns[i]!.weight - r0[i]!) / h;
      set(j, v0);
    }
    // Normal equations with LM damping: (JᵀJ + λI) δ = −Jᵀr
    const A: number[][] = Array.from({ length: n }, () => new Array<number>(n + 1).fill(0));
    for (let a = 0; a < n; a++) {
      for (let b = a; b < n; b++) {
        let s = 0;
        for (const i of touching[a]!) s += J[i]![a]! * J[i]![b]!;
        A[a]![b] = A[b]![a] = s + (a === b ? lambda : 0); // JᵀJ is symmetric
      }
      let s = 0;
      for (const i of touching[a]!) s += J[i]![a]! * r0[i]!;
      A[a]![n] = -s;
    }
    const delta = solveLinear(A, n);
    if (!delta) break;

    const before = vars.map((_, i) => get(i));
    for (let i = 0; i < n; i++) set(i, before[i]! + delta[i]!);
    const newCost = residuals().reduce((s, r) => s + r * r, 0);
    if (newCost < cost) {
      cost = newCost;
      lambda = Math.max(lambda / 3, 1e-9);
      const stepMax = Math.max(...delta.map(Math.abs));
      if (stepMax < 1e-10) break;
    } else {
      for (let i = 0; i < n; i++) set(i, before[i]!);
      lambda *= 10;
      if (lambda > 1e6) break;
    }
  }
}

/** Gaussian elimination with partial pivoting on an augmented [A|b] matrix. */
function solveLinear(A: number[][], n: number): number[] | null {
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(A[row]![col]!) > Math.abs(A[pivot]![col]!)) pivot = row;
    }
    if (Math.abs(A[pivot]![col]!) < EPS) return null;
    [A[col], A[pivot]] = [A[pivot]!, A[col]!];
    const pivotRow = A[col]!;
    for (let row = col + 1; row < n; row++) {
      const r = A[row]!;
      const f = r[col]! / pivotRow[col]!;
      if (f === 0) continue;
      for (let k = col; k <= n; k++) r[k]! -= f * pivotRow[k]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let row = n - 1; row >= 0; row--) {
    let s = A[row]![n]!;
    for (let k = row + 1; k < n; k++) s -= A[row]![k]! * x[k]!;
    x[row] = s / A[row]![row]!;
  }
  return x;
}

// ── Flips ───────────────────────────────────────────────────────────────────
// A point on two distances fits in two places, and so does a whole group that hangs on the rest
// by two points: mirrored in the line through those two, every distance and assumption in it
// reads the same. The tape cannot say which is right; only the person who was there can.

export interface Flip {
  /** The two points the group hangs on; they stay, and the group mirrors in the line between them. */
  across: [string, string];
  /** The points that move, together. */
  points: string[];
}

/** A group this close to its own mirror line (meters) has nowhere else to be. */
const FLIP_MIN_M = 0.01;

/**
 * Every group of placed points that can be mirrored without contradicting a distance or an
 * assumption, smallest first. The frame (the first two points) and locked points never move, so a
 * group holding one is not offered.
 */
export function findFlips(
  points: SolvePoint[],
  measurements: SolveMeasurement[],
  constraints: SolveConstraint[],
  coords: Map<string, XY>,
): Flip[] {
  const placed = points.filter((p) => coords.has(p.id));
  const fixed = new Set(points.filter((p, i) => i < 2 || p.locked).map((p) => p.id));
  const next = new Map(placed.map((p) => [p.id, new Set<string>()]));
  const tie = (ids: readonly string[]) => {
    for (const a of ids) for (const b of ids) if (a !== b) next.get(a)?.add(b);
  };
  for (const m of measurements) if (m.d > 0 && coords.has(m.a) && coords.has(m.b)) tie([m.a, m.b]);
  for (const c of constraints) if (c.points.every((id) => coords.has(id))) tie(c.points);

  const flips: Flip[] = [];
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const [a, b] = [placed[i]!.id, placed[j]!.id];
      const seen = new Set([a, b]);
      for (const start of next.get(a)!) {
        if (seen.has(start)) continue;
        seen.add(start);
        const group = [start];
        for (const id of group) {
          for (const n of next.get(id)!) {
            if (seen.has(n)) continue;
            seen.add(n);
            group.push(n);
          }
        }
        if (group.some((id) => fixed.has(id)) || !group.some((id) => next.get(b)!.has(id))) continue;
        const [A, B] = [coords.get(a)!, coords.get(b)!];
        if (dist(A, B) < FLIP_MIN_M) continue;
        if (!group.some((id) => dist(coords.get(id)!, mirrored(A, B, coords.get(id)!)) > FLIP_MIN_M)) continue;
        const own = new Set(group);
        flips.push({ across: [a, b], points: placed.filter((p) => own.has(p.id)).map((p) => p.id) });
      }
    }
  }
  return flips.sort((x, y) => x.points.length - y.points.length);
}

/**
 * The survey with one group mirrored: its stored positions, and the sides its points are read on,
 * which the mirror turns over. Solve this, and the map comes out flipped and stays so.
 */
export function withFlip(points: SolvePoint[], measurements: SolveMeasurement[], flip: Flip, coords: Map<string, XY>): SolvePoint[] {
  const [A, B] = [coords.get(flip.across[0])!, coords.get(flip.across[1])!];
  const at = new Map(coords);
  for (const id of flip.points) at.set(id, mirrored(A, B, coords.get(id)!));
  // A point the tape placed without asking has no side yet. Now the person has given one.
  const turned = points.map((p) => ({ ...p, ...at.get(p.id), side: p.side ?? (flip.points.includes(p.id) ? (1 as const) : null) }));
  return sidesAsPlaced(turned, measurements, [...flip.points, ...flip.across], at);
}

// ── Blunder detection ───────────────────────────────────────────────────────
// One bad tape pull (a misread, the wrong pair) does not stay in its own line: the
// adjustment spreads it over every neighbour, so the residuals around it all go amber
// and a right angle bends. Which one is it? Leave each observation out in turn and
// re-solve: the one whose absence lets the rest agree is the likely culprit, and the
// solve without it says what the tape should have read.

export interface Suspect {
  /** `side`: a point on the wrong one of its two mirror positions; `id` is the point. */
  kind: 'measurement' | 'constraint' | 'side';
  id: string;
  /** For a measurement: what the rest of the survey says the distance is, meters. */
  expected: number | null;
  /** How far the observation is from what the rest says, meters (a constraint: its residual unenforced). */
  offBy: number;
  /** The share of the survey's misfit that goes away without it, 0..1. */
  explains: number;
  /** The worst remaining measurement residual without it, meters. */
  worstWithout: number;
}

/** A misfit below this is tape noise — nothing worth accusing anyone of. */
const SUSPECT_FLOOR_M = 0.02;

function misfit(r: SolveResult): number {
  let s = 0;
  for (const v of r.measurementResiduals.values()) s += v * v;
  for (const v of r.constraintResiduals.values()) s += (CONSTRAINT_WEIGHT * v) ** 2;
  return s;
}

/**
 * Rank the observations most likely to be wrong, best first (at most `limit`). Empty when
 * the survey already agrees to within tape noise, or when no single observation explains
 * most of the misfit. An observation the survey cannot do without (leaving it out places
 * fewer points) is never accused: without redundancy there is nothing to check it against.
 */
export function findSuspects(
  points: SolvePoint[],
  measurements: SolveMeasurement[],
  constraints: SolveConstraint[],
  base: SolveResult = solveGarden(points, measurements, constraints),
  limit = 3,
): Suspect[] {
  const worst = Math.max(0, ...base.measurementResiduals.values(), ...base.constraintResiduals.values());
  if (worst <= SUSPECT_FLOOR_M) return [];
  const total = misfit(base);
  if (total <= 0) return [];

  const out: Suspect[] = [];
  const consider = (kind: Suspect['kind'], id: string, without: SolveResult, offBy: number, expected: number | null) => {
    if (without.placed.length < base.placed.length) return;
    const explains = 1 - misfit(without) / total;
    if (explains < 0.5 || offBy <= SUSPECT_FLOOR_M) return;
    const worstWithout = Math.max(0, ...without.measurementResiduals.values());
    out.push({ kind, id, expected, offBy, explains, worstWithout });
  };

  for (const m of measurements) {
    if (m.verified || !base.measurementResiduals.has(m.id)) continue;
    const others = measurements.filter((x) => x.id !== m.id);
    const without = solveGarden(sidesAsPlaced(points, others, [m.a, m.b], base.coords), others, constraints);
    const a = without.coords.get(m.a);
    const b = without.coords.get(m.b);
    if (!a || !b) continue;
    const expected = dist(a, b);
    consider('measurement', m.id, without, Math.abs(expected - m.d), expected);
  }
  for (const c of constraints) {
    if (!base.constraintResiduals.has(c.id)) continue;
    const others = constraints.filter((x) => x.id !== c.id);
    const without = solveGarden(points, measurements, others);
    // How badly the tape alone breaks this assumption, once nothing enforces it.
    consider('constraint', c.id, without, residualOf(c, without.coords) ?? 0, null);
  }
  // A point fixed by exactly two distances sits where its chosen side put it. Every pull
  // around it can be right and still disagree, if the side is the wrong one: flip it and see.
  for (const p of points) {
    if (p.side === null || p.locked || !base.coords.has(p.id)) continue;
    const flipped = points.map((q) => (q.id === p.id ? { ...q, side: (p.side === 1 ? -1 : 1) as -1 | 1, x: null, y: null } : q));
    const without = solveGarden(flipped, measurements, constraints);
    const from = base.coords.get(p.id)!;
    const to = without.coords.get(p.id);
    if (!to) continue;
    consider('side', p.id, without, dist(from, to), null);
  }
  // Equally good explanations (to the percent): the smaller slip of the tape first.
  const share = (x: Suspect) => Math.round(x.explains * 100);
  return out.sort((x, y) => share(y) - share(x) || x.offBy - y.offBy).slice(0, limit);
}

/**
 * A side is read against a point's first two placed neighbours. Leaving a pull out can change which
 * two those are, and the stored sign would then put the point in the mirror, hundreds of cm from
 * the tape. So re-read the side of the pull's ends from where the full survey has them.
 */
function sidesAsPlaced(points: SolvePoint[], measurements: SolveMeasurement[], ends: string[], coords: Map<string, XY>): SolvePoint[] {
  const order = new Map(points.map((p, i) => [p.id, i]));
  return points.map((p) => {
    if (p.side === null || !ends.includes(p.id)) return p;
    const ns = new Set<string>();
    for (const m of measurements) {
      if (m.a === p.id) ns.add(m.b);
      if (m.b === p.id) ns.add(m.a);
    }
    // Placed neighbours only, as the solver reads it.
    const [a, b] = [...ns].filter((id) => order.has(id) && coords.has(id)).sort((x, y) => order.get(x)! - order.get(y)!);
    const [A, B, at] = [a && coords.get(a), b && coords.get(b), coords.get(p.id)];
    return A && B && at ? { ...p, side: sideOf(A, B, at) } : p;
  });
}

/** A constraint's residual (meters, as the adjustment measures it) at the given coordinates. */
function residualOf(c: SolveConstraint, coords: Map<string, XY>): number | null {
  if (c.points.some((id) => !coords.has(id))) return null;
  const seg = (a: string, b: string): XY => {
    const pa = coords.get(a)!;
    const pb = coords.get(b)!;
    return { x: pb.x - pa.x, y: pb.y - pa.y };
  };
  const len = (v: XY) => Math.hypot(v.x, v.y);
  if (c.kind === 'right-angle') {
    const [at, from, to] = c.points;
    const u = seg(at, from);
    const v = seg(at, to);
    return Math.abs((u.x * v.x + u.y * v.y) / Math.max(len(u), len(v), EPS));
  }
  if (c.kind === 'parallel') {
    const [a1, a2, b1, b2] = c.points;
    const u = seg(a1, a2);
    const v = seg(b1, b2);
    return Math.abs(((u.x * v.y - u.y * v.x) / Math.max(len(u) * len(v), EPS)) * Math.min(len(u), len(v)));
  }
  if (c.kind === 'equal-length') {
    const [a1, a2, b1, b2] = c.points;
    return Math.abs(len(seg(a1, a2)) - len(seg(b1, b2)));
  }
  const ends = [c.points[0]!, c.points[c.points.length - 1]!] as const;
  let worst = 0;
  for (const mid of c.points.slice(1, -1)) {
    const u = seg(ends[0], ends[1]);
    const w = seg(ends[0], mid);
    worst = Math.max(worst, Math.abs((u.x * w.y - u.y * w.x) / Math.max(len(u), EPS)));
  }
  return worst;
}
