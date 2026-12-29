// Terminal drawing for the concise report and `vulns`: a box around the one link to open, and a bar
// chart of what was found. Every function takes `useColor` and degrades to plain characters, so a
// log, a pipe or NO_COLOR gets the same layout without escape codes.

import type { PackageSummary, SiteFindings, VulnerablePackage } from './client.js';

const ANSI = {
  reset: '\u001B[0m',
  bold: '\u001B[1m',
  dim: '\u001B[2m',
  red: '\u001B[31m',
  yellow: '\u001B[33m',
  blue: '\u001B[34m',
  cyan: '\u001B[36m',
  green: '\u001B[32m',
  // The two greens of the Patchstack mark, as the nearest 256-colour codes so every terminal shows them.
  brandDark: '\u001B[38;5;106m',
  brandLight: '\u001B[38;5;148m',
};

export type Paint = (code: keyof typeof ANSI, text: string) => string;

export function painter(useColor: boolean): Paint {
  return (code, text) => (useColor ? `${ANSI[code]}${text}${ANSI.reset}` : text);
}

/** A line of a box: its plain text, which sets the width, and how to paint it. */
export interface BoxLine {
  text: string;
  style?: keyof typeof ANSI;
}

/**
 * Draw a rounded box around the lines. Wider than the terminal, the side borders would wrap and break
 * the drawing, so it falls back to a rule above and below: a URL must never be split by a border.
 */
export function renderBox(lines: BoxLine[], options: { useColor: boolean; columns?: number; accent?: keyof typeof ANSI }): string[] {
  const paint = painter(options.useColor);
  const accent = options.accent ?? 'cyan';
  const inner = Math.max(...lines.map((line) => line.text.length));
  const width = inner + 4;
  const body = (line: BoxLine): string => (line.style !== undefined ? paint(line.style, line.text) : line.text);

  if (options.columns !== undefined && width > options.columns) {
    const rule = paint(accent, '─'.repeat(Math.max(1, options.columns - 1)));
    return [rule, ...lines.map((line) => ` ${body(line)}`), rule];
  }
  return [
    paint(accent, `╭${'─'.repeat(width - 2)}╮`),
    ...lines.map((line) => `${paint(accent, '│')} ${body(line)}${' '.repeat(inner - line.text.length)} ${paint(accent, '│')}`),
    paint(accent, `╰${'─'.repeat(width - 2)}╯`),
  ];
}

/** The words the dashboard uses for each priority. */
const PRIORITY_LABELS = { highly_exploitable: 'Highly exploitable', exploitable: 'Exploitable', no_impact: 'No impact' } as const;

export interface FindingLevel {
  key: keyof typeof PRIORITY_LABELS | 'unrated';
  label: string;
  color: 'red' | 'yellow' | 'blue' | 'dim';
  count: number;
}

/**
 * The vulnerabilities at each priority, most urgent first. The dashboard's own counts when Patchstack sent
 * them; otherwise the per-package counts, which carry the same priority.
 */
export function findingLevels(summary: Pick<PackageSummary, 'severity' | 'priority'>): FindingLevel[] {
  const { priority, severity } = summary;
  return [
    { key: 'highly_exploitable', label: PRIORITY_LABELS.highly_exploitable, color: 'red', count: priority?.highlyExploitable ?? severity.high },
    { key: 'exploitable', label: PRIORITY_LABELS.exploitable, color: 'yellow', count: priority?.exploitable ?? severity.medium },
    { key: 'no_impact', label: PRIORITY_LABELS.no_impact, color: 'blue', count: priority?.noImpact ?? severity.low },
    { key: 'unrated', label: 'Unrated', color: 'dim', count: priority !== undefined ? 0 : severity.unknown },
  ];
}

/**
 * "5 vulnerabilities in 3 packages". The package count covers build tools too, so it is left out when some are
 * only there. When Patchstack knows a package is vulnerable but sent no vulnerability counts for it, only the
 * packages are counted: a zero would read as nothing found.
 */
