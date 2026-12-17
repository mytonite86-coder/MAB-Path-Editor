export type Point = Readonly<{ x: number; y: number }>;

export type Move = {
  start: Point;
  end: Point;
  sourceLine: number;
  lengthMm: number;
  /** File rounding bound, separate from machine or manufacturing tolerance. */
  roundingBoundMm?: number;
  arc?: { center: Point; radius: number; angle: number; sweep: number; roundoff: number };
};

export type CutPath = { moves: Move[]; intent?: 'closed' | 'rip'; closureAllowanceMm?: number };

type Edge = { start: Point; end: Point; sourceLine: number };
type Boundary = { edges: Edge[]; errorMm: number };
type Classification = 'external-profile' | 'internal-cutout' | 'UNVERIFIABLE';

const ARC_SAGITTA_MM = 0.01;
const MAX_TOPOLOGY_EDGES = 4096;

function distance(a: Point, b: Point) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function sampleBoundary(moves: readonly Move[], budget: number, roundoffMm: number): Boundary | undefined {
  const edges: Edge[] = [];
  let errorMm = 0;
  for (const move of moves) {
    const arc = move.arc;
    if (!arc) {
      if (edges.length === budget) return undefined;
      edges.push(move);
      continue;
    }

    // Bound the deviation of each chord from its arc. The half-angle form
    // avoids subtracting a small sagitta from a large radius.
    const maxStep = Math.min(Math.PI / 2, 4 * Math.asin(Math.sqrt(
      Math.min(1, ARC_SAGITTA_MM / (2 * arc.radius)),
    )));
    const count = Math.ceil(Math.abs(arc.sweep) / maxStep);
    if (count > budget - edges.length) return undefined;
    const sine = Math.sin(arc.sweep / (4 * count));
    errorMm = Math.max(errorMm, 2 * arc.radius * sine ** 2 + arc.roundoff);
    let start = move.start;
    for (let index = 1; index <= count; index += 1) {
      const angle = arc.angle + arc.sweep * index / count;
      const end = index === count ? move.end : {
        x: arc.center.x + arc.radius * Math.cos(angle),
        y: arc.center.y + arc.radius * Math.sin(angle),
      };
      edges.push({ start, end, sourceLine: move.sourceLine });
      start = end;
    }
  }
  const last = edges[edges.length - 1];
  const start = edges[0].start;
  const closureAdjustment = distance(last.end, start);
  edges[edges.length - 1] = { ...last, end: start };
  return { edges, errorMm: errorMm + closureAdjustment + roundoffMm };
}

function projectionDistance(point: Point, edge: Edge) {
  const dx = edge.end.x - edge.start.x;
  const dy = edge.end.y - edge.start.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) return distance(point, edge.start);
  const ux = dx / length;
  const uy = dy / length;
  const along = Math.max(0, Math.min(length,
    (point.x - edge.start.x) * ux + (point.y - edge.start.y) * uy,
  ));
  return Math.hypot(point.x - edge.start.x - along * ux, point.y - edge.start.y - along * uy);
}

function orientation(edge: Edge, point: Point) {
  return (edge.end.x - edge.start.x) * (point.y - edge.start.y) -
    (edge.end.y - edge.start.y) * (point.x - edge.start.x);
}

function oppositeSigns(a: number, b: number) {
  return (a < 0 && b > 0) || (a > 0 && b < 0);
}

function edgeDistance(a: Edge, b: Edge) {
  if (
    oppositeSigns(orientation(a, b.start), orientation(a, b.end)) &&
    oppositeSigns(orientation(b, a.start), orientation(b, a.end))
  ) return 0;
  return Math.min(
    projectionDistance(a.start, b), projectionDistance(a.end, b),
    projectionDistance(b.start, a), projectionDistance(b.end, a),
  );
}

