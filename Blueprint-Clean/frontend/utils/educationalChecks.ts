import { identifyInspectionDialect, inspectToolpath, type InspectionOptions } from './geometryInspection.ts';
import { inspectContours, measurePointToContour, type CutPath, type Move } from './inspectionGeometry.ts';
import {
  circularDiameter, compare, leadJoinAngle, length, mm, pathLength, signedOverburn,
  type CheckStatus, type Length, type Measurement, type Threshold,
} from './educationalMeasurements.ts';

type ContourEvidence = Readonly<{
  /** First and last full moves on the intended boundary, excluding leads and overburn. */
  boundary?: readonly [number, number];
  /** Confirmed stationary pierce at the start of the first move in this cut run. */
  pierceAtRunStart?: true;
  /** Confirmed torch-off at the end of this move. */
  torchOffAfterLine?: number;
  finishedHoleDiameter?: Length;
  /** Confirmed programmed feed divided by the applicable chart feed. */
  programmedFeedRatio?: { value: number; uncertainty: number };
}>;

export type EducationalOptions = Readonly<{
  geometry?: InspectionOptions;
  thickness?: Length;
  /** Confirm the programmed coordinates describe nominal finished boundaries or torch centerlines. */
  boundaryReference?: 'finished' | 'centerline';
  /** Verified parallel facing edges and symmetric kerfs. Part IDs are the exterior boundary start lines. */
  facingKerfs?: readonly { partIds: readonly [number, number]; widths: readonly [Length, Length] }[];
  /** Keys and evidence line numbers are zero-based, using the first cut move of the original run. */
  contours?: Readonly<Partial<Record<number, ContourEvidence>>>;
  process?: Readonly<{
    minLeadLength?: Length;
    maxLeadJoinAngleDeg?: number;
    overburn?: { min?: Length; max?: Length };
    /** Only supply when the selected process specifies this check for the small-hole class. */
    smallHoleFeedRatio?: { min: number; max: number };
    /** Conventional Hypertherm hole guidance; opt in only when this process applies. */
    hyperthermHole?: { chartFeedMmPerMin?: number };
  }>;
}>;

type Rule =
  'geometry' | 'part-spacing' | 'closure' | 'continuity' | 'external-pierce' |
  'internal-cutout' | 'lead-in' | 'lead-in-angle' | 'overburn' |
  'internal-before-external' | 'circular-hole-size' | 'small-hole-feed';

export type EducationalResult = {
  rule: Rule;
  status: CheckStatus;
  /** Human-readable source line numbers, starting at one. Empty for file-wide missing evidence. */
  sourceLines: number[];
  measured?: Measurement;
  threshold?: Threshold;
  explanation: string;
  suggestedCorrection: string;
};

type Finding = Omit<EducationalResult, 'sourceLines'>;

const MAX_SPACING_MM = 12.7;

function thicknessMinimum(thickness: Measurement | undefined, cap = Infinity): Threshold | undefined {
  if (!thickness || thickness.value - thickness.uncertainty <= 0) return undefined;
  const nominal = Math.min(cap, thickness.value);
  const low = Math.min(cap, thickness.value - thickness.uncertainty);
  const high = Math.min(cap, thickness.value + thickness.uncertainty);
  return { min: nominal, minRange: [low, high], unit: 'mm' };
}

function minimum(value: Length | undefined): Threshold | undefined {
  const normalized = length(value);
  if (!normalized) return undefined;
  return { min: normalized.value, minRange: [
    Math.max(0, normalized.value - normalized.uncertainty), normalized.value + normalized.uncertainty,
  ], unit: 'mm' };
}

function overburnRange(range: NonNullable<EducationalOptions['process']>['overburn']): Threshold | undefined {
  if (!range) return undefined;
  const min = length(range.min, true);
  const max = length(range.max, true);
  if ((range.min && !min) || (range.max && !max) || (!min && !max)) return undefined;
  return {
    min: min?.value, max: max?.value, unit: 'mm',
    minRange: min && [min.value - min.uncertainty, min.value + min.uncertainty],
    maxRange: max && [max.value - max.uncertainty, max.value + max.uncertainty],
  };
}

