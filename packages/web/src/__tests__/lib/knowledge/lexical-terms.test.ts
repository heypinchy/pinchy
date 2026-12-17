import { describe, expect, it } from "vitest";

import {
  LEXICAL_COMMON_TERM_DF,
  LEXICAL_RELATIVE_CUTOFF,
  LEXICAL_MAX_QUERY_TERMS,
  codeCandidates,
  commonTermsFallback,
  selectQueryLexemes,
  planCodes,
  planLexicalTerms,
  type LexicalTermFrequency,
} from "@/lib/knowledge/lexical-terms";

const byLexeme = (plan: ReturnType<typeof planLexicalTerms>) =>
  new Map(plan.map((t) => [t.lexeme, t]));

/**
 * The codes of a question whose words split into `words`, the way
 * retrieve.ts plans them. `together` is how many chunks name a code of several
 * terms, keyed by its terms in order, joined with a space; a single term's
 * count is its own df.
 */
function codesOf(
  words: string[][],
  frequencies: LexicalTermFrequency[],
  n: number,
  together: Record<string, number> = {}
): string[][] {
  const terms = planLexicalTerms(frequencies, n);
  const df = new Map(frequencies.map((f) => [f.lexeme, f.df]));
  const candidates = codeCandidates(words, terms).map((lexemes) => {
    const key = lexemes.join(" ");
    if (lexemes.length > 1 && !(key in together)) throw new Error(`no count for "${key}"`);
    return { lexemes, df: lexemes.length === 1 ? df.get(lexemes[0])! : together[key] };
  });
  return planCodes(candidates, terms, n);
}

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

describe("selectQueryLexemes", () => {
  it("keeps every word of an ordinary question", () => {
    expect(selectQueryLexemes(["temperature", "-4410", "seal"]).sort()).toEqual(
      ["-4410", "seal", "temperature"].sort()
    );
  });

  it("keeps the codes and then the longest words of a question pasted with too many words", () => {
    const filler = Array.from(
      { length: 2 * LEXICAL_MAX_QUERY_TERMS },
      (_, i) => `aword${String.fromCharCode(97 + (i % 26))}${"x".repeat(i % 5)}`
    );
    const words = [...new Set(filler)];
    const picked = selectQueryLexemes([...words, "vc118", "-3.1", "zebrafinches"]);

    expect(picked).toHaveLength(LEXICAL_MAX_QUERY_TERMS);
    expect(picked).toContain("vc118");
    expect(picked).toContain("-3.1");
    expect(picked).toContain("zebrafinches");
  });
});

describe("which terms count as codes", () => {
  it("marks a code, a searched-for term with a digit in it, so each code of a question gets its own best chunk", () => {
    const codes = codesOf(
      [["-4410"], ["1.4404"], ["svhc"], ["2"]],
      [
        { lexeme: "-4410", df: 2 },
        { lexeme: "1.4404", df: 3 },
        { lexeme: "svhc", df: 2 },
        { lexeme: "2", df: 600 },
      ],
      1000
    );

    // "svhc" has no digit. "2" is too common to search for candidates, so it
    // cannot bring in a chunk of its own either.
    expect(codes).toEqual([["-4410"], ["1.4404"]]);
  });

  it("doesn't count a year as a code when it weighs far less than the question's rarest term", () => {
    // n = 10000: the code's idf is about 8.3, the year's about 3.5. The two
    // everyday words below the year make it search for chunks, but a year in
    // hundreds of chunks is not what the question is about.
    const frequencies = [
      { lexeme: "temperature", df: 1500 },
      { lexeme: "seal", df: 600 },
      { lexeme: "2024", df: 300 },
      { lexeme: "-4410", df: 2 },
    ];
    const planned = byLexeme(planLexicalTerms(frequencies, 10000));
    const codes = codesOf([["temperature"], ["seal"], ["2024"], ["-4410"]], frequencies, 10000);

    expect(planned.get("2024")!.generatesCandidates).toBe(true);
    expect(codes).toEqual([["-4410"]]);
  });

  it("still counts a code that is several times more common than the question's rarest one", () => {
    // n = 10000: -4410 in 2 chunks (idf about 8.3), -4420 in 10 (about 6.9).
    const codes = codesOf(
      [["-4410"], ["-4420"]],
      [
        { lexeme: "-4410", df: 2 },
        { lexeme: "-4420", df: 10 },
      ],
      10000
    );

    expect(codes).toEqual([["-4410"], ["-4420"]]);
  });

  it("counts a part number the tokenizer splits into several numbers as one code", () => {
    // "VC-118-02" is "vc", "-118" and "-02" to the tokenizer. Counted one by
    // one, a data sheet naming it held two codes, and only a chunk holding
    // exactly one code gets a cutoff of its own.
    const codes = codesOf(
      [
        ["vc", "-118", "-02"],
        ["ks", "-4410", "c"],
      ],
      [
        { lexeme: "vc", df: 3 },
        { lexeme: "-118", df: 3 },
        { lexeme: "-02", df: 3 },
        { lexeme: "ks", df: 2 },
        { lexeme: "-4410", df: 2 },
        { lexeme: "c", df: 40 },
      ],
      1000,
      { "vc -118 -02": 2, "ks -4410 c": 2 }
    );

    expect(codes).toEqual([
      ["ks", "-4410", "c"],
      ["vc", "-118", "-02"],
    ]);
  });

  it("weighs a part number by the chunks that hold all its parts, though each part alone is common", () => {
    // n = 10000. KS-4410-C sets the bar: about 8.3 × 0.7. Each part of
    // VC-118-02 is in dozens of chunks and weighs less than that, but only
    // two chunks name the whole part number.
    const codes = codesOf(
      [["vc", "-118", "-02"], ["-4410"]],
      [
        { lexeme: "vc", df: 60 },
        { lexeme: "-118", df: 40 },
        { lexeme: "-02", df: 400 },
        { lexeme: "-4410", df: 2 },
      ],
      10000,
      { "vc -118 -02": 2 }
    );

    expect(codes).toEqual([["-4410"], ["vc", "-118", "-02"]]);
  });

  it("doesn't count a date as a code, though it has two numbers in it", () => {
    // "2024-03" is "2024" and "-03": both common, and common together too —
    // every report of that month names it.
    const codes = codesOf(
      [["2024", "-03"], ["-4410"]],
      [
        { lexeme: "2024", df: 300 },
        { lexeme: "-03", df: 500 },
        { lexeme: "-4410", df: 2 },
      ],
      10000,
      { "2024 -03": 150 }
    );

    expect(codes).toEqual([["-4410"]]);
  });

  it("counts a word of the question as a code only when some chunk holds all of it", () => {
    const codes = codesOf(
      [["vc", "-118", "-02"]],
      [
        { lexeme: "vc", df: 60 },
        { lexeme: "-118", df: 40 },
        { lexeme: "-02", df: 400 },
      ],
      10000,
      { "vc -118 -02": 0 }
    );

    expect(codes).toEqual([]);
  });
});

