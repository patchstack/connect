import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findEleventyLayouts } from '../src/eleventy.js';
import { collectGuideState, guideMissing, needsSourceProductionMarker, resolveWidgetFileHint } from '../src/guide.js';
import { buildWidgetTag, ensureSourceWidget, removeSourceWidget } from '../src/widget.js';

const UUID = '550e8400-e29b-41d4-a716-446655440000';
const DOCUMENT = '<html><body>\n{{ content | safe }}\n</body></html>\n';

let dir: string;

const write = (file: string, content: string): void => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), content);
};
const read = (file: string): string => readFileSync(path.join(dir, file), 'utf8');
const page = (layout: string): string => `---\nlayout: ${layout}\n---\n# Home\n`;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'eleventy-'));
  write('package.json', '{"devDependencies":{"@11ty/eleventy":"^3.0.0"}}');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('Eleventy layouts', () => {
  it('adds the tag to the layout the home page names, following the chain', () => {
    write('index.md', page('home'));
    write('_includes/home.njk', page('base.njk'));
    write('_includes/base.njk', DOCUMENT);
    write('_includes/other.njk', DOCUMENT);

    expect(ensureSourceWidget(dir, UUID)).toEqual({ shell: '_includes/base.njk', action: 'added' });
    expect(read('_includes/base.njk')).toContain(buildWidgetTag(UUID));
    expect(needsSourceProductionMarker({ siteUuid: UUID, widgetFileHint: resolveWidgetFileHint(dir, 'eleventy') } as never)).toBe(false);
  });

  it('adds the tag to the only layout that closes <body>', () => {
    write('_includes/base.liquid', DOCUMENT);
    write('_includes/nav.liquid', '<nav></nav>');

    expect(ensureSourceWidget(dir, UUID)).toEqual({ shell: '_includes/base.liquid', action: 'added' });
  });

  it('names the layouts instead of picking between them', async () => {
    write('_includes/a.njk', DOCUMENT);
    write('_includes/b.njk', DOCUMENT);
    write('.patchstackrc.json', JSON.stringify({ siteUuid: UUID }));

    expect(ensureSourceWidget(dir, UUID).action).toBe('no-shell');
    const missing = guideMissing(await collectGuideState(dir));
    expect(missing.flatMap((item) => item.hint ?? [])).toContain(
      'Add this to the layout your pages use (_includes/a.njk, _includes/b.njk), just before </body>:',
    );
  });

  it.each([
    ['eleventy.config.js', 'export const config = { dir: { input: "src", includes: "_parts", layouts: "_layouts" } };'],
    ['.eleventy.js', 'module.exports = (c) => { c.setInputDirectory("src"); c.setLayoutsDirectory("_layouts"); };'],
  ])('reads the directories named in %s', (config, source) => {
    write(config, source);
    write('src/index.md', page('base'));
    write('src/_layouts/base.njk', DOCUMENT);
    write('src/_layouts/other.njk', DOCUMENT);

    expect(findEleventyLayouts(dir)?.shell).toBe('src/_layouts/base.njk');
  });

  it('ignores a configured directory outside the project', () => {
    write('eleventy.config.js', 'export const config = { dir: { includes: "../../elsewhere" } };');
    write('_includes/base.njk', DOCUMENT);

    expect(findEleventyLayouts(dir)?.shell).toBe('_includes/base.njk');
  });

  it('counts a tag added by hand to a layout, and adds no second one', async () => {
    write('index.md', page('base.njk'));
    write('_includes/base.njk', DOCUMENT);
    write('_includes/foot.njk', `<script src="https://cdn.patchstack.com/patchstack-widget.js" data-site-uuid="${UUID}" defer></script>`);
    write('.patchstackrc.json', JSON.stringify({ siteUuid: UUID }));

    expect((await collectGuideState(dir)).widgetInstalled).toBe(true);
    expect(ensureSourceWidget(dir, UUID)).toEqual({ shell: '_includes/foot.njk', action: 'manual' });
  });

  it('leaves a project built by another framework alone', () => {
    write('package.json', '{"dependencies":{"next":"^15.0.0","@11ty/eleventy":"^3.0.0"}}');
    write('app/layout.tsx', DOCUMENT);

    expect(findEleventyLayouts(dir)).toBeNull();
    expect(resolveWidgetFileHint(dir, 'next')).toBe('app/layout.tsx');
  });

  it('does not count a tag that is only in the build output', async () => {
    write('_site/index.html', buildWidgetTag(UUID));

    expect((await collectGuideState(dir)).widgetInstalled).toBe(false);
  });

  it('removes the tag after another layout makes the choice ambiguous', () => {
    write('_includes/base.njk', DOCUMENT);
    ensureSourceWidget(dir, UUID);
    write('_includes/second.njk', DOCUMENT);

    expect(removeSourceWidget(dir)).toEqual({ shell: '_includes/base.njk', action: 'removed' });
    expect(read('_includes/base.njk')).toBe(DOCUMENT);
  });
});
