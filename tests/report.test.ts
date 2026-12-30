import { describe, expect, it } from 'vitest';

import type { PackageSummary } from '../src/client.js';
import { readFileSync } from 'node:fs';

import { SECRET_CONFIG_FILENAME } from '../src/config.js';
import {
  BUILD_SCRIPTS_CHANGE,
  INSTALL_SCRIPT_CHANGE,
  NEXT_REPLY,
  renderNext,
  renderStatus,
  renderSummary,
  SUMMARY_AGAIN,
  SUMMARY_HEADING,
  BUILDER_SAVED_CHECK,
  NEXT_INTRO,
  SETUP_NOT_FINISHED,
  SUMMARY_INTRO,
  summaryClosingLine,
  WIDGET_OFFER,
  type StatusReport,
} from '../src/report.js';
import type { NextStepContext, Progress } from '../src/progress.js';

const context: NextStepContext = {
  installCommand: 'npm install --save @patchstack/connect',
  siteUuid: '550e8400-e29b-41d4-a716-446655440000',
  claimUrl: 'https://app.example.com/monitor/claim?site=550e8400-e29b-41d4-a716-446655440000',
  environment: 'local',
  environmentSource: null,
};

const notConnected: Progress = { installed: true, connected: false, synced: true, deployed: false };

const summary = (overrides: Partial<PackageSummary> = {}): PackageSummary => ({
  vulnerable: 3,
  outdated: 12,
  total: 89,
  severity: { high: 1, medium: 3, low: 1, unknown: 0 },
  checkComplete: true,
  ...overrides,
});

const report = (overrides: Partial<StatusReport> = {}): StatusReport => ({
  done: ['Checked 89 packages', 'Added this project to Patchstack'],
  missing: [
    { key: 'not-connected', text: 'Not connected to your Patchstack account', hint: ['Until it is, anyone can connect it.'] },
    {
      key: 'runtime-restart',
      text: 'Load the new protection in your running app',
      hint: ['Restart the preview/server.'],
      plain: { text: 'Restart your app to turn protection on', hint: ['Your live app gets it on your next deploy.'] },
    },
  ],
  checked: 89,
  findings: summary(),
  ...overrides,
});

describe('renderStatus concise', () => {
  it('puts what to do first, then the checklist, the link in a box, the findings and the menu', () => {
    const lines = renderStatus('Patchstack setup', report({ rules: 12 }), notConnected, context, {
      useColor: false,
      concise: true,
      menu: [{ command: 'npx @patchstack/connect vulns', does: 'vulnerability details' }],
    });
    const title = '➜ Next: connect your Patchstack account to see the details and turn on protection';
    const url = `  ${context.claimUrl}`;
    const inner = Math.max(title.length, url.length);

    expect(lines).toEqual([
      'Patchstack checked 89 packages',
      '',
      'To do',
      ' ✘ Restart your app to turn protection on',
      '   Your live app gets it on your next deploy.',
      '',
      ' ✔ Patchstack installed',
      ' ✘ Connect your Patchstack account',
      ' ✔ Packages checked on this computer',
      ' ✘ Deploy to protect your live app',
      '',
      `╭${'─'.repeat(inner + 2)}╮`,
      `│ ${title.padEnd(inner)} │`,
      `│ ${url.padEnd(inner)} │`,
      `╰${'─'.repeat(inner + 2)}╯`,
      '  Already connected? Run: npx @patchstack/connect go-live',
      '',
      ' ⚠ 5 vulnerabilities in 3 packages',
      '',
      '   Highly exploitable  ███████░░░░░░░░░░░░░  1',
      '   Exploitable         ████████████████████  3',
      '   No impact           ███████░░░░░░░░░░░░░  1',
      '',
      '   12 packages are outdated',
      '   12 protection rules from Patchstack',
      '',
      'More  npx @patchstack/connect vulns  vulnerability details',
    ]);
  });

  it('keeps the usual next step when nothing vulnerable was found', () => {
    const lines = renderStatus(
      'Patchstack setup',
      report({ findings: null }),
      notConnected,
      context,
      { useColor: false, concise: true },
    );

    expect(lines.some((line) => line.includes('➜ Next: connect your Patchstack account to turn on protection'))).toBe(true);
    expect(lines.some((line) => line.includes('⚠'))).toBe(false);
  });

  it('leaves out the restart while protection is not in place yet', () => {
    const lines = renderStatus(
      'Patchstack setup',
      report({
        missing: [
          ...report().missing,
          { key: 'runtime-protection', text: 'Runtime protection: no server file found', plain: { text: 'Protection needs to know where your server starts' } },
        ],
      }),
      notConnected,
      context,
      { useColor: false, concise: true },
    );

    expect(lines).toContain(' ✘ Protection needs to know where your server starts');
    expect(lines.some((line) => line.includes('Restart your app'))).toBe(false);
  });

  it('keeps verified readiness visible without claiming that rules are blocking', () => {
    const confirmed = 'Rules for this app are ready (none currently apply). This does not confirm active blocking.';
    const lines = renderStatus('Patchstack setup', report({ confirmed: [confirmed], rules: 0 }), notConnected, context, { useColor: false, concise: true });

    expect(lines).toContain(` ✔ ${confirmed}`);
  });

  it('prints the full report with --verbose', () => {
    const lines = renderStatus('Patchstack setup', report(), notConnected, context, {
      useColor: false,
      concise: true,
      verbose: true,
    });

    expect(lines[0]).toBe('Patchstack setup');
    expect(lines).toContain('Done');
    expect(lines).toContain(' ✘ Not connected to your Patchstack account');
  });

  it('leaves the default report unchanged', () => {
    const lines = renderStatus('Patchstack setup', report(), notConnected, context, { useColor: false });

    expect(lines.slice(0, 5)).toEqual([
      'Patchstack setup',
      '',
      'Done',
      ' ✔ Checked 89 packages',
      ' ✔ Added this project to Patchstack',
    ]);
    expect(lines.some((line) => line.includes('⚠'))).toBe(false);
  });
});