function nearestBoundary(a: Boundary, b: Boundary) {
  let distanceMm = Infinity;
  let sourceLines: [number, number] = [-1, -1];
  for (const first of a.edges) {
    for (const second of b.edges) {
      const gap = edgeDistance(first, second);
      if (gap < distanceMm) {
        distanceMm = gap;
        sourceLines = [first.sourceLine, second.sourceLine];
      }
      if (distanceMm === 0) return { distanceMm, sourceLines };
    }
  }
  return { distanceMm, sourceLines };
}

function inside(point: Point, boundary: Boundary) {
  let enclosed = false;
  for (const { start, end } of boundary.edges) {
    if ((start.y > point.y) === (end.y > point.y)) continue;
    const intersectionX = start.x + (point.y - start.y) / (end.y - start.y) * (end.x - start.x);
    if (point.x < intersectionX) enclosed = !enclosed;
  }
  return enclosed;
}

/** Measure against a previously verified closed contour using the same bounded chords as spacing. */
export function measurePointToContour(point: Point, moves: readonly Move[], roundoffMm: number) {
  const boundary = sampleBoundary(moves, MAX_TOPOLOGY_EDGES, roundoffMm);
  if (!boundary) return undefined;
  let distanceMm = Infinity;
  let sourceLine = moves[0].sourceLine;
  for (const edge of boundary.edges) {
    const distance = projectionDistance(point, edge);
    if (distance < distanceMm) {
      distanceMm = distance;
      sourceLine = edge.sourceLine;
    }
  }
  return {
    distanceMm, sourceLine, uncertaintyMm: boundary.errorMm,
    inside: distanceMm > boundary.errorMm ? inside(point, boundary) : undefined,
  };
}

function isSimple(boundary: Boundary) {
  const { edges } = boundary;
  if (edges.length < 3) return false;
  for (const [index, edge] of edges.entries()) {
    const next = edges[(index + 1) % edges.length];
    // Adjacent precisely reversed edges can otherwise disappear from the crossing test.
    if (
      orientation(edge, next.end) === 0 &&
      (edge.start.x - edge.end.x) * (next.end.x - edge.end.x) +
        (edge.start.y - edge.end.y) * (next.end.y - edge.end.y) > 0
    ) return false;
    for (let other = index + 2; other < edges.length; other += 1) {
      if (index === 0 && other === edges.length - 1) continue;
      const peer = edges[other];
      // Adjacent chords on the same analytic arc do not create a second crossing.
      if (edge.sourceLine === peer.sourceLine) continue;
      if (edgeDistance(edge, peer) <= 2 * boundary.errorMm) return false;
    }
  }
  return true;
}

