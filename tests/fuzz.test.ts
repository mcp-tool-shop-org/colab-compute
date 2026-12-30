// SPDX-License-Identifier: MIT

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  COLAB_CARDS,
  COLAB_CARDS_LIST,
  buildNewSessionArgs,
  parseCardChain,
  parseColabSessions,
  parseColabUsage,
  scrubColabSecrets,
  validateSessionName,
} from '../src/index.js';

describe('property-based fuzz tests (fast-check)', () => {
  it('parseCardChain always returns at least one valid unique ColabCard', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (raw) => {
        const chain = parseCardChain(raw);
        expect(chain.length).toBeGreaterThanOrEqual(1);
        expect(new Set(chain).size).toBe(chain.length);
        for (const card of chain) {
          expect(COLAB_CARDS_LIST).toContain(card);
        }
      }),
    );
  });

  it('scrubColabSecrets never leaves colab-runtime-proxy-token values or Bearer tokens intact', () => {
    const tokenArb = fc
      .stringMatching(/^[A-Za-z0-9._~+-]{12,48}$/)
      .filter((s) => !s.includes('REDACTED'));
    fc.assert(
      fc.property(tokenArb, tokenArb, (proxyTok, bearerTok) => {
        const input = `err colab-runtime-proxy-token=${proxyTok}&ok=1 Authorization: Bearer ${bearerTok}`;
        const clean = scrubColabSecrets(input);
        expect(clean).not.toContain(proxyTok);
        expect(clean).not.toContain(bearerTok);
      }),
    );
  });

  it('buildNewSessionArgs never emits --high-mem on Standard-only cards and rejects unavailable cards', () => {
    const availableCards = COLAB_CARDS_LIST.filter((c) => COLAB_CARDS[c].available);
    const cardArb = fc.constantFrom(...availableCards);
    const shapeArb = fc.constantFrom('standard' as const, 'high-mem' as const);
    fc.assert(
      fc.property(cardArb, shapeArb, (card, shape) => {
        const { args, resolvedShape } = buildNewSessionArgs('fuzz-vm', card, shape);
        const spec = COLAB_CARDS[card];
        expect(spec.allowedShapes).toContain(resolvedShape);
        if (!spec.allowedShapes.includes('high-mem')) {
          expect(args).not.toContain('--high-mem');
        }
      }),
    );
    expect(() => buildNewSessionArgs('fuzz-vm', 'H100', 'standard')).toThrow(/unavailable/i);
  });

  it('parsers never throw on arbitrary strings and validateSessionName always rejects leading dashes', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (raw) => {
        const u = parseColabUsage(raw);
        expect(u).toHaveProperty('balanceCu');
        const s = parseColabSessions(raw);
        expect(Array.isArray(s)).toBe(true);
        expect(() => validateSessionName(`-${raw}`)).toThrow();
      }),
    );
  });
});