const noServerItem = {
  key: 'runtime-protection',
  text: 'Runtime protection: no server file found',
  note: true,
  plain: {
    text: 'No server was found in this project, so Patchstack checks its packages. Blocking attacks needs a server.',
    hint: ['Has your app got a server? Run: npx @patchstack/connect protect'],
  },
};

describe('an app with no server', () => {
  it('shows the missing server as something to know, not a step left undone, and promises no protection', () => {
    const lines = renderStatus('Patchstack setup', report({ missing: [noServerItem] }), notConnected, context, { useColor: false, concise: true });

    expect(lines).not.toContain('To do');
    expect(lines).toContain('  ℹ No server was found in this project, so Patchstack checks its packages. Blocking attacks needs a server.');
    expect(lines.some((line) => line.includes('➜ Next: connect your Patchstack account to see the details '))).toBe(true);
    expect(lines.some((line) => line.includes('turn on protection'))).toBe(false);
    expect(lines).toContain(' ✘ Publish your app');
    expect(lines).not.toContain(' ✘ Deploy to protect your live app');
  });
});

const LOGO = ['```', '████████  P A T C H S T A C K', '▄▄▄▄▀▀▀▀', '```', ''];

describe('renderSummary', () => {
  it('writes the message to pass on: findings as the heading, what to do with the full link, and the word to say next', () => {
    const lines = renderSummary(report({ rules: 12 }), notConnected, context, { widgetOnPage: true, dashboardUrl: null });

    expect(lines).toEqual([
      ...LOGO,
      '### 🛡️ Checked 89 packages: 5 vulnerabilities in 3 packages (1 highly exploitable)',
      '',
      '#### 👉 Connect your Patchstack account to see the details and protect your live app from common attacks, secret leaks and future vulnerabilities',
      '',
      context.claimUrl,
      '',
      `When you've connected, say **done**, and we'll get your live app protected.`,
      '',
      '#### What Patchstack found',
      '🔴 Highly exploitable **1** · 🟠 Exploitable **3** · 🔵 No impact **1** · 12 packages outdated · 12 protection rules from Patchstack',
      '',
      "**Reload your app's preview page.** The Patchstack widget appears in a bottom corner of the page.",
    ]);
    const clean = summary({ vulnerable: 0, outdated: 0, severity: { high: 0, medium: 0, low: 0, unknown: 0 } });
    expect(renderSummary(report({ findings: clean }), notConnected, context, { widgetOnPage: false, dashboardUrl: null })).toContain(
      '#### 👉 Connect your Patchstack account to protect your live app from common attacks, secret leaks and future vulnerabilities',
    );
  });

  it('gives a browser-only app with nothing found one path: the link, then the word to say', () => {
    const clean = summary({ vulnerable: 0, outdated: 0, total: 42, severity: { high: 0, medium: 0, low: 0, unknown: 0 } });
    const changed = [
      { file: 'package.json', what: 'added @patchstack/connect' },
      { file: 'package.json', what: BUILD_SCRIPTS_CHANGE },
      { file: SECRET_CONFIG_FILENAME, what: 'API key, ignored by git. Never commit it' },
      { file: 'index.html', what: 'the Patchstack widget' },
    ];
    const lines = renderSummary(report({ checked: 42, findings: clean, missing: [noServerItem], changed }), notConnected, context, { widgetOnPage: true, dashboardUrl: null });

    expect(lines).toEqual([
      ...LOGO,
      '### 🛡️ Checked 42 packages: no known vulnerabilities',
      '',
      '#### 👉 Connect your Patchstack account to see the details',
      '',
      context.claimUrl,
      '',
      `When you've connected, say **done**.`,
      '',
      "**Reload your app's preview page.** The Patchstack widget appears in a bottom corner of the page.",
      '',
      `_Patchstack is now part of your install and build. Your API key is in \`${SECRET_CONFIG_FILENAME}\`: git ignores it, so never share it._`,
    ]);
  });

  it('offers the widget in one line only when setup left it out', () => {
    const offered = renderSummary(report(), notConnected, context, { widgetOnPage: false, offerWidget: true, dashboardUrl: null });
    expect(offered.filter((line) => line === WIDGET_OFFER)).toHaveLength(1);
    expect(renderSummary(report(), notConnected, context, { widgetOnPage: false, dashboardUrl: null })).not.toContain(WIDGET_OFFER);
    expect(renderSummary(report(), notConnected, context, { widgetOnPage: true, offerWidget: true, dashboardUrl: null })).not.toContain(WIDGET_OFFER);
  });

  it('says a package is vulnerable when no vulnerability counts came with it', () => {
    const uncounted = summary({ vulnerable: 1, outdated: 2, severity: { high: 0, medium: 0, low: 0, unknown: 0 } });
    const lines = renderSummary(report({ checked: 89, findings: uncounted, rules: 0 }), notConnected, context, { widgetOnPage: false, dashboardUrl: null });

    expect(lines).toContain('### 🛡️ Checked 89 packages: 1 vulnerable package');
    expect(lines).toContain('1 vulnerable package · 2 packages outdated');
  });

  it('never reports no known vulnerabilities when the check did not finish', () => {
    const unchecked = summary({ vulnerable: 0, outdated: 2, total: 68, checkComplete: false, severity: { high: 0, medium: 0, low: 0, unknown: 0 } });
    const lines = renderSummary(report({ checked: 68, findings: unchecked }), notConnected, context, { widgetOnPage: false, dashboardUrl: null });

    expect(lines).toContain('### 🛡️ Found 68 packages: could not check them for vulnerabilities yet');
    expect(lines).toContain('Patchstack will check them again shortly.');
    expect(lines).toContain('Vulnerabilities not checked yet · 2 packages outdated');
    expect(lines.join('\n')).not.toMatch(/no known vulnerabilities/i);
  });

  it('says counts from an earlier check may be short when the latest one did not finish', () => {
    const lines = renderSummary(report({ findings: summary({ checkComplete: false }) }), notConnected, context, { widgetOnPage: false, dashboardUrl: null });

    expect(lines).toContain('The latest check did not finish, so there may be more. Patchstack will check again shortly.');
  });

  it('makes no protection claims for an app with no server, and leaves the missing server to the dashboard', () => {
    const input = report({ rules: 12, confirmed: ['Rules for this app are ready.'], missing: [noServerItem] });
    const text = renderSummary(input, notConnected, context, { widgetOnPage: false, dashboardUrl: null }).join('\n');

    expect(text).not.toMatch(/protection rules|turn on protection|Restart your app/);
    expect(text).not.toContain('No server was found');
    expect(text).not.toContain("Don't forget to republish");
    expect(text).not.toContain('widget');
    expect(text).not.toContain('Rules for this app are ready');
    expect(renderStatus('Patchstack setup', input, notConnected, context, { useColor: false, concise: true }).join('\n')).not.toContain('Rules for this app are ready');
  });

  it('says only the parts of the project it changed', () => {
    const installOnly = [{ file: 'package.json', what: INSTALL_SCRIPT_CHANGE }];
    expect(renderSummary(report({ changed: installOnly }), notConnected, context, { widgetOnPage: false, dashboardUrl: null }).join('\n')).toContain('_Patchstack is now part of your install._');
    expect(renderSummary(report(), notConnected, context, { widgetOnPage: false, dashboardUrl: null }).join('\n')).not.toContain('part of your');
    expect(renderSummary(report(), notConnected, context, { widgetOnPage: false, dashboardUrl: null }).join('\n')).not.toContain('API key');
  });

  it('gives the person one step and leaves the steps an assistant takes to the report', () => {
    const confirmed = 'Rules for this app are ready (none currently apply). This does not confirm active blocking.';
    const missing = [
      { key: 'not-connected', text: 'Not connected to your Patchstack account' },
      { key: 'rules-pull', text: 'Live rule lookup is incomplete', plain: { text: 'Could not fetch protection rules', hint: ['Run setup again.'] } },
      { key: 'runtime-activation', text: 'Runtime protection has not been checked in a running app', plain: { text: 'Protection has not been checked in a running app yet' } },
      { key: 'dev-only-install', text: 'Installed as a development tool only', plain: { text: 'Patchstack is installed for development only', hint: ['Run: npm install --save-prod @patchstack/connect'] } },
    ];
    const input = report({ confirmed: [confirmed], missing });
    const text = renderSummary(input, notConnected, context, { widgetOnPage: false, dashboardUrl: null }).join('\n');

    expect(text).toContain('#### 👉 Connect your Patchstack account');
    expect(text).toContain(confirmed);
    expect(text).not.toMatch(/What to do now|Could not fetch protection rules|running app|development only|redeploy/);
    const status = renderStatus('Patchstack setup', input, notConnected, context, { useColor: false, concise: true }).join('\n');
    for (const item of missing.slice(1)) expect(status).toContain(item.plain.text);
  });

  it('gives a connected site its dashboard link, so an assistant never has to write one', () => {
    const dashboardUrl = 'https://app.example.com/site/123/monitoring';
    const lines = renderSummary(report({ missing: [] }), { ...notConnected, connected: true }, context, { widgetOnPage: false, dashboardUrl });

    expect(lines.slice(LOGO.length, LOGO.length + 4)).toEqual([
      '### 🛡️ Checked 89 packages: 5 vulnerabilities in 3 packages (1 highly exploitable)',
      '',
      `See what Patchstack found in your dashboard: ${dashboardUrl}`,
      '',
    ]);
    expect(lines.join('\n')).not.toContain(context.claimUrl);
    expect(renderSummary(report(), notConnected, context, { widgetOnPage: false, dashboardUrl }).join('\n')).not.toContain(dashboardUrl);
  });

  it('answers the deploy step with the word to say, not a command the person cannot run', () => {
    const connected = { ...notConnected, connected: true };
    const text = renderSummary(report({ missing: [] }), connected, context, { widgetOnPage: false, dashboardUrl: null }).join('\n');

    expect(text).toContain('Say **done** to get the steps for your host.');
    expect(text).not.toContain('go-live');
    expect(text).not.toContain("When that's done");
  });

  it('never states a count the run did not get', () => {
    const lines = renderSummary(report({ findings: null, rules: 12 }), notConnected, context, { widgetOnPage: false, dashboardUrl: null });
    expect(lines[5]).toBe('### 🛡️ Checked 89 packages, now watching them');
    expect(lines[7]).toBe('12 protection rules from Patchstack.');
  });

  it('ends on the word AGENT-INSTALL.md maps to next, and the doc still maps the summary for later', () => {
    const doc = readFileSync(new URL('../AGENT-INSTALL.md', import.meta.url), 'utf8');
    const table = doc.slice(doc.indexOf('### Commands for later'), doc.indexOf('**The project\'s credential.**')).split('\n');
    expect(table.some((row) => row.includes(`"${NEXT_REPLY}"`) && row.includes('`npx @patchstack/connect next`'))).toBe(true);
    expect(table.some((row) => row.includes(`"${SUMMARY_AGAIN}"`) && row.includes('`npx @patchstack/connect summary`'))).toBe(true);
    expect(SUMMARY_INTRO).toContain(`"${NEXT_REPLY}"`);
    expect(SUMMARY_INTRO).toContain('npx @patchstack/connect next');
  });
});

