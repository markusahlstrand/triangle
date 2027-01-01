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
  /** Stored coordinates — only trusted when `locked`. */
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
  let best = incremental;
  const consider = (r: SolveResult) => {
    if (r.placed.length > best.placed.length || (r.placed.length === best.placed.length && fitOf(r) < fitOf(best) - FIT_TIE_M2)) {
      best = r;
    }
  };
  // A point hanging on two distances says nothing about where the others are, but it does shift
  // the global guess for all of them, enough to walk the whole survey into a worse fit or its
  // mirror image. So solve without such points first and hang them on the answer. Considered
  // before the full-network guesses, which must fit genuinely better to replace it.
  const core = coreOf(points, measurements, constraints);
  if (core.length < points.length && core.length >= 3) {
    consider(solveFrom(points, measurements, constraints, solveGarden(core, measurements, constraints).coords));
  }
  for (const seeds of globalSeeds(points, measurements)) consider(solveFrom(points, measurements, constraints, seeds));
  return best;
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
  const residualFns: { fn: ResidualFn; weight: number }[] = [];
  const measResidual = new Map<string, ResidualFn>();
  const consResidual = new Map<string, ResidualFn>();

  for (const [key, ds] of pairDist) {
    const [a, b] = key.split('|') as [string, string];
    if (!coords.has(a) || !coords.has(b)) continue;
    const d = ds.reduce((s, v) => s + v, 0) / ds.length;
    residualFns.push({
      fn: () => dist(coords.get(a)!, coords.get(b)!) - d,
      weight: verifiedPairs.has(key) ? VERIFIED_WEIGHT : 1,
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
    for (const fn of fns) residualFns.push({ fn, weight: CONSTRAINT_WEIGHT });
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
      const ns = neighboursOf(p.id);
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
  residualFns: { fn: () => number; weight: number }[],
): void {
  const n = vars.length;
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
      const r1 = residuals();
      set(j, v0);
      for (let i = 0; i < m; i++) J[i]![j] = (r1[i]! - r0[i]!) / h;
    }
    // Normal equations with LM damping: (JᵀJ + λI) δ = −Jᵀr
    const A: number[][] = Array.from({ length: n }, () => new Array<number>(n + 1).fill(0));
    for (let a = 0; a < n; a++) {
      for (let b = 0; b < n; b++) {
        let s = 0;
        for (let i = 0; i < m; i++) s += J[i]![a]! * J[i]![b]!;
        A[a]![b] = s + (a === b ? lambda : 0);
      }
      let s = 0;
      for (let i = 0; i < m; i++) s += J[i]![a]! * r0[i]!;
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
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const f = A[row]![col]! / A[col]![col]!;
      for (let k = col; k <= n; k++) A[row]![k]! -= f * A[col]![k]!;
    }
  }
  return A.map((row, i) => row[n]! / row[i]!);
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
    const without = solveGarden(points, measurements.filter((x) => x.id !== m.id), constraints);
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
    const flipped = points.map((q) => (q.id === p.id ? { ...q, side: (p.side === 1 ? -1 : 1) as -1 | 1 } : q));
    const without = solveGarden(flipped, measurements, constraints);
    const from = base.coords.get(p.id)!;
    const to = without.coords.get(p.id);
    if (!to) continue;
    consider('side', p.id, without, dist(from, to), null);
  }
  return out.sort((x, y) => y.explains - x.explains).slice(0, limit);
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
