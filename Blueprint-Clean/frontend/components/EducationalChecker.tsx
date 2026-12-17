import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Text, TextInput, useLanguage } from '../context/LanguageContext';

import { checkEducationalRules, type EducationalOptions, type EducationalResult } from '../utils/educationalChecks';
import { identifyInspectionDialect, inspectToolpath, type InspectionOptions } from '../utils/geometryInspection';
import {
  contourOptions, decimal, formatFinding, sourceLine, readHprSetup, readPhoenixSetup,
  type CheckerUnit, type ContourInput, type Intent,
} from '../utils/checkerPresentation';

type Props = {
  lines: readonly string[];
  findings: readonly EducationalResult[] | undefined;
  onFindings: (findings: EducationalResult[] | undefined) => void;
  onSelectLine: (line: number) => void;
};

const lengths = ['thickness', 'kerf', 'lead', 'overburnMin', 'overburnMax', 'chartFeed'] as const;
type Field = typeof lengths[number] | 'angle' | 'pairA' | 'pairB' | 'start' | 'first' | 'last' | 'off';
type Fields = Partial<Record<Field, string>>;
const names: Record<EducationalResult['rule'], string> = {
  geometry: 'Geometry', 'part-spacing': 'Part spacing', closure: 'Path closure', continuity: 'Movement continuity',
  'external-pierce': 'External pierce clearance', 'internal-cutout': 'Internal cutout', 'lead-in': 'Lead-in length',
  'lead-in-angle': 'Lead-in angle', overburn: 'Overburn', 'internal-before-external': 'Cutting order',
  'circular-hole-size': 'Circular hole size', 'small-hole-feed': 'Small-hole feed',
};

function Button({ label, onPress, selected, disabled }: {
  label: string; onPress: () => void; selected?: boolean; disabled?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{ selected, disabled }} disabled={disabled}
    onPress={onPress} style={[styles.button, selected && styles.selected, disabled && styles.disabled]}>
    <Text style={styles.buttonText}>{label}</Text>
  </Pressable>;
}