function verifiedRatio(value: { value: number; uncertainty: number } | undefined): Measurement | undefined {
  if (!value || !Number.isFinite(value.value) || !Number.isFinite(value.uncertainty) ||
      value.uncertainty < 0 || value.value < value.uncertainty) return undefined;
  return { ...value, unit: 'ratio' };
}

/**
 * Find a unique, numerically closed contour inside a known bounded cutting run.
 * Do not guess if repeated closures, chains or partial lead-out segments are ambiguous.
 */
function uniqueClosedSpan(run: readonly Move[], roundoff: number): readonly [number, number] | undefined {
  if (!run.length || run.length > 512) return undefined;
  let found: readonly [number, number] | undefined;
  for (let first = 0; first < run.length; first++) {
    for (let last = first; last < run.length; last++) {
      if (Math.hypot(run[first].start.x - run[last].end.x, run[first].start.y - run[last].end.y) > roundoff) continue;
      if (found) return undefined;
      found = [run[first].sourceLine, run[last].sourceLine];
    }
  }
  return found;
}

/** Advisory checks on immutable input. Evidence supplies intent and process facts the file cannot establish. */
export function checkEducationalRules(lines: readonly string[], options: EducationalOptions = {}): EducationalResult[] {
  const report = inspectToolpath(lines, options.geometry);
  const results: EducationalResult[] = [];
  const add = (source: readonly number[], result: Finding) => {
    results.push({ ...result, sourceLines: [...new Set(source)].map(line => line + 1) });
  };
  const incomplete = report.issues.some(issue => issue.scope === 'program');
  const thickness = length(options.thickness);
  const finished = options.boundaryReference === 'finished';
  const boundedDialect = (report.dialect === 'messer' || report.dialect === 'phoenix') && identifyInspectionDialect(lines) === report.dialect && !incomplete;

  // Block 01 owns movement interpretation and contour topology. When a boundary
  // span is confirmed, derive closed geometry from that span instead of the full
  // energized run, preserving the same source moves for lead and overburn checks.
  const cuttingMoves = report.moves.filter(move => !move.rapid && move.lengthMm > 0);
  let moveCursor = 0;
  const selected = report.contours.map(contour => {
    const suppliedEvidence = options.contours?.[contour.id];
    const [start, end] = contour.sourceLines;
    while (moveCursor < cuttingMoves.length && cuttingMoves[moveCursor].sourceLine < start) moveCursor += 1;
    const begin = moveCursor;
    while (moveCursor < cuttingMoves.length && cuttingMoves[moveCursor].sourceLine <= end) moveCursor += 1;
    const run = cuttingMoves.slice(begin, moveCursor);
    const canInfer = boundedDialect && options.geometry?.contourIntent?.[contour.id] !== 'rip';
    const exactBoundary = canInfer ? uniqueClosedSpan(run, contour.roundoffMm) : undefined;
    const roundedAllowance = report.dialect === 'phoenix' && run.length &&
      run.every(move => move.roundingBoundMm !== undefined && move.roundingBoundMm === run[0].roundingBoundMm)
      ? run[0].roundingBoundMm ?? 0 : 0;
    const roundedBoundary = canInfer && !exactBoundary && roundedAllowance > 0
      ? uniqueClosedSpan(run, contour.roundoffMm + roundedAllowance) : undefined;
    const inferredBoundary = exactBoundary ?? roundedBoundary;
    const evidence = inferredBoundary && !suppliedEvidence?.boundary
      ? { ...suppliedEvidence, boundary: inferredBoundary } : suppliedEvidence;
    const first = evidence?.boundary ? run.findIndex(move => move.sourceLine === evidence.boundary?.[0]) : 0;
    const last = evidence?.boundary ? run.findIndex(move => move.sourceLine === evidence.boundary?.[1]) : run.length - 1;
    const invalid = first < 0 || last < first;
    const path: CutPath = {
      moves: invalid ? run : run.slice(first, last + 1),
      intent: options.geometry?.contourIntent?.[contour.id] ?? (evidence?.boundary ? 'closed' : undefined),
      closureAllowanceMm: roundedBoundary && !suppliedEvidence?.boundary ? roundedAllowance : 0,
    };
    return { evidence, path, run, first, last, invalid, inferred: !!inferredBoundary && !suppliedEvidence?.boundary, runRoundoff: contour.roundoffMm };
  });
  const useBoundarySpans = selected.some(item => item.evidence?.boundary !== undefined);
  const topology = useBoundarySpans
    ? inspectContours(selected.map(item => item.path), !incomplete && selected.every(item => !item.invalid))
    : report;
  const contours = topology.contours;
  const byId = new Map(contours.map((contour, index) => [contour.id, { contour, item: selected[index] }]));

  for (const issue of report.issues) {
    add([issue.sourceLine], {
      rule: 'geometry', status: 'UNVERIFIABLE', explanation: issue.reason,
      suggestedCorrection: issue.scope === 'rapid'
        ? 'Supply a verified starting XY position if the initial rapid must be measured.'
        : 'Verify the controller command and supply supported planar geometry.',
    });
  }
  if (!contours.length && !report.issues.length) {
    add([], {
      rule: 'geometry', status: 'UNVERIFIABLE', explanation: 'No supported cutting contour was found.',
      suggestedCorrection: 'Supply a program with supported cutting moves and explicit units.',
    });
  }

  const spacingLimit = thicknessMinimum(thickness, MAX_SPACING_MM);
  if (topology.spacingStatus === 'UNVERIFIABLE') {
    add(contours.filter(contour => contour.reason && contour.closure !== 'intentional-rip').map(contour => contour.id), {
      rule: 'part-spacing', status: 'UNVERIFIABLE', threshold: spacingLimit,
      explanation: 'The program does not establish all retained boundaries. A positive gap cannot be confirmed.',
      suggestedCorrection: 'Resolve open, crossing, touching or unsupported boundaries before evaluating spacing.',
    });
  }
  for (const pair of topology.spacing) {
    const confirmedPair = options.facingKerfs?.filter(entry =>
      entry.partIds.includes(pair.partIds[0]) && entry.partIds.includes(pair.partIds[1]));
    const kerfs = confirmedPair?.length === 1 && options.boundaryReference === 'centerline' &&
      report.reference === 'programmed' ? confirmedPair[0].widths.map(width => length(width)) : [];
    const [firstKerf, secondKerf] = kerfs;
    const converted = firstKerf && secondKerf && firstKerf.value > firstKerf.uncertainty &&
      secondKerf.value > secondKerf.uncertainty;
    const measured = converted ? mm(
      pair.distanceMm + (firstKerf.value + secondKerf.value) / 2,
      pair.uncertaintyMm + (firstKerf.uncertainty + secondKerf.uncertainty) / 2,
    ) : mm(pair.distanceMm, pair.uncertaintyMm);
    const status = finished || converted ? compare(measured, spacingLimit) : 'UNVERIFIABLE';
    add(pair.sourceLines, {
      rule: 'part-spacing', status, measured, threshold: spacingLimit,
      explanation: finished || converted
        ? status === 'PASS' ? 'Finished-boundary spacing meets the S&K minimum.'
          : status === 'FLAG' ? 'Finished boundaries are closer than the S&K minimum.'
            : 'Thickness is missing or the spacing uncertainty overlaps the S&K minimum.'
        : 'The programmed gap is measured. Finished-boundary spacing requires a verified reference or verified facing kerfs.',
      suggestedCorrection: status === 'PASS' ? 'No change needed.'
        : status === 'FLAG' ? 'Move the parts farther apart and recheck the finished-boundary gap.'
          : 'Confirm the boundary reference, plate thickness and measurement uncertainty.',
    });
  }

  for (const [index, contour] of contours.entries()) {
    const { evidence, path, run, first, last, invalid } = selected[index];
    const where = contour.sourceLines;
    const join = mm(contour.maxJoinGapMm);
    const joinLimit: Threshold = { max: contour.roundoffMm, unit: 'mm' };
    const continuity = invalid ? 'UNVERIFIABLE' : compare(join, joinLimit);
    add(where, {
      rule: 'continuity', status: continuity, measured: invalid ? undefined : join, threshold: joinLimit,
      explanation: continuity === 'PASS' ? 'Consecutive moves join within numerical precision.'
        : continuity === 'FLAG' ? 'Consecutive moves have a gap.' : 'The selected contour moves could not be located.',
      suggestedCorrection: continuity === 'PASS' ? 'No change needed.'
        : 'Confirm the programmed contour span and join the intended moves.',
    });
    const roundedClosure = contour.closure === 'closed' && contour.endpointGapMm > contour.roundoffMm;
    const closure = invalid || roundedClosure || (contour.closure === 'closed' && path.intent === 'rip') ? 'UNVERIFIABLE'
      : contour.closure === 'closed' || contour.closure === 'intentional-rip' ? 'PASS'
        : path.intent === 'closed' ? 'FLAG' : 'UNVERIFIABLE';
    add(where, {
      rule: 'closure', status: closure, measured: invalid ? undefined : mm(contour.endpointGapMm),
      threshold: contour.closure === 'intentional-rip' ? undefined : joinLimit,
      explanation: closure === 'PASS'
        ? contour.closure === 'intentional-rip' ? 'The open path is a confirmed intentional rip cut.'
          : 'The contour endpoints meet within numerical precision.'
        : closure === 'FLAG' ? 'The intended closed contour is incomplete or discontinuous.'
          : roundedClosure ? 'The endpoints differ within the observed file-rounding bound; exact closure is unverified.'
          : 'The selected boundary or open-path intent is unconfirmed.',
      suggestedCorrection: closure === 'PASS' ? 'No change needed.'
        : 'Confirm the intended boundary and either close the contour or identify an intentional open cut.',
    });

    if (contour.classification === 'internal-cutout') {
      add(where, {
        rule: 'internal-cutout', status: 'PASS',
        explanation: 'This closed contour is an internal cutout. The external-profile pierce rule is inapplicable.',
        suggestedCorrection: 'Use the process appropriate to the cutout geometry.',
      });
      const external = contour.partId === undefined ? undefined : byId.get(contour.partId)?.contour;
      const before = external && contour.sourceLines[1] < external.sourceLines[1];
      add(external ? [contour.sourceLines[1], external.sourceLines[1]] : where, {
        rule: 'internal-before-external', status: external ? before ? 'PASS' : 'FLAG' : 'UNVERIFIABLE',
        measured: { value: contour.sourceLines[1] + 1, uncertainty: 0, unit: 'line' },
        threshold: external ? { max: external.sourceLines[1], unit: 'line' } : undefined,
        explanation: external ? before ? 'The cutout completes before its owning exterior closes.'
          : 'The cutout completes after its owning exterior closes.'
          : 'The exterior that owns this cutout is unverified.',
        suggestedCorrection: before ? 'No change needed.'
          : 'Confirm part ownership and schedule internal cuts before the exterior releases the part.',
      });
      addCircularChecks(add, where, path, contour.roundoffMm, evidence, finished, thickness, options.process, run.slice(first, last + 1));
    }

    if (contour.classification === 'external-profile') {
      const location = [run[0].sourceLine];
      const limit = thicknessMinimum(thickness);
      const point = evidence?.pierceAtRunStart ? run[0].start : undefined;
      const contained = new Map<number, boolean>();
      const distances: NonNullable<ReturnType<typeof measurePointToContour>>[] = [];
      let certain = topology.spacingStatus === 'MEASURED';
      if (point) {
        for (const { contour: boundary, item } of byId.values()) {
          if (boundary.partId === undefined) continue;
          const measure = measurePointToContour(point, item.path.moves, boundary.roundoffMm);
          if (!measure) { certain = false; continue; }
          distances.push(measure);
          if (measure.inside === undefined) certain = false;
          if (measure.inside) contained.set(boundary.partId, !contained.get(boundary.partId));
        }
      }
      const nearest = distances.reduce<typeof distances[number] | undefined>(
        (best, candidate) => !best || candidate.distanceMm < best.distanceMm ? candidate : best, undefined,
      );
      if (nearest) location.push(nearest.sourceLine);
      const measured = nearest && mm(nearest.distanceMm, Math.max(...distances.map(value => value.uncertaintyMm)));
      const retained = [...contained.values()].some(Boolean);
      const clearanceStatus = compare(measured, limit);
      const status = !finished || topology.spacingStatus !== 'MEASURED' ? 'UNVERIFIABLE'
        : clearanceStatus === 'FLAG' || (certain && retained) ? 'FLAG'
          : certain ? clearanceStatus : 'UNVERIFIABLE';
      add(location, {
        rule: 'external-pierce', status, threshold: limit, measured,
        explanation: !point ? 'The external pierce point has not been confirmed.'
          : !finished ? 'The programmed gap is measured. Clearance to a finished boundary is unverified.'
            : certain && retained ? 'The confirmed pierce is inside retained material.'
              : status === 'FLAG' ? 'The pierce is too close to a finished edge.'
                : !certain ? 'The pierce may be on a boundary or the retained region is uncertain.'
                : status === 'PASS' ? 'The pierce is in scrap and meets the minimum clearance.'
                  : 'Plate thickness is missing or the measured clearance overlaps the threshold.',
        suggestedCorrection: status === 'PASS' ? 'No change needed.'
          : 'Confirm the pierce and finished boundary, then place the pierce in scrap with adequate clearance.',
      });
    } else if (contour.classification === 'UNVERIFIABLE' && contour.closure !== 'intentional-rip') {
      add(where, {
        rule: 'geometry', status: 'UNVERIFIABLE',
        explanation: contour.reason ?? 'The retained boundary is unverified.',
        suggestedCorrection: 'Verify the intended contour span and retained geometry.',
      });
    }

    if (contour.closure !== 'intentional-rip') {
      addEntryExitChecks(add, where, selected[index], contour, options.process);
    }
  }
  return results;
}