describe('renderNext', () => {
  const options = { link: context.claimUrl, goLive: ['Go live on Vercel', '', ' 1. Add your Patchstack key to Vercel'], hosts: ['Vercel', 'Netlify', 'Lovable'] };

  it('repeats the link until the account is connected', () => {
    expect(renderNext(notConnected, context, options)).toEqual([
      "### ⏳ Your Patchstack account isn't connected yet",
      '',
      context.claimUrl,
      '',
      `When you've connected, say **done**.`,
    ]);
  });

  it('moves on to going live once connected, with the steps for the host', () => {
    const lines = renderNext({ ...notConnected, connected: true }, context, options);
    expect(lines).toEqual([
      '### ✅ Your Patchstack account is connected',
      '',
      `See what Patchstack found in your dashboard: ${context.claimUrl}`,
      '',
      '#### 👉 Deploy to protect your live app',
      '',
      '```',
      ...options.goLive,
      '```',
      '',
      '_Your Patchstack dashboard shows your live app once it reports in._',
    ]);
  });

  it('asks where the app is hosted when the project does not say', () => {
    const lines = renderNext({ ...notConnected, connected: true }, context, { ...options, goLive: null });
    expect(lines[lines.length - 1]).toBe('Where is your app hosted? Say its name: Vercel, Netlify or Lovable.');
  });

  it('tells a widget project how to open the panel on the live site, after the production deploy', () => {
    const production = { ...context, environment: 'production' as const };
    const lines = renderNext({ ...notConnected, connected: true }, production, {
      ...options,
      liveWidget: ['On your live site, open https://example.com/#patchstack to see the Patchstack panel.', "Visitors don't see it."],
    });
    expect(lines.join('\n')).toContain('open https://example.com/#patchstack');
    expect(renderNext({ ...notConnected, connected: true }, production, options).join('\n')).not.toContain('#patchstack');
  });

  it('says publish, not protect, for an app with no server', () => {
    const lines = renderNext({ ...notConnected, connected: true }, { ...context, noServer: true }, options);
    expect(lines).toContain('#### 👉 Publish your app');
  });
});

