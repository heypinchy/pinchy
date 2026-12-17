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

const hasDigit = (lexeme: string) => /[0-9]/.test(lexeme);

/**
 * The query words worth looking up, at most {@link LEXICAL_MAX_QUERY_TERMS}.
 * Past the cap, codes go first (any word with a digit in it, the term a
 * supplier question hinges on), then the longest words, which tend to be the
 * rarest. Ties go alphabetically, so the same question always looks up the
 * same words.
 */
export function selectQueryLexemes(lexemes: string[]): string[] {
  if (lexemes.length <= LEXICAL_MAX_QUERY_TERMS) return lexemes;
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
}

/** BM25 idf of a term, or a set of terms, that `df` of the `n` chunks contain. */
function idf(df: number, n: number): number {
  return Math.log(1 + (Math.max(n, df) - df + 0.5) / (df + 0.5));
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
      idf: idf(t.df, n),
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

  return weighted.map((t) => ({ ...t, generatesCandidates: !tail.has(t.lexeme) }));
}

/**
 * How much a code has to weigh to be planned: LEXICAL_RELATIVE_CUTOFF of the
 * question's rarest term (planCodes). A term short of it is too common to
 * pick out a data sheet on its own.
 */
function codeWeight(terms: PlannedLexicalTerm[]): number {
  return LEXICAL_RELATIVE_CUTOFF * Math.max(...terms.map((t) => t.idf));
}

/**
 * The terms of a question's word that belong to the code in it, in order.
 * German writes a code into a compound ("1.4404-Rohr", "PX250-Rohr",
 * "KS-4410-C-Konformitätserklärung"), and the noun is not part of the code: a
 * data sheet names 1.4404 whether or not it says "Rohr". So a code leaves out
 * the compound terms the tokenizer adds beside their parts ("px250-rohr"
 * beside "px250"; a signed number like "-118" starts with its hyphen, and a
 * file name like "vc-118_sds.pdf" has no parts beside it, so both stay), and the words
 * after its last number, but for a short one like the "C" of KS-4410-C.
 *
 * The words in front of a number stay, unless the number weighs enough to be
 * a code on its own (`weighs`, the cutoff planCodes applies) and they don't:
 * "Edelstahl-1.4404" is the 1.4404 a data sheet names without "Edelstahl",
 * while "EPDM-70" without "EPDM" is the "-70" of NBR-70 too, and EPDM is as
 * rare as 70 or rarer.
 */
function codeParts(word: string[], weighs: (lexeme: string) => boolean): string[] {
  const parts = word.filter((l) => !l.includes("-", 1) || !word.includes(l.split("-")[0]));
  let lastNumber = parts.length - 1;
  while (lastNumber >= 0 && !hasDigit(parts[lastNumber])) lastNumber--;
  const code = parts.filter((lexeme, i) => i <= lastNumber || lexeme.length <= 3);
  if (!code.some((lexeme) => hasDigit(lexeme) && weighs(lexeme))) return code;
  let first = 0;
  while (first < code.length && !hasDigit(code[first]) && !weighs(code[first])) first++;
  return code.slice(first);
}

/**
 * The words of the question that may be codes, each as the terms of its code
 * in the order the word holds them. The tokenizer splits a part number into
 * several terms ("VC-118-02" is `vc`, `-118` and `-02`); grouped back per word
 * of the question, it is one code again, and a data sheet naming it is a
 * chunk with one code rather than three. `words` holds each word's terms in
 * order, as retrieve.ts splits the question at whitespace, slashes, commas
 * and semicolons, and each word into terms twice: the way chunk text is
 * split, and the way a path is ("VC-118_SDS.pdf" is one term to the first,
 * four to the second).
 *
 * A code keeps every part of its word (codeParts), as often as the word
 * holds it, a part too common to search for too: dates and revisions put
 * "-02" in thousands of chunks, and without it the data sheet for VC-118-05
 * would name VC-118-02. A chunk names a code when it holds its parts in this
 * order, side by side (retrieve.ts).
 *
 * A word may be a code when one of its terms has a digit and one searches for
 * candidates: a code has to be able to bring in the chunk that names it. A
 * term with a digit that no word yields stands as a word of its own: the
 * tokenizer reads "1.4404/1.4401" in the whole question as `1.4404` and
 * `/1.4401`, but a word split at the slash never yields `/1.4401`.
 *
 * Each code comes back once, and each one costs a count in retrieve.ts, so a
 * pasted list with a number on every line keeps the LEXICAL_MAX_QUERY_TERMS
 * codes whose rarest part is rarest. They come back sorted, so the same
 * question always plans the same codes.
 */
export function codeCandidates(words: string[][], terms: PlannedLexicalTerm[]): string[][] {
  if (terms.length === 0) return [];
  const generating = new Map(terms.filter((t) => t.generatesCandidates).map((t) => [t.lexeme, t]));
  const weight = codeWeight(terms);
  const idfOf = new Map(terms.map((t) => [t.lexeme, t.idf]));
  const weighs = (lexeme: string) => (idfOf.get(lexeme) ?? 0) >= weight;
  const inSomeWord = new Set(words.flat());
  const groups = [
    ...words.map((word) => codeParts(word, weighs)),
    ...[...generating.keys()]
      .filter((lexeme) => hasDigit(lexeme) && !inSomeWord.has(lexeme))
      .map((lexeme) => [lexeme]),
  ].filter((group) => group.some(hasDigit) && group.some((l) => generating.has(l)));
  const unique = new Map(groups.map((group) => [group.join(" "), group]));
  const rarestPart = (group: string[]) =>
    Math.max(...group.map((l) => generating.get(l)?.idf ?? 0));
  const kept = [...unique.entries()]
    .sort(([ka, a], [kb, b]) => rarestPart(b) - rarestPart(a) || (ka < kb ? -1 : 1))
    .slice(0, LEXICAL_MAX_QUERY_TERMS);
  return kept.sort(([ka], [kb]) => (ka < kb ? -1 : 1)).map(([, group]) => group);
}

/**
 * The codes of the question: the candidate words (see {@link codeCandidates})
 * that weigh at least LEXICAL_RELATIVE_CUTOFF of the question's rarest term.
 * Each code gets its own cutoff (see {@link LEXICAL_RELATIVE_CUTOFF}). A word
 * weighs by `df`, the chunks that name it, so a part number whose parts are
 * each in dozens of chunks still weighs as much as the two data sheets naming
 * it whole.
 *
 * Digits alone don't make a code: a year, or a date like "2024-03", is in far
 * more chunks than a part number, and counted as one it would give every chunk
 * naming it a ranking of its own (see the per-code cutoff in retrieve.ts).
 */
export function planCodes(
  candidates: { lexemes: string[]; df: number }[],
  terms: PlannedLexicalTerm[],
  n: number
): string[][] {
  if (terms.length === 0) return [];
  const weight = codeWeight(terms);
  return candidates.filter((c) => c.df > 0 && idf(c.df, n) >= weight).map((c) => c.lexemes);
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
