import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { usage } from './cli.js';

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const channels = [0, 2, 4].map((i) => {
    const s = parseInt(clean.slice(i, i + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

describe('cli usage', () => {
  it('names --runs, --serial, seat ids, and the exit-code contract', () => {
    const u = usage();
    expect(u).toMatch(/--runs/);
    expect(u).toMatch(/--serial/);
    expect(u).toMatch(/seat id/);
    expect(u).toMatch(/Exit codes/);
    expect(u).toMatch(/check <config\.json>/);
  });

  it('documents diff, its acceptance file and exit code 5', () => {
    const u = usage();
    expect(u).toMatch(/diff <config\.json> --base <label> --head <label> \[--accept <file>\]/);
    expect(u).toMatch(/5 diff found open regressions/);
  });
});

describe('starlight light mode contrast', () => {
  it('scopes light-mode accent tokens to meet WCAG 2.2 AA (>= 4.5:1)', () => {
    const css = readFileSync(resolve(process.cwd(), 'site', 'src', 'styles', 'starlight-custom.css'), 'utf8');
    expect(css).toMatch(/:root\[data-theme='dark'\]/);
    const lightBlock = css.match(/:root\[data-theme='light'\]\s*\{([^}]+)\}/);
    expect(lightBlock).not.toBeNull();
    const vars = Object.fromEntries(
      [...lightBlock![1].matchAll(/(--sl-color-accent(?:-(?:low|high))?)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)]
        .map((m) => [m[1], m[2]]),
    );
    expect(vars['--sl-color-accent']).toBeDefined();
    expect(vars['--sl-color-accent-high']).toBeDefined();
    expect(vars['--sl-color-accent-low']).toBeDefined();

    // Accent on white page & white text on active sidebar pill, plus light sidebar (#f6f6f6)
    expect(contrastRatio(vars['--sl-color-accent'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(vars['--sl-color-accent'], '#f6f6f6')).toBeGreaterThanOrEqual(4.5);
    // Accent-high text on white, light sidebar, and accent-low callout surface
    expect(contrastRatio(vars['--sl-color-accent-high'], '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(vars['--sl-color-accent-high'], '#f6f6f6')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(vars['--sl-color-accent-high'], vars['--sl-color-accent-low'])).toBeGreaterThanOrEqual(4.5);
  });
});

describe('landing page 320px reflow (WCAG 2.2 SC 1.4.10)', () => {
  it('prevents grid items, code blocks, and data tables from overflowing horizontally', () => {
    const css = readFileSync(resolve(process.cwd(), 'site', 'src', 'styles', 'global.css'), 'utf8');
    expect(css).toMatch(/\.grid\s*>\s*\*\s*\{[^}]*min-width\s*:\s*0\s*;/);
    expect(css).toMatch(/pre\s*\{[^}]*overflow-x\s*:\s*auto\s*;/);
    expect(css).toMatch(/\.overflow-hidden:has\(\s*>\s*table\s*\)\s*\{[^}]*overflow-x\s*:\s*auto\s*;/);
  });
});