export function inspectContours(paths: readonly CutPath[], complete: boolean) {
  let budget = MAX_TOPOLOGY_EDGES;
  let unresolvedBoundary = !complete;
  const boundaries = new Map<number, Boundary>();
  const contours = paths.map(({ moves, intent, closureAllowanceMm = 0 }, index) => {
    const first = moves[0];
    const last = moves[moves.length - 1];
    let lengthMm = 0;
    let maxJoinGapMm = 0;
    let coordinateScale = 1;
    for (const [moveIndex, move] of moves.entries()) {
      lengthMm += move.lengthMm;
      coordinateScale = Math.max(coordinateScale,
        Math.abs(move.start.x), Math.abs(move.start.y), Math.abs(move.end.x), Math.abs(move.end.y),
      );
      if (moveIndex > 0) maxJoinGapMm = Math.max(maxJoinGapMm, distance(moves[moveIndex - 1].end, move.start));
    }
    const endpointGapMm = distance(first.start, last.end);
    // Numerical roundoff is distinct from controller resolution or kerf.
    const roundoffMm = Number.EPSILON * 8 * (coordinateScale + lengthMm);
    const closure = maxJoinGapMm > roundoffMm ? 'discontinuous' as const :
      endpointGapMm <= roundoffMm + closureAllowanceMm ? 'closed' as const :
      intent === 'rip' ? 'intentional-rip' as const :
      intent === 'closed' ? 'incomplete' as const : 'open-intent-unknown' as const;
    let reason: string | undefined;
    if (closure === 'closed' && intent !== 'rip') {
      const boundary = sampleBoundary(moves, budget, roundoffMm);
      if (boundary) budget -= boundary.edges.length;
      if (!boundary || !isSimple(boundary)) {
        reason = 'Self-intersecting, degenerate or unresolved contour boundary.';
        unresolvedBoundary = true;
      } else {
        boundaries.set(index, boundary);
      }
    } else if (closure === 'closed') {
      reason = 'Closed geometry conflicts with the supplied rip intent.';
      unresolvedBoundary = true;
    } else if (closure !== 'intentional-rip') {
      reason = 'An open or discontinuous path does not establish a retained boundary.';
      unresolvedBoundary = true;
    }

    return {
      id: first.sourceLine,
      sourceLines: [first.sourceLine, last.sourceLine] as [number, number],
      closure,
      classification: 'UNVERIFIABLE' as Classification,
      lengthMm, endpointGapMm, maxJoinGapMm, roundoffMm, closureAllowanceMm, reason,
      partId: undefined as number | undefined,
    };
  });

  const parents = contours.map(() => [] as number[]);
  const ambiguous = new Set<number>();
  const distances: {
    first: number; second: number; distanceMm: number;
    uncertaintyMm: number; sourceLines: [number, number];
  }[] = [];
  for (const [first, a] of boundaries) {
    for (const [second, b] of boundaries) {
      if (first >= second) continue;
      const closest = nearestBoundary(a, b);
      const uncertaintyMm = a.errorMm + b.errorMm;
      distances.push({ first, second, ...closest, uncertaintyMm });
      if (closest.distanceMm <= uncertaintyMm) {
        ambiguous.add(first);
        ambiguous.add(second);
      } else {
        if (inside(a.edges[0].start, b)) parents[first].push(second);
        if (inside(b.edges[0].start, a)) parents[second].push(first);
      }
    }
  }

  for (const [index, contour] of contours.entries()) {
    if (!boundaries.has(index)) continue;
    const containers = parents[index];
    if (unresolvedBoundary || ambiguous.has(index) || containers.some(parent => ambiguous.has(parent))) {
      contour.reason = 'Incomplete, touching or crossing geometry makes ownership uncertain.';
      continue;
    }
    const internal = containers.length % 2 === 1;
    contour.classification = internal ? 'internal-cutout' : 'external-profile';
    const owner = containers.find(parent => parents[parent].length === containers.length - 1);
    if (!internal) contour.partId = contour.id;
    else if (owner !== undefined) contour.partId = contours[owner].id;
  }

  const partGaps = new Map<string, {
    partIds: [number, number]; lower: number; upper: number;
    distanceMm: number; sourceLines: [number, number];
  }>();
  for (const { first, second, distanceMm, uncertaintyMm, sourceLines } of distances) {
    const a = contours[first].partId;
    const b = contours[second].partId;
    if (a === undefined || b === undefined || a === b) continue;
    const partIds: [number, number] = [Math.min(a, b), Math.max(a, b)];
    const key = partIds.join(':');
    const prior = partGaps.get(key);
    const lower = Math.max(0, distanceMm - uncertaintyMm);
    const upper = distanceMm + uncertaintyMm;
    const measurement = !prior || distanceMm < prior.distanceMm ? { distanceMm, sourceLines } : prior;
    partGaps.set(key, {
      partIds, distanceMm: measurement.distanceMm, sourceLines: measurement.sourceLines,
      lower: Math.min(prior?.lower ?? Infinity, lower),
      upper: Math.min(prior?.upper ?? Infinity, upper),
    });
  }

  const spacing = [...partGaps.values()].map(({ partIds, distanceMm, sourceLines, lower, upper }) => ({
    partIds, distanceMm, sourceLines, uncertaintyMm: Math.max(distanceMm - lower, upper - distanceMm),
  }));
  return {
    contours, spacing,
    spacingStatus: unresolvedBoundary || ambiguous.size > 0 ? 'UNVERIFIABLE' as const : 'MEASURED' as const,
  };
}