export default function EducationalChecker({ lines, findings, onFindings, onSelectLine }: Props) {
  const { language, t } = useLanguage();
  const [open, setOpen] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [unit, setUnit] = useState<CheckerUnit>('in');
  const [fields, setFields] = useState<Fields>({});
  const [reference, setReference] = useState<EducationalOptions['boundaryReference']>();
  const [dialect, setDialect] = useState<NonNullable<InspectionOptions['dialect']>>('auto');
  const [hypertherm, setHypertherm] = useState(true);
  const [intent, setIntent] = useState<Intent>('closed');
  const [pierce, setPierce] = useState(false);
  const [rows, setRows] = useState<ContourInput[]>([]);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<EducationalResult['status'] | 'all'>('all');

  useEffect(() => {
    setRows([]);
    setPierce(false);
    setError('');
    setFields(previous => ({
      thickness: previous.thickness, kerf: previous.kerf, lead: previous.lead,
      angle: previous.angle, overburnMin: previous.overburnMin, overburnMax: previous.overburnMax, chartFeed: previous.chartFeed,
    }));
  }, [lines]);

  const invalidate = () => { onFindings(undefined); setError(''); };
  const put = (key: Field, value: string) => {
    invalidate();
    setFields(previous => ({ ...previous, [key]: value }));
  };
  const field = (key: Field, label: string, numeric = false) => (
    <View style={styles.field}>
      <Text style={styles.copy}>{label}</Text>
      <TextInput accessibilityLabel={label} value={fields[key] ?? ''} onChangeText={value => put(key, value)}
        keyboardType={numeric ? 'numeric' : 'default'} style={styles.input} />
    </View>
  );

  const changeUnit = (next: CheckerUnit) => {
    if (next === unit) return;
    invalidate();
    setFields(previous => {
      const updated = { ...previous };
      for (const key of lengths) {
        const number = decimal(previous[key] ?? '');
        if (number !== undefined) updated[key] = String(Number((number * (next === 'mm' ? 25.4 : 1 / 25.4)).toPrecision(12)));
      }
      return updated;
    });
    setUnit(next);
  };

  const read = (key: Field) => decimal(fields[key] ?? '');
  const line = (key: Field) => sourceLine(fields[key] ?? '', lines.length);
  const has = (key: Field) => !!fields[key]?.trim();
  const setup = useMemo(() => readHprSetup(lines), [lines]);
  const declared = setup?.settings;
  const phoenixSetup = useMemo(() => readPhoenixSetup(lines), [lines]);
  const phoenixThickness = phoenixSetup?.thickness;
  const declaredInput = declared ? { value: declared.thickness, unit: declared.unit } : phoenixThickness;
  const declaredThickness = declaredInput ? declaredInput.value * (declaredInput.unit === unit ? 1 : unit === 'mm' ? 25.4 : 1 / 25.4) : undefined;
  const thickness = read('thickness') ?? (!has('thickness') ? declaredThickness : undefined);
  const detected = useMemo(() => identifyInspectionDialect(lines), [lines]);
  const kerf = read('kerf');

  const addContour = () => {
    invalidate();
    const start = line('start'), first = line('first'), last = line('last'), off = line('off');
    const hasBoundary = has('first') || has('last');
    if (start === undefined || (hasBoundary && (first === undefined || last === undefined || first < start || last < first)) ||
        (has('off') && (off === undefined || off < start))) {
      setError('Use valid source lines in order. Supply both boundary lines if either is entered.');
      return;
    }
    const contour = inspectToolpath(lines, { dialect }).contours.find(item => item.id === start);
    if (!contour || (last !== undefined && last > contour.sourceLines[1]) ||
        (off !== undefined && off > contour.sourceLines[1])) {
      setError('Use the first supported cutting move of a run. Boundary and torch-off lines must belong to that run.');
      return;
    }
    const entry: ContourInput = { start, intent, pierce, off, boundary: first !== undefined && last !== undefined ? [first, last] : undefined };
    setRows(previous => [...previous.filter(row => row.start !== start), entry]);
  };

  const run = () => {
    invalidate();
    const angle = read('angle'), lead = read('lead'), min = read('overburnMin'), max = read('overburnMax'), chartFeed = hypertherm ? read('chartFeed') : undefined;
    if ([...lengths, 'angle' as const].some(key => (key !== 'chartFeed' || hypertherm) && has(key) && read(key) === undefined) ||
        (thickness !== undefined && thickness <= 0) || (kerf !== undefined && kerf <= 0) ||
        (chartFeed !== undefined && chartFeed <= 0) ||
        (lead !== undefined && lead < 0) || (angle !== undefined && (angle < 0 || angle > 180)) ||
        (min !== undefined && max !== undefined && min > max)) {
      setError('Check the optional numbers. Thickness and kerf must be positive, and the overburn minimum cannot exceed the maximum.');
      return;
    }
    const a = line('pairA'), b = line('pairB');
    if ((has('pairA') || has('pairB')) &&
        (reference !== 'centerline' || kerf === undefined || a === undefined || b === undefined || a === b)) {
      setError('For a verified facing pair, enter two different exterior start lines and a measured kerf override in centerline mode.');
      return;
    }
    const length = (value: number | undefined) => value === undefined ? undefined : { value, unit };
    const options = contourOptions(rows);
    try {
      onFindings(checkEducationalRules(lines, {
        thickness: length(thickness), boundaryReference: reference,
        geometry: { dialect, contourIntent: options.intent },
        contours: options.contours,
        facingKerfs: a !== undefined && b !== undefined && kerf !== undefined
          ? [{ partIds: [a, b], widths: [{ value: kerf, unit }, { value: kerf, unit }] }] : undefined,
        process: { minLeadLength: length(lead), maxLeadJoinAngleDeg: angle, overburn: { min: length(min), max: length(max) },
          hyperthermHole: hypertherm ? { chartFeedMmPerMin: chartFeed === undefined ? undefined : chartFeed * (unit === 'in' ? 25.4 : 1) } : undefined },
      }));
      setFilter('all');
    } catch {
      setError('The checker could not inspect this program. The editor is still available.');
    }
  };

  if (!open) return <Button label="Open educational checker" onPress={() => setOpen(true)} />;
  const visible = findings?.filter(result => filter === 'all' || result.status === filter) ?? [];

  return (
    <View style={styles.panel}>
      <Text accessibilityRole="header" style={styles.heading}>Educational checker</Text>
      <Text style={styles.copy}>Advisory findings. Use the editor to make changes, then run the checker again.</Text>
      <View style={styles.row}>
        <Button label="Inches" selected={unit === 'in'} onPress={() => changeUnit('in')} />
        <Button label="Millimeters" selected={unit === 'mm'} onPress={() => changeUnit('mm')} />
      </View>
      <Text style={styles.copy}>Program command format</Text>
      <View style={styles.row}>
        {(['auto', 'phoenix', 'planar', 'messer'] as const).map(mode =>
          <Button key={mode} label={mode === 'auto' ? 'Automatic' : mode === 'phoenix' ? 'Hypertherm Phoenix' : mode === 'planar' ? 'Standard planar' : 'G70 / M21 / M20 (Messer syntax)'}
            selected={dialect === mode} onPress={() => {
              invalidate(); setDialect(mode); setRows([]); setFields(previous => ({ ...previous, pairA: undefined, pairB: undefined }));
            }} />)}
      </View>
      {dialect === 'auto' && <Text style={styles.copy}>{detected === 'phoenix' ? 'Recognized Hypertherm Phoenix-style M07 / M08 commands.' : detected === 'messer' ? 'Recognized G70 / G91 / M86 program header.' : 'Using standard planar commands.'}</Text>}
      <Text style={styles.copy}>Cutting guidance</Text>
      <View style={styles.row}>
        <Button label="Hypertherm conventional" selected={hypertherm} onPress={() => { invalidate(); setHypertherm(true); }} />
        <Button label="Geometry only / other process" selected={!hypertherm} onPress={() => { invalidate(); setHypertherm(false); }} />
      </View>
      {hypertherm && <Text style={styles.copy}>For the conventional Hypertherm hole process, compare holes under 1 inch with 60% of the applicable chart feed. For True Hole or other specialized recipes, select geometry only and use the matching process chart.</Text>}
      {phoenixThickness && <Text style={styles.copy}>{t('Phoenix cut-chart selection declares {0} {1} plate.', phoenixThickness.value, phoenixThickness.unit)} {t(has('thickness') ? 'Manual thickness override is in use.' : 'Using declared thickness unless overridden.')}</Text>}
      {setup && <Text style={styles.copy}>{declared ? t('File declares HPR: {0} A, {1}, {2} {3} thick.', declared.amps, declared.gas, declared.thickness, declared.unit) + ' ' + t(has('thickness') ? 'Manual thickness override is in use.' : 'Using declared thickness unless overridden.') : setup.mixed ? 'Multiple HPR setup annotations; confirm the thickness manually.' : 'HPR process marker detected; no uniform thickness annotation recognized.'}</Text>}
      <View style={styles.row}>
        {hypertherm && field('chartFeed', t('Applicable chart feed ({0}/min)', unit), true)}
      </View>
      <View style={styles.row}>
        {field('thickness', t('Plate thickness ({0})', unit), true)}
        {field('kerf', t('Manual kerf override ({0})', unit), true)}
      </View>
      <Text style={styles.copy}>
        {thickness !== undefined && thickness > 0 ? t('Classroom kerf estimate {0} {1}.', Number((thickness / 8).toPrecision(4)), unit) + ' ' : ''}
        {kerf !== undefined && kerf > 0 ? t('Measured override {0} {1}.', kerf, unit) + ' ' : ''}
        {t('Spacing uses the override only for a confirmed facing pair. The estimate is for instruction.')}
      </Text>
      <Text style={styles.copy}>Programmed geometry reference</Text>
      <View style={styles.row}>
        {([undefined, 'finished', 'centerline'] as const).map(mode =>
          <Button key={mode ?? 'unknown'} label={mode === 'finished' ? 'Finished edges' : mode === 'centerline' ? 'Torch centerlines' : 'Unconfirmed'}
            selected={reference === mode} onPress={() => {
              invalidate(); setReference(mode);
              if (mode !== 'centerline') setFields(previous => ({ ...previous, pairA: undefined, pairB: undefined }));
            }} />)}
      </View>
      <Button label={advanced ? 'Hide process and contour inputs' : 'Show process and contour inputs'} onPress={() => setAdvanced(!advanced)} />
      {advanced && <>
        {phoenixSetup && (phoenixSetup.declarations.length > 0 || phoenixSetup.kerfs.length > 0 || phoenixSetup.feeds.length > 0) && <>
          <Text style={styles.subheading}>Program-declared Phoenix settings</Text>
          {phoenixSetup.declarations.map((item, index) => <Text key={'process-' + index} style={styles.copy}>{t('Line {0}: {1} (V{2}) = {3}', item.line, t(item.label), item.variable, item.value)}</Text>)}
          {phoenixSetup.kerfs.map(item => <Text key={'kerf-' + item.line} style={styles.copy}>{t('Line {0}: programmed kerf {1} {2}', item.line, item.value, item.unit)}</Text>)}
          {phoenixSetup.feeds.map(item => <Text key={'feed-' + item.line} style={styles.copy}>{t('Line {0}: programmed feed {1} {2}/min', item.line, item.value, item.unit)}</Text>)}
        </>}
        <Text style={styles.subheading}>Optional process limits</Text>
        <View style={styles.row}>
          {field('lead', t('Minimum lead-in ({0})', unit), true)}
          {field('angle', 'Maximum lead-in angle (degrees)', true)}
          {field('overburnMin', t('Minimum signed overburn ({0})', unit))}
          {field('overburnMax', t('Maximum signed overburn ({0})', unit))}
        </View>
        {reference === 'centerline' && <>
          <Text style={styles.copy}>Verified parallel facing pair only. Enter each exterior start line if both edges use the same measured kerf.</Text>
          <View style={styles.row}>{field('pairA', 'First exterior start line', true)}{field('pairB', 'Second exterior start line', true)}</View>
        </>}
        <Text style={styles.subheading}>Confirmed contour evidence</Text>
        <Text style={styles.copy}>Use the file’s source line numbers. Boundary lines exclude leads and overburn. Save each contour before running checks.</Text>
        <View style={styles.row}>
          {field('start', 'First cutting line', true)}
          {field('first', 'Boundary first line', true)}
          {field('last', 'Boundary last line', true)}
          {field('off', 'Torch-off after line', true)}
        </View>
        <View style={styles.row}>
          <Button label="Intended closed" selected={intent === 'closed'} onPress={() => setIntent('closed')} />
          <Button label="Intentional rip cut" selected={intent === 'rip'} onPress={() => setIntent('rip')} />
          <Button label="Pierce confirmed at cut start" selected={pierce} onPress={() => setPierce(!pierce)} />
          <Button label="Save contour evidence" onPress={addContour} />
        </View>
        {rows.map(row => <View key={row.start} style={styles.row}>
          <Text style={styles.copy}>{t('Line {0} · {1}', row.start + 1, t(row.intent === 'rip' ? 'Intentional rip cut' : 'Intended closed'))}
            {row.boundary ? t(', boundary {0}–{1}', row.boundary[0] + 1, row.boundary[1] + 1) : ''}
            {row.pierce ? t(', pierce confirmed') : ''}{row.off !== undefined ? t(', torch-off after {0}', row.off + 1) : ''}</Text>
          <Button label={t('Remove evidence for line {0}', row.start + 1)} onPress={() => {
            invalidate(); setRows(previous => previous.filter(evidence => evidence.start !== row.start));
          }} />
        </View>)}
      </>}
      <View style={styles.row}>
        <Button label="Run checks" onPress={run} />
        <Button label="Close checker" onPress={() => { invalidate(); setOpen(false); }} />
      </View>
      {error ? <Text accessibilityRole="alert" style={styles.warning}>{error}</Text> : null}
      {findings ? <>
        <Text accessibilityLiveRegion="polite" style={styles.subheading}>
          {t('{0} PASS · {1} FLAG · {2} UNVERIFIABLE', findings.filter(r => r.status === 'PASS').length, findings.filter(r => r.status === 'FLAG').length, findings.filter(r => r.status === 'UNVERIFIABLE').length)}
        </Text>
        <View style={styles.row}>
          {(['all', 'PASS', 'FLAG', 'UNVERIFIABLE'] as const).map(status => <Button key={status}
            label={status === 'all' ? 'All findings' : 'Show ' + status} selected={filter === status} onPress={() => setFilter(status)} />)}
        </View>
        {visible.length === 0 && <Text style={styles.copy}>No findings in this view.</Text>}
        {visible.map((result, index) => {
          const measurement = formatFinding(result, unit, language);
          return <View key={index} style={[styles.result, result.status === 'FLAG' && styles.flag]}>
            <Text style={[styles.subheading, result.status === 'FLAG' && styles.warning]}>{t(result.status)} · {t(names[result.rule])}</Text>
            {measurement ? <Text style={styles.copy}>{measurement}</Text> : null}
            <Text style={styles.copy}>{result.explanation}</Text>
            <Text style={styles.copy}>{result.suggestedCorrection}</Text>
            {!!result.sourceLines.length && <View style={styles.row}>
              {result.sourceLines.map(number => <Button key={number} label={t('Go to line {0}', number)} onPress={() => onSelectLine(number - 1)} />)}
            </View>}
          </View>;
        })}
      </> : <Text accessibilityLiveRegion="polite" style={styles.copy}>Run checks for the current G-code and inputs.</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { gap: 10, padding: 14, borderWidth: 1, borderColor: '#284865', borderRadius: 14, backgroundColor: '#0D1925' },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  field: { flexGrow: 1, flexBasis: 148, minWidth: 0, gap: 4 },
  heading: { color: '#fff', fontSize: 20, fontWeight: '700' },
  subheading: { color: '#EAF4FF', fontSize: 15, fontWeight: '700' },
  copy: { color: '#CBD8E6', fontSize: 14, flexShrink: 1 },
  input: { minHeight: 44, color: '#fff', backgroundColor: '#08131F', borderColor: '#365F7E', borderWidth: 1, borderRadius: 8, paddingHorizontal: 10 },
  button: { minHeight: 44, justifyContent: 'center', backgroundColor: '#142536', borderWidth: 1, borderColor: '#365F7E', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8 },
  selected: { backgroundColor: '#174B79', borderColor: '#64B5FF' },
  disabled: { opacity: 0.5 },
  buttonText: { color: '#EAF4FF', fontWeight: '600' },
  result: { backgroundColor: '#101F2E', padding: 10, gap: 5, borderRadius: 8, borderWidth: 1, borderColor: '#284865' },
  flag: { backgroundColor: '#37232D', borderColor: '#FFABAF' },
  warning: { color: '#FFB8BC' },
});

