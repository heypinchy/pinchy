/**
 * Term planning for the lexical (full-text) arm of knowledge-base retrieval.
 *
 * The arm matches a chunk when it contains ANY of the query's terms, not all
 * of them: a long question ("one of our customers in the dairy sector wants to
 * know whether …") never has every word in one chunk, and an AND query then
 * matches nothing at all. OR alone floods, though, so each term is weighted by
 * how rare it is in the organisation's corpus (BM25 idf) and a chunk scores the
 * sum of the weights of the terms it contains. The rare term a question hinges
 * on — a product code, a certificate number, "passivation" — outweighs every
 * common word around it.
 *
 * This module only does the arithmetic; retrieve.ts counts the document
 * frequencies and runs the match. Kept pure so the pruning rule below is
 * unit-tested on its own.
 */

/**
 * A term found in at least this many chunks is dropped from the lexical arm
 * entirely. It tells chunks apart too weakly to be worth its cost: counting
 * and scoring it touches every chunk that contains it, and at the corpus sizes
 * we index (hundreds of thousands of chunks) that is the difference between a
 * few milliseconds and tens of seconds. Document frequencies are counted only
 * up to this value, which bounds the counting cost too.
 */
export const LEXICAL_COMMON_TERM_DF = 2000;

/**
 * A chunk stays in the lexical ranking only if its score reaches this fraction
 * of the best chunk's score. Matching one or two everyday words of a long
 * question is not a lexical hit; without the cutoff those chunks would take
 * lexical rank 2, 3, … and, fused with any vector rank, outrank the semantic
 * arm's best answer. 0.7 measured best on the KB eval gold set; anything from
 * 0.5 to 0.9 beat the old AND query.
 *
 * A question naming several codes is measured once per code: a chunk naming
 * one of them only has to reach this fraction of the best chunk naming that
 * code alone. Against the overview that names them all, each code's own data
 * sheet would look like a partial match and fall out. A cutoff against the
 * rarest term's weight instead kept the sheets but also every chunk matching
 * some of the words, and lost more on the KB eval than it gained.
 */
export const LEXICAL_RELATIVE_CUTOFF = 0.7;

/**
 * The most distinct words of one question the lexical arm looks up. Each one
 * costs a count over the chunks that contain it, so a question pasted
 * together with a whole email would otherwise cost hundreds of them.
 */
export const LEXICAL_MAX_QUERY_TERMS = 64;

/**
 * The query words worth looking up, at most {@link LEXICAL_MAX_QUERY_TERMS}.
 * Past the cap, codes go first (any word with a digit in it, the term a
 * supplier question hinges on), then the longest words, which tend to be the
 * rarest. Ties go alphabetically, so the same question always looks up the
 * same words.
 */
export function selectQueryLexemes(lexemes: string[]): string[] {
  if (lexemes.length <= LEXICAL_MAX_QUERY_TERMS) return lexemes;
  const hasDigit = (l: string) => /[0-9]/.test(l);
  return [...lexemes]
    .sort(
      (a, b) =>
        Number(hasDigit(b)) - Number(hasDigit(a)) ||
        b.length - a.length ||
        (a < b ? -1 : a > b ? 1 : 0)
    )
    .slice(0, LEXICAL_MAX_QUERY_TERMS);
}

export interface LexicalTermFrequency {
  lexeme: string;
  /** Chunks in the organisation whose text or path contains the term, counted up to {@link LEXICAL_COMMON_TERM_DF}. */
  df: number;
}

export interface PlannedLexicalTerm {
  lexeme: string;
  idf: number;
  /**
   * Whether a chunk containing this term is a candidate for the lexical arm.
   * False for the low-weight tail whose weights, all added together, cannot
   * reach the cutoff: a chunk with only those terms would be cut anyway, so
   * looking for it is wasted work (MaxScore pruning). Such a term still adds
   * its weight to a chunk that some other term brought in.
   */
  generatesCandidates: boolean;
  /**
   * Whether the term is a code: it has a digit in it (`-4410` from KS-4410-C,
   * `1.4404`, `h-77812`) and weighs at least LEXICAL_RELATIVE_CUTOFF of the
   * question's rarest term. Each code of a question gets its own cutoff (see
   * {@link LEXICAL_RELATIVE_CUTOFF}). A number far more common than that, a
   * year in hundreds of chunks, is not one.
   */
  isCode: boolean;
}

/**
 * Weights the query terms and decides which of them search for candidates.
 * `n` is the number of chunks in the organisation. Terms no chunk contains,
 * and terms too common to be useful, are dropped; an empty result means the
 * lexical arm has nothing to contribute and only the vector arm ranks.
 */
export function planLexicalTerms(
  terms: LexicalTermFrequency[],
  n: number,
  commonTermDf: number = LEXICAL_COMMON_TERM_DF
): PlannedLexicalTerm[] {
  const weighted = terms
    .filter((t) => t.df > 0 && t.df < commonTermDf)
    .map((t) => ({
      lexeme: t.lexeme,
      idf: Math.log(1 + (Math.max(n, t.df) - t.df + 0.5) / (t.df + 0.5)),
    }));
  if (weighted.length === 0) return [];

  // Every chunk the arm keeps scores at least cutoff × best, and the best chunk
  // scores at least the largest single idf (some chunk contains that term). A
  // chunk containing only terms whose weights sum to less than that can never
  // be kept, so those terms need not look for chunks.
  const maxIdf = Math.max(...weighted.map((t) => t.idf));
  const threshold = LEXICAL_RELATIVE_CUTOFF * maxIdf;
  const ascending = [...weighted].sort((a, b) => a.idf - b.idf);
  const tail = new Set<string>();
  let tailWeight = 0;
  for (const t of ascending) {
    if (tailWeight + t.idf >= threshold) break;
    tailWeight += t.idf;
    tail.add(t.lexeme);
  }

  // A code is a term with a digit that weighs nearly as much as the rarest
  // one. Digits alone don't make a code: a year is in far more chunks than a
  // part number, and counted as one it would give every chunk naming it a
  // ranking of its own (see the per-code cutoff in retrieve.ts).
  return weighted.map((t) => {
    const generatesCandidates = !tail.has(t.lexeme);
    const isCode = generatesCandidates && t.idf >= threshold && /[0-9]/.test(t.lexeme);
    return { ...t, generatesCandidates, isCode };
  });
}

/**
 * The words to match all together when every word of the question is too
 * common to weigh: "vacation policy" in a corpus where both are in thousands
 * of chunks. planLexicalTerms drops them all, and without this the lexical arm
 * would have nothing to say about the chunk that holds both. Matching them
 * together (AND) is selective where matching any (OR) would flood.
 *
 * Empty when some word is rare enough to weigh, so the weighted search runs
 * instead, and when no chunk contains any of them. A word no chunk contains
 * is left out: it would make the AND match nothing.
 */
export function commonTermsFallback(
  terms: LexicalTermFrequency[],
  commonTermDf: number = LEXICAL_COMMON_TERM_DF
): string[] {
  if (terms.some((t) => t.df > 0 && t.df < commonTermDf)) return [];
  return terms.filter((t) => t.df >= commonTermDf).map((t) => t.lexeme);
}