describe("codeCandidates", () => {
  const terms = planLexicalTerms(
    [
      { lexeme: "vc", df: 3 },
      { lexeme: "-118", df: 3 },
      { lexeme: "-02", df: 3 },
      { lexeme: "datasheet", df: 3 },
    ],
    1000
  );

  it("leaves a word out that has no digit in it", () => {
    expect(codeCandidates([["datasheet"], ["vc", "-118", "-02"]], terms)).toEqual([
      ["vc", "-118", "-02"],
    ]);
  });

  it("keeps a part of a code too common to search for, so a sibling part number doesn't stand in for it", () => {
    // Dates and revisions put "-02" in thousands of chunks, and planLexicalTerms
    // drops it. Without it, the data sheet for VC-118-05 would name VC-118-02.
    const common = planLexicalTerms(
      [
        { lexeme: "vc", df: 3 },
        { lexeme: "-118", df: 3 },
        { lexeme: "-02", df: LEXICAL_COMMON_TERM_DF },
      ],
      100000
    );

    expect(common.map((t) => t.lexeme)).not.toContain("-02");
    expect(codeCandidates([["vc", "-118", "-02"]], common)).toEqual([["vc", "-118", "-02"]]);
  });

  it("leaves the noun out of a code written into a German compound", () => {
    // "1.4404-Rohr" is a 1.4404 tube: a data sheet naming 1.4404 names it,
    // whether or not it says "Rohr".
    const compounds = planLexicalTerms(
      [
        { lexeme: "1.4404", df: 3 },
        { lexeme: "rohr", df: 3 },
        { lexeme: "ks", df: 3 },
        { lexeme: "-4410", df: 3 },
        { lexeme: "c", df: 3 },
        { lexeme: "c-konformitätserklärung", df: 3 },
        { lexeme: "konformitätserklärung", df: 3 },
      ],
      1000
    );

    expect(
      codeCandidates(
        [
          ["1.4404", "rohr"],
          ["ks", "-4410", "c-konformitätserklärung", "c", "konformitätserklärung"],
        ],
        compounds
      )
    ).toEqual([["1.4404"], ["ks", "-4410", "c"]]);
  });

  it("keeps the short letters in front of a code's number and the words between its parts", () => {
    // "NBR-70" without "nbr" is "-70", which the sheet for EPDM-70 holds too.
    // "VC-PTFE-118" without "ptfe" holds "vc" and "118" apart, so no chunk
    // would name it. A prefix of four letters or more is left out, like any
    // longer word in front: "EPDM-70" is "-70" (a known limit).
    const prefixed = planLexicalTerms(
      [
        { lexeme: "nbr", df: 3 },
        { lexeme: "epdm", df: 3 },
        { lexeme: "-70", df: 3 },
        { lexeme: "vc-ptfe", df: 3 },
        { lexeme: "vc", df: 3 },
        { lexeme: "ptfe", df: 3 },
        { lexeme: "118", df: 3 },
      ],
      1000
    );

    expect(
      codeCandidates(
        [
          ["nbr", "-70"],
          ["epdm", "-70"],
          ["vc-ptfe", "vc", "ptfe", "118"],
        ],
        prefixed
      )
    ).toEqual([["-70"], ["nbr", "-70"], ["vc", "ptfe", "118"]]);
  });

  it("keeps a short prefix that is more common than the code's number", () => {
    // A material or supplier prefix recurs across many numbers, so it is
    // often more common than the number; without it, AB-4410 names KS-4410.
    const supplier = planLexicalTerms(
      [
        { lexeme: "nbr", df: 300 },
        { lexeme: "-70", df: 20 },
        { lexeme: "ks", df: 40 },
        { lexeme: "-4410", df: 2 },
      ],
      5000
    );

    expect(
      codeCandidates(
        [
          ["nbr", "-70"],
          ["ks", "-4410"],
        ],
        supplier
      )
    ).toEqual([
      ["ks", "-4410"],
      ["nbr", "-70"],
    ]);
  });

  it("leaves out a word of four letters or more joined in front of a code's number", () => {
    // "Edelstahl-1.4404" is a 1.4404 stainless steel; the data sheet says
    // "1.4404" and may never say "Edelstahl".
    const material = planLexicalTerms(
      [
        { lexeme: "edelstahl", df: 30 },
        { lexeme: "-1.4404", df: 30 },
      ],
      5000
    );

    expect(codeCandidates([["edelstahl", "-1.4404"]], material)).toEqual([["-1.4404"]]);
  });

  it("leaves out the compound term the tokenizer adds for a code written into a German compound", () => {
    // "PX250-Rohr" is "px250-rohr", "px250" and "rohr" to the tokenizer. A data
    // sheet for PX250 holds neither "px250-rohr" nor "rohr".
    const compound = planLexicalTerms(
      [
        { lexeme: "px250-rohr", df: 3 },
        { lexeme: "px250", df: 3 },
        { lexeme: "rohr", df: 3 },
      ],
      1000
    );

    expect(codeCandidates([["px250-rohr", "px250", "rohr"]], compound)).toEqual([["px250"]]);
  });

  it("keeps a file name the tokenizer reads as one term, with no parts beside it", () => {
    const file = planLexicalTerms([{ lexeme: "vc-118_sds.pdf", df: 2 }], 1000);

    expect(codeCandidates([["vc-118_sds.pdf"]], file)).toEqual([["vc-118_sds.pdf"]]);
  });

  it("keeps a part a code repeats, so a sibling holding it once doesn't name it", () => {
    const repeated = planLexicalTerms(
      [
        { lexeme: "vc", df: 3 },
        { lexeme: "-118", df: 3 },
      ],
      1000
    );

    expect(codeCandidates([["vc", "-118", "-118"]], repeated)).toEqual([["vc", "-118", "-118"]]);
  });

  it("lists a code once when two words of the question split the same way", () => {
    expect(
      codeCandidates(
        [
          ["vc", "-118", "-02"],
          ["vc", "-118", "-02"],
        ],
        terms
      )
    ).toEqual([["vc", "-118", "-02"]]);
  });

  it("keeps a term with a digit that no word holds as a code of its own", () => {
    // The tokenizer reads "1.4404/1.4401" in the whole question as "1.4404"
    // and "/1.4401"; split into words at the slash, no word yields the second.
    const slashed = planLexicalTerms(
      [
        { lexeme: "1.4404", df: 2 },
        { lexeme: "/1.4401", df: 2 },
      ],
      1000
    );

    expect(codeCandidates([["1.4404"], ["1.4401"]], slashed)).toEqual([["/1.4401"], ["1.4404"]]);
  });

  it("leaves a word out whose terms all only add weight", () => {
    const withTail = planLexicalTerms(
      [
        { lexeme: "-4410", df: 2 },
        { lexeme: "2", df: 600 },
        { lexeme: "-1", df: 650 },
      ],
      1000
    );

    expect(codeCandidates([["-4410"], ["2", "-1"]], withTail)).toEqual([["-4410"]]);
  });

  it("plans no more codes than a question has terms, those with the rarest part first", () => {
    // A pasted list of dates or line items has a code candidate on every line,
    // and each one costs a count. The rarest parts are the likeliest codes.
    const many = planLexicalTerms(
      Array.from({ length: LEXICAL_MAX_QUERY_TERMS + 5 }, (_, i) => ({
        lexeme: `-${1000 + i}`,
        // The later in the alphabet, the rarer.
        df: LEXICAL_MAX_QUERY_TERMS + 5 - i,
      })),
      100000
    );
    const codes = codeCandidates(
      many.map((t) => [t.lexeme]),
      many
    );

    expect(codes).toHaveLength(LEXICAL_MAX_QUERY_TERMS);
    expect(codes).toContainEqual([`-${1000 + LEXICAL_MAX_QUERY_TERMS + 4}`]);
    expect(codes).not.toContainEqual(["-1000"]);
  });
});