type AddResult = (source: readonly number[], result: Finding) => void;

function addCircularChecks(
  add: AddResult, where: readonly number[], path: CutPath, roundoff: number, evidence: ContourEvidence | undefined,
  finished: boolean, thickness: Measurement | undefined, process: EducationalOptions['process'],
  boundaryMoves: readonly (Move & { feedMmPerMin?: number })[],
) {
  const programmed = circularDiameter(path.moves, roundoff);
  if (!programmed) return;
  const supplied = length(evidence?.finishedHoleDiameter);
  const diameter = supplied ?? (finished ? programmed : undefined);
  const valid = diameter && thickness && diameter.value > diameter.uncertainty &&
    thickness.value > thickness.uncertainty;
  const ratio = valid ? diameter.value / thickness.value : undefined;
  const low = valid ? (diameter.value - diameter.uncertainty) / (thickness.value + thickness.uncertainty) : undefined;
  const high = valid ? (diameter.value + diameter.uncertainty) / (thickness.value - thickness.uncertainty) : undefined;
  const status: CheckStatus = low === undefined || high === undefined ? 'UNVERIFIABLE'
    : low >= 1 ? 'PASS' : high < 1 ? 'FLAG' : 'UNVERIFIABLE';
  const small = status === 'PASS' && high !== undefined && high < 1.5;
  add(where, {
    rule: 'circular-hole-size', status,
    measured: ratio !== undefined && low !== undefined && high !== undefined
      ? { value: ratio, uncertainty: Math.max(ratio - low, high - ratio), unit: 'ratio' } : undefined,
    threshold: { min: 1, unit: 'ratio' },
    explanation: status === 'FLAG' ? 'The finished circular hole is below the general diameter-to-thickness guidance.'
      : status === 'UNVERIFIABLE' ? 'Finished diameter or thickness is missing, or the ratio overlaps the guidance floor.'
        : small ? 'This hole meets the general floor and is in the small-hole class.'
          : low !== undefined && low >= 1.5 ? 'This hole meets the general floor and is in the standard-hole class.'
            : 'This hole meets the general floor. Uncertainty crosses the small-hole class boundary.',
    suggestedCorrection: status === 'PASS' ? small ? 'Use the selected small-hole process.' : 'No change needed.'
      : 'Verify the finished hole diameter and thickness, then review the intended hole process.',
  });
  // Manufacturer FAQ: the 60% recommendation applies to holes under 1 inch,
  // not to all diameter/thickness small-hole classifications. Separate source rules.
  if (process?.hyperthermHole && (!diameter || diameter.value - diameter.uncertainty < 25.4)) {
    const chart = process.hyperthermHole.chartFeedMmPerMin;
    const feeds = boundaryMoves.map(move => move.feedMmPerMin);
    const confirmed = chart !== undefined && Number.isFinite(chart) && chart > 0 &&
      feeds.length > 0 && feeds.every(feed => feed !== undefined && Number.isFinite(feed) && feed > 0);
    const ratios = confirmed ? feeds.map(feed => feed! / chart!) : [];
    const min = ratios.length ? Math.min(...ratios) : undefined;
    const max = ratios.length ? Math.max(...ratios) : undefined;
    const measured = min !== undefined && max !== undefined
      ? verifiedRatio({ value: (min + max) / 2, uncertainty: (max - min) / 2 }) : undefined;
    const applicable = diameter && diameter.value + diameter.uncertainty < 25.4;
    const target: Threshold = { min: 0.6, max: 0.6, unit: 'ratio' };
    const allAtTarget = ratios.length > 0 && ratios.every(ratio => Math.abs(ratio - 0.6) <= 1e-9);
    const feedStatus: CheckStatus = !applicable || !confirmed ? 'UNVERIFIABLE' : allAtTarget ? 'PASS' : 'FLAG';
    add(where, {
      rule: 'small-hole-feed', status: feedStatus, measured, threshold: target,
      explanation: feedStatus === 'PASS'
        ? 'Programmed boundary feed matches the Hypertherm conventional-hole 60% chart-feed recommendation.'
        : feedStatus === 'FLAG' ? 'Programmed boundary feed differs from the Hypertherm conventional-hole 60% chart-feed recommendation.'
          : 'A finished diameter under one inch and the applicable chart feed and programmed feed are required.',
      suggestedCorrection: feedStatus === 'PASS' ? 'No change needed.'
        : 'Check the applicable Hypertherm cut chart and hole process. Specialized recipes may use different settings.',
    });
  }
  const feed = process?.smallHoleFeedRatio;
  if (feed && (small || (low !== undefined && high !== undefined && low < 1.5 && high >= 1))) {
    const measured = verifiedRatio(evidence?.programmedFeedRatio);
    const threshold: Threshold | undefined = Number.isFinite(feed.min) && Number.isFinite(feed.max) &&
      feed.min >= 0 && feed.max >= feed.min ? { ...feed, unit: 'ratio' } : undefined;
    const feedStatus = small ? compare(measured, threshold) : 'UNVERIFIABLE';
    add(where, {
      rule: 'small-hole-feed', status: feedStatus, measured, threshold,
      explanation: feedStatus === 'PASS' ? 'The verified feed ratio meets the selected small-hole profile.'
        : feedStatus === 'FLAG' ? 'The verified feed ratio is outside the selected small-hole profile.'
          : 'The small-hole class, feed ratio or applicable profile limit is unverified.',
      suggestedCorrection: feedStatus === 'PASS' ? 'No change needed.'
        : 'Verify the chart feed, programmed feed and selected small-hole profile.',
    });
  }
}

