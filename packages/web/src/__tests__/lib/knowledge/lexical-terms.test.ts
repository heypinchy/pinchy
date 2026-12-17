import { describe, expect, it } from "vitest";

import {
  LEXICAL_COMMON_TERM_DF,
  LEXICAL_RELATIVE_CUTOFF,
  commonTermsFallback,
  planLexicalTerms,
} from "@/lib/knowledge/lexical-terms";

const byLexeme = (plan: ReturnType<typeof planLexicalTerms>) =>
  new Map(plan.map((t) => [t.lexeme, t]));

describe("planLexicalTerms", () => {
  it("weights a rare term above a common one (BM25 idf)", () => {
    const plan = byLexeme(
      planLexicalTerms(
        [
          { lexeme: "passivation", df: 2 },
          { lexeme: "steel", df: 300 },
        ],
        1000
      )
    );

    expect(plan.get("passivation")!.idf).toBeCloseTo(Math.log(1 + (1000 - 2 + 0.5) / (2 + 0.5)));
    expect(plan.get("steel")!.idf).toBeCloseTo(Math.log(1 + (1000 - 300 + 0.5) / (300 + 0.5)));
    expect(plan.get("passivation")!.idf).toBeGreaterThan(plan.get("steel")!.idf);
  });

  it("drops a term no chunk contains: it can neither match nor rank", () => {
    const plan = planLexicalTerms(
      [
        { lexeme: "konformitätserklärung", df: 0 },
        { lexeme: "ks", df: 4 },
      ],
      100
    );

    expect(plan.map((t) => t.lexeme)).toEqual(["ks"]);
  });

  it("drops a term too common to tell chunks apart, so it never floods the lexical arm", () => {
    const plan = planLexicalTerms(
      [
        { lexeme: "data", df: LEXICAL_COMMON_TERM_DF },
        { lexeme: "h-77812", df: 1 },
      ],
      300_000
    );

    expect(plan.map((t) => t.lexeme)).toEqual(["h-77812"]);
  });

  it("returns no terms when every term is missing or common — the lexical arm stays empty", () => {
    expect(
      planLexicalTerms(
        [
          { lexeme: "data", df: LEXICAL_COMMON_TERM_DF },
          { lexeme: "zzz", df: 0 },
        ],
        300_000
      )
    ).toEqual([]);
    expect(planLexicalTerms([], 0)).toEqual([]);
  });

  it("lets only terms that can lift a chunk over the cutoff generate candidates", () => {
    // Rare code idf ≈ 6.0, three common words ≈ 0.7–0.9 each. Even all three
    // common words together stay below LEXICAL_RELATIVE_CUTOFF × the code's
    // idf, so a chunk matching only them can never survive the cutoff: they
    // add to a candidate's score but never make one.
    const plan = byLexeme(
      planLexicalTerms(
        [
          { lexeme: "-4410", df: 2 },
          { lexeme: "seal", df: 400 },
          { lexeme: "temperature", df: 450 },
          { lexeme: "maximum", df: 480 },
        ],
        1000
      )
    );

    const code = plan.get("-4410")!;
    const tail = ["seal", "temperature", "maximum"].map((l) => plan.get(l)!);
    expect(tail.reduce((s, t) => s + t.idf, 0)).toBeLessThan(LEXICAL_RELATIVE_CUTOFF * code.idf);
    expect(code.generatesCandidates).toBe(true);
    for (const t of tail) expect(t.generatesCandidates).toBe(false);
  });

  it("keeps a common term generating candidates once the tail is heavy enough to reach the cutoff", () => {
    const plan = byLexeme(
      planLexicalTerms(
        [
          { lexeme: "flash", df: 10 },
          { lexeme: "point", df: 12 },
          { lexeme: "cleaner", df: 15 },
        ],
        1000
      )
    );

    // Three similar idfs: each alone clears the cutoff relative to the best,
    // so each must be able to bring a chunk in.
    expect([...plan.values()].every((t) => t.generatesCandidates)).toBe(true);
  });

  it("marks a code, a searched-for term with a digit in it, so each code of a question gets its own best chunk", () => {
    const plan = byLexeme(
      planLexicalTerms(
        [
          { lexeme: "-4410", df: 2 },
          { lexeme: "1.4404", df: 3 },
          { lexeme: "svhc", df: 2 },
          { lexeme: "2", df: 600 },
        ],
        1000
      )
    );

    expect(plan.get("-4410")!.isCode).toBe(true);
    expect(plan.get("1.4404")!.isCode).toBe(true);
    expect(plan.get("svhc")!.isCode).toBe(false);
    // Too common to search for candidates: it only adds weight, so it cannot
    // bring in a chunk of its own either.
    expect(plan.get("2")!.generatesCandidates).toBe(false);
    expect(plan.get("2")!.isCode).toBe(false);
  });
});

describe("commonTermsFallback", () => {
  it("matches every common word of a question when none of its words is rare enough to weigh", () => {
    expect(
      commonTermsFallback(
        [
          { lexeme: "vacation", df: LEXICAL_COMMON_TERM_DF },
          { lexeme: "policy", df: LEXICAL_COMMON_TERM_DF + 1 },
          // A word no chunk contains would make the AND match nothing.
          { lexeme: "vacaton", df: 0 },
        ],
        LEXICAL_COMMON_TERM_DF
      )
    ).toEqual(["vacation", "policy"]);
  });

  it("stays out of the way when a word of the question is rare enough to weigh", () => {
    expect(
      commonTermsFallback(
        [
          { lexeme: "policy", df: LEXICAL_COMMON_TERM_DF },
          { lexeme: "sabbatical", df: LEXICAL_COMMON_TERM_DF - 1 },
        ],
        LEXICAL_COMMON_TERM_DF
      )
    ).toEqual([]);
  });

  it("finds nothing to match when no chunk contains any word of the question", () => {
    expect(commonTermsFallback([{ lexeme: "vacaton", df: 0 }], LEXICAL_COMMON_TERM_DF)).toEqual([]);
  });
});