export function countedVulnerabilities(summary: PackageSummary): { count: string; where: string } {
  const total = findingLevels(summary).reduce((sum, level) => sum + level.count, 0);
  const inBuildTools = summary.priority?.buildToolsOnly ?? 0;
  if (total === 0 && inBuildTools > 0) return { count: plural(inBuildTools, 'vulnerability', 'vulnerabilities'), where: ', only in build tools' };
  if (total === 0) return { count: plural(summary.vulnerable, 'vulnerable package', 'vulnerable packages'), where: '' };
  return {
    count: plural(total, 'vulnerability', 'vulnerabilities'),
    where: inBuildTools > 0 ? '' : ` in ${plural(summary.vulnerable, 'package', 'packages')}`,
  };
}

/** Said next to the counts for the vulnerabilities they leave out, or null when they leave none out. */
export function buildToolsNote(summary: PackageSummary): string | null {
  const inBuildTools = summary.priority?.buildToolsOnly ?? 0;
  const total = findingLevels(summary).reduce((sum, level) => sum + level.count, 0);
  return inBuildTools > 0 && total > 0 ? `${inBuildTools} more only in build tools` : null;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

const BAR_WIDTH = 20;

/** Said when nothing could be checked, so there is no result to show. */
export const UNCHECKED_NOTE = 'Patchstack will check them again shortly.';
/** Said next to counts from an earlier check, when the latest one did not finish. */
export const STALE_NOTE = 'The latest check did not finish, so there may be more. Patchstack will check again shortly.';

/**
 * What was found, as a heading and one bar per priority. Nothing when there is no summary, or it counts
 * no packages: the counts can trail the report by a moment, and an empty chart from a summary that has
 * not caught up would read as an all-clear. For the same reason a summary whose check did not finish
 * never says the packages are clear: it says they could not be checked, and that any counts it does
 * have may be short.
 *
 * The bars count vulnerabilities, not packages, so the heading says both numbers.
 */
export function renderFindings(summary: PackageSummary | null, options: { useColor: boolean }): string[] {
  if (summary === null || summary.total === 0) return [];
  const paint = painter(options.useColor);
  const lines: string[] = [];

  const levels = findingLevels(summary);
  if (summary.vulnerable === 0 && !summary.checkComplete) {
    lines.push(
      ` ${paint('yellow', '⚠')} ${paint('bold', `Could not check your ${summary.total} packages for vulnerabilities yet`)}`,
      `   ${UNCHECKED_NOTE}`,
    );
  } else if (summary.vulnerable === 0) {
    lines.push(` ${paint('green', '✔')} ${paint('bold', 'No known vulnerabilities')} in your ${summary.total} packages`);
  } else {
    const { count: found, where } = countedVulnerabilities(summary);
    lines.push(` ${paint('red', '⚠')} ${paint('bold', found)}${where}`);
    const most = Math.max(...levels.map(({ count }) => count));
    const labelWidth = Math.max(...levels.map(({ label }) => label.length));
    if (most > 0) lines.push('');
    for (const { key, label, color, count } of most > 0 ? levels : []) {
      if (count === 0 && key === 'unrated') continue;
      const filled = count === 0 ? 0 : Math.max(1, Math.round((count / most) * BAR_WIDTH));
      const bar = paint(color, '█'.repeat(filled)) + paint('dim', '░'.repeat(BAR_WIDTH - filled));
      lines.push(`   ${label.padEnd(labelWidth)}  ${bar}  ${count}`);
    }
    const note = buildToolsNote(summary);
    if (note !== null) lines.push('', `   ${paint('dim', note)}`);
    if (!summary.checkComplete) lines.push('', `   ${paint('dim', STALE_NOTE)}`);
  }
  if (summary.outdated > 0) {
    if (summary.vulnerable > 0) lines.push('');
    lines.push(`   ${paint('dim', `${summary.outdated} ${summary.outdated === 1 ? 'package is' : 'packages are'} outdated`)}`);
  }
  return lines;
}

/** A short menu of follow-up commands, each with what it is for. */
export function renderMenu(items: Array<{ command: string; does: string }>, options: { useColor: boolean }): string[] {
  if (items.length === 0) return [];
  const paint = painter(options.useColor);
  const width = Math.max(...items.map((item) => item.command.length));
  return items.map((item, index) =>
    `${index === 0 ? paint('bold', 'More') : '    '}  ${paint('cyan', item.command.padEnd(width))}  ${paint('dim', item.does)}`,
  );
}

/**
 * The banner `setup` opens with in a person's terminal: the Patchstack mark drawn in half blocks, then the
 * name. Never printed into a pipe, a build log or CI, where an assistant or a log reader would only pay for
 * it in lines.
 */
export function renderLogo(options: { useColor: boolean }): string[] {
  const paint = painter(options.useColor);
  const dark = (text: string): string => paint('brandDark', text);
  const light = (text: string): string => paint('brandLight', text);
  return [
    ` ${dark('████')}${light('████')}  ${paint('bold', 'patchstack')}`,
    ` ${light('▄▄')}${dark('▄▄')}${light('▀▀▀▀')}  ${paint('dim', "Checking your app's packages for known vulnerabilities")}`,
    '',
  ];
}

/**
 * The same mark for the Markdown summary, which an assistant passes on: two short lines in a code block,
 * because Markdown has no colour and would reflow the blocks outside one.
 */
export function renderMarkdownLogo(): string[] {
  return ['```', '████████  P A T C H S T A C K', '▄▄▄▄▀▀▀▀', '```', ''];
}

/** The vulnerable packages as a table: the version installed, its priority, and the version that fixes it. */
export function renderVulnerablePackages(findings: Pick<SiteFindings, 'packages' | 'packagesTotal'>, options: { useColor: boolean }): string[] {
  const { packages, packagesTotal } = findings;
  if (packages.length === 0) return [];
  const paint = painter(options.useColor);
  const rows = packages.map((entry) => ({
    name: entry.version !== null ? `${entry.name} ${entry.version}` : `${entry.name} (live app only)`,
    priority: entry.buildToolsOnly ? 'Build tools only' : PRIORITY_LABELS[entry.priority],
    found: plural(entry.vulnerabilities, 'vulnerability', 'vulnerabilities'),
    fix: fixFor(entry),
  }));
  const width = (key: 'name' | 'priority' | 'found'): number => Math.max(...rows.map((row) => row[key].length));
  const [name, priority, found] = [width('name'), width('priority'), width('found')];
  const more = packagesTotal - packages.length;
  return [
    ` ${paint('bold', 'Vulnerable packages')}`,
    ...rows.map((row) => `   ${row.name.padEnd(name)}  ${row.priority.padEnd(priority)}  ${row.found.padEnd(found)}  ${row.fix}`),
    ...(more > 0 ? [`   ${paint('dim', `${more} more in your dashboard`)}`] : []),
  ];
}

function fixFor({ version, fixedIn, withoutFix, mitigated, vulnerabilities }: VulnerablePackage): string {
  const update = version !== null ? `update to ${fixedIn}` : `fixed in ${fixedIn}`;
  // A fix Patchstack knows of but sent in a form this command does not print is still a fix.
  const none = withoutFix < vulnerabilities ? 'see your dashboard for the fix' : 'no fix yet';
  const fix = fixedIn === null ? none : withoutFix > 0 ? `${update} (${withoutFix} without a fix yet)` : update;
  if (mitigated === 0) return fix;
  return `${fix}; Patchstack blocks attacks on ${mitigated < vulnerabilities ? `${mitigated} of ${vulnerabilities}` : vulnerabilities === 1 ? 'it' : 'them'}`;
}