function addEntryExitChecks(
  add: AddResult, where: readonly number[],
  item: {
    evidence?: ContourEvidence; run: CutPath['moves']; first: number; last: number;
    invalid: boolean; inferred?: boolean; runRoundoff: number;
  },
  contour: ReturnType<typeof inspectContours>['contours'][number], process: EducationalOptions['process'],
) {
  const { evidence, run, first, last, invalid, inferred, runRoundoff } = item;
  const span = !!evidence?.boundary && !invalid;
  const confirmedLead = span && (evidence.pierceAtRunStart || inferred);
  const lead = confirmedLead ? mm(pathLength(run.slice(0, first)), first === 0 ? 0 : runRoundoff) : undefined;
  const leadLimit = minimum(process?.minLeadLength);
  const leadStatus = lead ? process?.minLeadLength ? compare(lead, leadLimit) : 'PASS' : 'UNVERIFIABLE';
  add(confirmedLead ? [run[0].sourceLine, run[first].sourceLine] : where, {
    rule: 'lead-in', status: leadStatus, measured: lead, threshold: leadLimit,
    explanation: !lead ? 'The pierce-to-boundary span is unverified.'
      : leadStatus === 'FLAG' ? 'The lead-in is shorter than the selected profile requires.'
        : leadStatus === 'UNVERIFIABLE' ? 'The lead-in was measured but the profile comparison is uncertain.'
          : first === 0 ? 'The programmed entry is at the contour start.'
            : 'The connected programmed lead-in was measured.',
    suggestedCorrection: leadStatus === 'PASS' ? 'No change needed.'
      : 'Confirm the pierce and contour start, then adjust the lead-in to the selected profile if needed.',
  });

  if (confirmedLead && first > 0) {
    const measured: Measurement = {
      value: leadJoinAngle(run[first - 1], run[first]), uncertainty: 1e-9, unit: 'deg',
    };
    const max = process?.maxLeadJoinAngleDeg;
    const threshold: Threshold | undefined = max !== undefined && Number.isFinite(max) && max >= 0 && max <= 180
      ? { max, unit: 'deg' } : undefined;
    const status = max === undefined ? 'PASS' : compare(measured, threshold);
    add([run[first - 1].sourceLine, run[first].sourceLine], {
      rule: 'lead-in-angle', status, measured, threshold,
      explanation: status === 'FLAG' ? 'The lead-in join angle exceeds the selected process limit.'
        : status === 'UNVERIFIABLE' ? 'The measured angle cannot be resolved against the selected process limit.'
          : 'The lead-in direction change at the contour join was measured.',
      suggestedCorrection: status === 'PASS' ? 'No change needed.'
        : 'Verify the profile angle limit and revise the join if the process requires it.',
    });
  }

  const off = span ? run.findIndex(move => move.sourceLine === evidence.torchOffAfterLine) : -1;
  const signed = off >= 0 && contour.closure === 'closed' && contour.classification !== 'UNVERIFIABLE'
    ? signedOverburn(run, first, last, off, runRoundoff) : undefined;
  const measured = signed === undefined ? undefined : mm(signed, off === last ? 0 : runRoundoff);
  const threshold = overburnRange(process?.overburn);
  const status = compare(measured, threshold);
  add(off >= 0 ? [run[last].sourceLine, run[off].sourceLine] : where, {
    rule: 'overburn', status, measured, threshold,
    explanation: !measured ? 'The first contour closure, torch-off point or continuation along the contour is unverified.'
      : !threshold ? 'Signed travel relative to closure was measured. The selected profile supplies no valid limit.'
        : status === 'FLAG' ? 'Signed travel relative to closure falls outside the selected process range.'
          : status === 'PASS' ? 'Signed travel relative to closure meets the selected process range.'
            : 'The signed travel uncertainty overlaps a selected process limit.',
    suggestedCorrection: status === 'PASS' ? 'No change needed.'
      : 'Verify the first closure and torch-off location, then use the overburn range specified by the selected process.',
  });
}