describe('summaryClosingLine', () => {
  it('carries the link to connect until the site has an owner, then the link to its dashboard', () => {
    expect(summaryClosingLine(false, context.claimUrl)).toBe(
      `The summary above is for the person. Their link to connect their Patchstack account: ${context.claimUrl}`,
    );
    expect(summaryClosingLine(true, 'https://app.example.com/site/7/monitoring')).toBe(
      'The summary above is for the person. Their Patchstack dashboard: https://app.example.com/site/7/monitoring',
    );
    expect(summaryClosingLine(true, null)).toBe(
      'The summary above is for the person: it has their result and their next step.',
    );
  });
});

describe('the summary heading', () => {
  it('is the one AGENT-INSTALL.md tells an assistant to pass on, in the usual path and the plain HTML path', () => {
    const doc = readFileSync(new URL('../AGENT-INSTALL.md', import.meta.url), 'utf8');
    const usualPath = doc.slice(doc.indexOf('### JS/Node applications — the usual path'), doc.indexOf('## Before you start'));
    const plainHtml = doc.slice(doc.indexOf('#### Creating a Node project for a plain HTML site'), doc.indexOf('### JS/Node applications — the usual path'));
    for (const section of [doc.slice(0, doc.indexOf('## Choose the project path first')), usualPath, plainHtml]) {
      expect(section).toContain(`\`${SUMMARY_HEADING}\``);
    }
  });
});

describe('the lines setup and next print for an assistant', () => {
  it('say what the message is and who it is for, not what the assistant has to reply', () => {
    for (const line of [SUMMARY_INTRO, NEXT_INTRO, SETUP_NOT_FINISHED, BUILDER_SAVED_CHECK, summaryClosingLine(false, 'l'), summaryClosingLine(true, 'l'), summaryClosingLine(false, null)]) {
      expect(line).not.toMatch(/your (final )?(reply|message)|as written|you must|must include/i);
    }
  });
});
