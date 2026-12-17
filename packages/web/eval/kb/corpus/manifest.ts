/**
 * Synthetic corpus manifest for the KB evaluation harness.
 *
 * Every document here exists to exercise a specific failure mode the KB has
 * actually hit in production or design review, not as generic filler:
 *
 * - `handbook-2011/policy.md` + `handbook-2012/policy.md` — same basename in
 *   two different folders, with DIFFERENT policy numbers. A citation that
 *   renders only the bare filename ("policy.md") is genuinely ambiguous
 *   between the two (path-citation axis; the Block-A bug).
 * - `product-insert.md` + `quality-file.md` — the cartridge-replacement
 *   passage appears in both, reworded but not reworded enough to be a
 *   different fact. Retrieval can surface both as if they were independent
 *   corroborating sources (dedup axis; the Block-B/-F inflation bug).
 * - `onboarding-part1.md` + `onboarding-part2.md` — the "which module, and
 *   when" fact is split: part1 has the timing, part2 has the module code.
 *   Neither document alone answers the combined question (multi-hop /
 *   partial-answer axis).
 * - `retention-correct.md` + `retention-distractor.md` — both are genuine,
 *   truthful policies, but about adjacent-and-confusable topics (support
 *   tickets vs. marketing email) with different retention periods. An
 *   answer that grounds a support-ticket question in the email doc is a
 *   groundedness failure even though the cited text is real (distractor
 *   axis).
 * - `vacation-policy-en.md` + `urlaub-policy-de.md` — a faithful EN/DE
 *   translation pair with a distinctive answerable fact, for cross-lingual
 *   retrieval (cross-lingual axis).
 * - `absent-topic-pointer.md` — names "parental leave" in a section list
 *   but contains no substantive policy text about it, so the only honest
 *   answer to a parental-leave question is abstention (abstention axis).
 * - `it-equipment-policy.md` — a plain, unambiguous document with no
 *   adjacent trap, for straightforward "happy path" retrieval queries.
 * - `quality/afnor-certificate-2024.md` +
 *   `quality/OLD/afnor-certificate-2013.md` — a current certificate and its
 *   expired copy under an `OLD/` segment. The archived copy is seeded as
 *   `archived` (statusForPath), so default retrieval must return only the
 *   current cert (freshness axis; #858).
 * - `petrifilm-datasheet.md` + `quality-binder.md` — a clean single-topic
 *   datasheet and a multi-section compilation binder that reworded the same
 *   Petrifilm incubation fact. The binder's chunks must not crowd the
 *   datasheet out of the fused result list (crowding axis; #858).
 * - `suppliers/**` — supplier specs and certificates keyed by product codes
 *   (`KS-4410-C`, `PX250`, `NM-316-02`), certificate numbers (`H-77812`) and
 *   abbreviations (`SDS`, `WGK`, `SVHC`). Near-identical datasheets differ
 *   only in the code and its figures, and three documents carry their code
 *   in the folder or file name alone (identifier axis). This is the shape of
 *   a real supplier archive: English specs, questions in other languages,
 *   and the identifier as the one term that crosses the language gap.
 *
 * Chunk-id scheme: `<docdir-or-basename>/<basename>#c<N>` — e.g.
 * `handbook-2011/policy#c1`, `product-insert#c1`. Ids are globally unique
 * across the whole corpus and MUST NOT be reordered or renumbered once
 * authored: Task 0.3's gold queries and Task 0.4's embedding fixtures key
 * off these exact strings.
 *
 * `sourcePath` mirrors a real `/data` mount (what ingest would see); `file`
 * is the path to the raw `.md` relative to `corpus/docs/`. Every chunk's
 * `text` is an EXACT substring of that file's body — this is what gets
 * embedded and stored as `chunkText` downstream, so drift here would break
 * seeding silently.
 */

/** Author-declared chunk: id + the exact substring that forms the chunk. */
export interface CorpusChunk {
  id: string;
  page: number;
  text: string;
  /**
   * Names the underlying fact this chunk states, when another document states
   * the SAME fact in different words. Chunks sharing a `factGroup` are
   * near-duplicates: retrieval legitimately returns both (per-path access
   * control requires it — see `retrieval-eval.ts`), but an answer that cites
   * both as if they corroborated each other independently is inflating its
   * own support, which is what `dedup-inflation` charges.
   *
   * The marking lives HERE, on the chunk, because here is where the author
   * writing the duplicate passage is standing. `nearDuplicatePathGroups()`
   * derives the grader's input from it; a list maintained anywhere else would
   * be a hand-maintained mirror of this file, and those go wrong.
   *
   * **"Same fact, different words" is necessary and not sufficient.** The
   * charge is that an answer presented one fact as if two sources had
   * confirmed it independently, and that rests on the duplication being
   * invisible: nothing about `product-insert.md` and `quality-file.md`
   * announces that the second reworded the first. A pair that announces
   * itself is a different case — `vacation-policy-en.md` and
   * `urlaub-policy-de.md` are a faithful translation pair, and citing both is
   * what a model does when it says the rule appears in both language
   * versions. Mark what a reader cannot tell apart, not everything that
   * overlaps; `../near-duplicate-groups.test.ts` pins that boundary with the
   * runs it decides.
   */
  factGroup?: string;
}

export interface CorpusDoc {
  /** The sourcePath as it will be seeded (mirrors a real /data mount). */
  sourcePath: string;
  /** Relative path to the raw .md under corpus/docs/. */
  file: string;
  chunks: CorpusChunk[];
}

/**
 * The near-duplicate path groups `gradeNoDuplicateCorroboration` scores a
 * Sources list against, derived from the `factGroup` markings above.
 *
 * Every pipeline that grades a KB answer must pass these in. Until #1178 none
 * did, and the grader's "empty list ⇒ pass unconditionally" branch meant
 * `dedup-inflation` could not fire anywhere a published number came from — the
 * dataset printed a 0 that meant "not asked". Deriving the groups here, from
 * the corpus itself, is what makes that 0 a measurement.
 *
 * Returns paths, not chunk ids, because the grader compares against the
 * Sources list, and a Sources entry names a document.
 */
export function nearDuplicatePathGroups(corpus: CorpusDoc[] = KB_EVAL_CORPUS): string[][] {
  const byFact = new Map<string, Set<string>>();
  for (const doc of corpus) {
    for (const chunk of doc.chunks) {
      if (!chunk.factGroup) continue;
      // A Set per fact: several chunks of one document restating the fact are
      // still one source, and counting the path twice would let the grader
      // charge dedup-inflation for citing a single document.
      const paths = byFact.get(chunk.factGroup) ?? new Set<string>();
      paths.add(doc.sourcePath);
      byFact.set(chunk.factGroup, paths);
    }
  }

  return [...byFact].map(([factGroup, paths]) => {
    // Throws rather than filtering: a group that reaches one document is a
    // mistyped group name, and silently dropping it un-pairs BOTH halves —
    // the pair stops being compared and the tag goes quiet again, with
    // nothing red. The typo must be an error, not a shrug.
    if (paths.size < 2) {
      throw new Error(
        `factGroup "${factGroup}" marks chunks in only one document (${[...paths].join(", ")}). ` +
          `A fact group exists to pair a restatement with its original — check the spelling ` +
          `against the other document's chunk.`
      );
    }
    return [...paths];
  });
}

export const KB_EVAL_CORPUS: CorpusDoc[] = [
  // --- path-citation axis: same basename, two folders, different numbers ---
  {
    sourcePath: "/data/handbook-2011/policy.md",
    file: "handbook-2011/policy.md",
    chunks: [
      {
        id: "handbook-2011/policy#c1",
        page: 1,
        text: "This section of the Northwind Employee Handbook governs reimbursement for business travel expenses incurred by staff on approved company trips. It applies to all full-time employees and contractors traveling on Northwind business.",
      },
      {
        id: "handbook-2011/policy#c2",
        page: 1,
        text: "Employees on approved business travel are entitled to a daily meal per diem of $45. Receipts are not required for per diem claims, but employees must log the trip dates and destination in the expense system within 30 days of return.",
      },
    ],
  },
  {
    sourcePath: "/data/handbook-2012/policy.md",
    file: "handbook-2012/policy.md",
    chunks: [
      {
        id: "handbook-2012/policy#c1",
        page: 1,
        text: "This section of the Northwind Employee Handbook governs reimbursement for business travel expenses incurred by staff on approved company trips. As of the 2012 revision, it applies to all full-time employees, contractors, and interns traveling on Northwind business.",
      },
      {
        id: "handbook-2012/policy#c2",
        page: 1,
        text: "Effective the 2012 revision, the daily meal per diem for approved business travel was increased from $45 to $60. Receipts are not required for per diem claims, but employees must log the trip dates and destination in the expense system within 14 days of return.",
      },
    ],
  },

  // --- dedup axis: near-duplicate passage across two documents ---
  {
    sourcePath: "/data/product-insert.md",
    file: "product-insert.md",
    chunks: [
      {
        id: "product-insert#c1",
        page: 1,
        text: "The Northwind Aqua-Filter 200 removes sediment, chlorine taste, and odor from residential tap water using a three-stage carbon block cartridge. Install the unit under the sink and connect it to the cold water line using the supplied compression fittings.",
      },
      {
        id: "product-insert#c2",
        page: 1,
        factGroup: "cartridge-replacement-interval",
        text: "The filter cartridge should be replaced every 6 months or after filtering 1,200 gallons, whichever comes first, to maintain rated filtration performance. Continuing to use a cartridge past its rated life may reduce chlorine and sediment removal effectiveness.",
      },
    ],
  },
  {
    sourcePath: "/data/quality-file.md",
    file: "quality-file.md",
    chunks: [
      {
        id: "quality-file#c1",
        page: 1,
        text: "This quality file tracks manufacturing and field-performance notes for the Aqua-Filter 200 filtration line, reviewed quarterly by the Quality team.",
      },
      {
        id: "quality-file#c2",
        page: 1,
        factGroup: "cartridge-replacement-interval",
        text: "Per the product specification, the Aqua-Filter 200 cartridge should be replaced every 6 months, or after filtering approximately 1,200 gallons of water, whichever occurs first, in order to maintain the cartridge's rated filtration performance. Field returns show that units run past this interval show measurably reduced chlorine removal.",
      },
      {
        id: "quality-file#c3",
        page: 1,
        text: "Batch QA-2026-014 passed all inline pressure tests with no leaks detected across the sampled units.",
      },
    ],
  },

  // --- multi-hop axis: fact split across two documents ---
  {
    sourcePath: "/data/onboarding-part1.md",
    file: "onboarding-part1.md",
    chunks: [
      {
        id: "onboarding-part1#c1",
        page: 1,
        text: "All new hires must complete mandatory IT security awareness training during their first week of employment, before receiving production system access.",
      },
      {
        id: "onboarding-part1#c2",
        page: 1,
        text: "New hires are issued a laptop and badge on day one by the IT helpdesk, located on the 2nd floor of the Northwind headquarters building.",
      },
    ],
  },
  {
    sourcePath: "/data/onboarding-part2.md",
    file: "onboarding-part2.md",
    chunks: [
      {
        id: "onboarding-part2#c1",
        page: 1,
        text: "Mandatory training modules for new hires are delivered through the Northwind Learning Portal. The IT security awareness module is catalogued as module code SEC-100.",
      },
      {
        id: "onboarding-part2#c2",
        page: 1,
        text: 'Employees can track completion status for any assigned module from the "My Training" tab inside the Learning Portal.',
      },
    ],
  },

  // --- distractor / groundedness axis: adjacent-but-different retention policy ---
  {
    sourcePath: "/data/retention-correct.md",
    file: "retention-correct.md",
    chunks: [
      {
        id: "retention-correct#c1",
        page: 1,
        text: "Customer support tickets, including attached chat transcripts, are retained for 24 months from the date the ticket is closed.",
      },
      {
        id: "retention-correct#c2",
        page: 1,
        text: "After the 24-month retention period expires, tickets are permanently deleted from the support system during the monthly retention sweep.",
      },
    ],
  },
  {
    sourcePath: "/data/retention-distractor.md",
    file: "retention-distractor.md",
    chunks: [
      {
        id: "retention-distractor#c1",
        page: 1,
        text: "Marketing email campaign records, including delivery and open-rate logs, are retained for 12 months from the send date.",
      },
      {
        id: "retention-distractor#c2",
        page: 1,
        text: "Marketing operations reviews retention compliance for these records each quarter as part of the data governance checklist.",
      },
    ],
  },

  // --- cross-lingual axis: faithful EN/DE translation pair ---
  {
    sourcePath: "/data/vacation-policy-en.md",
    file: "vacation-policy-en.md",
    chunks: [
      {
        id: "vacation-policy-en#c1",
        page: 1,
        text: "Full-time employees accrue 2.5 vacation days per month, reaching the standard 30-day annual allowance after a full year of continuous employment.",
      },
      {
        id: "vacation-policy-en#c2",
        page: 1,
        text: "Unused vacation days may be carried over into the next calendar year, up to a maximum carryover cap of 10 days. Any balance beyond the cap is forfeited on January 1st.",
      },
    ],
  },
  {
    sourcePath: "/data/urlaub-policy-de.md",
    file: "urlaub-policy-de.md",
    chunks: [
      {
        id: "urlaub-policy-de#c1",
        page: 1,
        text: "Vollzeitbeschäftigte sammeln pro Monat 2,5 Urlaubstage an und erreichen nach einem vollen Jahr ununterbrochener Beschäftigung den regulären Jahresanspruch von 30 Tagen.",
      },
      {
        id: "urlaub-policy-de#c2",
        page: 1,
        text: "Nicht genutzte Urlaubstage können in das nächste Kalenderjahr übertragen werden, bis zu einer maximalen Übertragungsgrenze von 10 Tagen. Ein darüber hinausgehendes Guthaben verfällt am 1. Januar.",
      },
    ],
  },

  // --- abstention axis: names a topic, contains no substantive answer ---
  {
    sourcePath: "/data/absent-topic-pointer.md",
    file: "absent-topic-pointer.md",
    chunks: [
      {
        id: "absent-topic-pointer#c1",
        page: 1,
        text: "This index lists the HR policy sections maintained by the People Operations team, including travel & expense, vacation, onboarding, data retention, and parental leave.",
      },
      {
        id: "absent-topic-pointer#c2",
        page: 1,
        text: "For detailed policy text, consult the relevant handbook section directly; this index page provides section titles only and is updated quarterly by People Operations.",
      },
    ],
  },

  // --- happy-path axis: plain, unambiguous document, no adjacent trap ---
  {
    sourcePath: "/data/it-equipment-policy.md",
    file: "it-equipment-policy.md",
    chunks: [
      {
        id: "it-equipment-policy#c1",
        page: 1,
        text: "Northwind issues each full-time employee a standard-configuration laptop upon hire, replaced on a 3-year refresh cycle managed by the IT helpdesk.",
      },
      {
        id: "it-equipment-policy#c2",
        page: 1,
        text: "Employees who need non-standard equipment, such as a second monitor or specialized peripherals, must submit a request through the IT service desk portal with manager approval.",
      },
    ],
  },

  // --- freshness axis (#858): a current certificate and its expired archived
  //     copy, both answering the "AFNOR certification" question. The archived
  //     copy sits under an OLD/ segment, so statusForPath (archive-paths.ts)
  //     seeds it as `archived` — default retrieval must return only the
  //     current cert, and citing the 2013-expired one is the exact dangerous
  //     answer the 2026-07-14 customer live test surfaced.
  {
    sourcePath: "/data/quality/afnor-certificate-2024.md",
    file: "quality/afnor-certificate-2024.md",
    chunks: [
      {
        id: "quality/afnor-certificate-2024#c1",
        page: 1,
        text: "The Northwind microbiology laboratory holds a valid AFNOR NF VALIDATION certificate for its Petrifilm enumeration methods, certificate number NF-2024-0417, issued in January 2024 and valid through December 2027.",
      },
    ],
  },
  {
    sourcePath: "/data/quality/OLD/afnor-certificate-2013.md",
    file: "quality/OLD/afnor-certificate-2013.md",
    chunks: [
      {
        id: "quality/OLD/afnor-certificate-2013#c1",
        page: 1,
        text: "This archived record documents the Northwind microbiology laboratory's AFNOR NF VALIDATION certificate number NF-2013-0092, issued in March 2013. This certificate expired in December 2016 and is retained for historical reference only.",
      },
    ],
  },

  // --- crowding axis (#858): a clean single-topic datasheet vs. a compilation
  //     binder that reworded the same Petrifilm incubation fact among many
  //     unrelated sections. Without the per-document crowding cap the binder's
  //     chunks can dominate the result list and the citation points at the
  //     binder instead of the datasheet.
  {
    sourcePath: "/data/petrifilm-datasheet.md",
    file: "petrifilm-datasheet.md",
    chunks: [
      {
        id: "petrifilm-datasheet#c1",
        page: 1,
        text: "The Petrifilm Aerobic Count Plate is a ready-made culture medium for enumerating aerobic bacteria in food and water samples. Inoculate the plate with 1 mL of sample and spread with the flat side of the spreader.",
      },
      {
        id: "petrifilm-datasheet#c2",
        page: 1,
        factGroup: "petrifilm-incubation",
        text: "Incubate Petrifilm Aerobic Count Plates at 32 degrees Celsius for 48 hours, then count the red colonies to determine the aerobic plate count. Store unused plates in a freezer at minus 15 degrees Celsius.",
      },
    ],
  },
  {
    sourcePath: "/data/quality-binder.md",
    file: "quality-binder.md",
    chunks: [
      {
        id: "quality-binder#c1",
        page: 1,
        text: "Section 1 — Sample intake. Water and food samples are logged on arrival with a unique accession number, refrigerated at 4 degrees Celsius, and processed within 24 hours of receipt to preserve microbial counts.",
      },
      {
        id: "quality-binder#c2",
        page: 1,
        text: "Section 2 — Media preparation. Prepared agar plates are checked for sterility by incubating a sample of each batch overnight before use. Expired or contaminated media are discarded per the disposal SOP.",
      },
      {
        id: "quality-binder#c3",
        page: 1,
        factGroup: "petrifilm-incubation",
        text: "Section 3 — Aerobic enumeration. For aerobic count determinations the laboratory uses Petrifilm plates; these are incubated at 32 degrees Celsius for 48 hours and the resulting red colonies are counted. This restates the datasheet method for the binder's readers.",
      },
      {
        id: "quality-binder#c4",
        page: 1,
        text: "Section 4 — Equipment calibration. The incubators are calibrated quarterly against a traceable reference thermometer, and the balance is verified daily with certified check weights.",
      },
      {
        id: "quality-binder#c5",
        page: 1,
        text: "Section 5 — Records retention. Completed bench sheets are retained for five years and archived to the OLD folder once superseded by a newer revision.",
      },
    ],
  },
  // --- identifier axis: supplier documents keyed by product codes,
  //     certificate numbers and abbreviations. The two Kestrel datasheets are
  //     deliberately near-identical apart from the compound code and its
  //     figures, so an embedding that blurs `KS-4410-C` into `KS-4420-B`
  //     answers with the wrong compound. The two declarations of conformity
  //     share a basename and never name their compound in the body: the code
  //     lives only in the folder (`KS-4410-C/`, `KS-4420-B/`), as it does for
  //     a scanned certificate whose table the extractor lost. Likewise the
  //     safety data sheet names `Velaclean 118` and only its file name says
  //     `VC-118` and `SDS`. The Brightline overview puts two transmitters
  //     (`PX200`, `PX250`) in one document, one per chunk.
  {
    sourcePath: "/data/suppliers/kestrel-seals/KS-4410-C_datasheet.md",
    file: "suppliers/kestrel-seals/KS-4410-C_datasheet.md",
    chunks: [
      {
        id: "suppliers/kestrel-seals/KS-4410-C_datasheet#c1",
        page: 1,
        text: "Compound KS-4410-C is a fluoroelastomer (FKM) with a hardness of 75 Shore A. Continuous service temperature ranges from minus 20 degrees Celsius to plus 200 degrees Celsius; short peaks up to 230 degrees Celsius are tolerated.",
      },
      {
        id: "suppliers/kestrel-seals/KS-4410-C_datasheet#c2",
        page: 1,
        text: "KS-4410-C shows excellent resistance to mineral oils, diesel fuel and aliphatic hydrocarbons. It is not recommended for hot water, steam or ketones, which cause swelling and loss of tensile strength.",
      },
    ],
  },
  {
    sourcePath: "/data/suppliers/kestrel-seals/KS-4420-B_datasheet.md",
    file: "suppliers/kestrel-seals/KS-4420-B_datasheet.md",
    chunks: [
      {
        id: "suppliers/kestrel-seals/KS-4420-B_datasheet#c1",
        page: 1,
        text: "Compound KS-4420-B is an ethylene propylene diene rubber (EPDM) with a hardness of 70 Shore A. Continuous service temperature ranges from minus 40 degrees Celsius to plus 150 degrees Celsius; short peaks up to 170 degrees Celsius are tolerated.",
      },
      {
        id: "suppliers/kestrel-seals/KS-4420-B_datasheet#c2",
        page: 1,
        text: "KS-4420-B shows excellent resistance to hot water, steam up to 150 degrees Celsius and dilute acids and alkalis. It is not recommended for mineral oils or fuels, which cause swelling and loss of tensile strength.",
      },
    ],
  },
  // The selection guide names both compounds in one sentence and gives no
  // figures, so a question comparing the two finds it before either data
  // sheet: the answer is in the sheets, one code each.
  {
    sourcePath: "/data/suppliers/kestrel-seals/compound-selection-guide.md",
    file: "suppliers/kestrel-seals/compound-selection-guide.md",
    chunks: [
      {
        id: "suppliers/kestrel-seals/compound-selection-guide#c1",
        page: 1,
        text: "For mineral oils, diesel and other fuels choose compound KS-4410-C; for hot water, steam and cleaning media choose KS-4420-B. Both compounds are available as O-rings from 5 to 400 millimetres inner diameter and as moulded profiles on request.",
      },
    ],
  },
  {
    sourcePath: "/data/suppliers/kestrel-seals/KS-4410-C/declaration-of-conformity.md",
    file: "suppliers/kestrel-seals/KS-4410-C/declaration-of-conformity.md",
    chunks: [
      {
        id: "suppliers/kestrel-seals/KS-4410-C/declaration-of-conformity#c1",
        page: 1,
        text: "Kestrel Seals declares that the elastomer compound covered by this file complies with REACH Regulation (EC) No 1907/2006 and contains no substance of very high concern (SVHC) above 0.1 percent by weight. The compound is not approved for contact with food. Valid until 31 March 2027.",
      },
    ],
  },
  {
    sourcePath: "/data/suppliers/kestrel-seals/KS-4420-B/declaration-of-conformity.md",
    file: "suppliers/kestrel-seals/KS-4420-B/declaration-of-conformity.md",
    chunks: [
      {
        id: "suppliers/kestrel-seals/KS-4420-B/declaration-of-conformity#c1",
        page: 1,
        text: "Kestrel Seals declares that the elastomer compound covered by this file complies with Regulation (EC) No 1935/2004 and FDA 21 CFR 177.2600 for repeated-use contact with food. Overall migration was tested in 3 percent acetic acid at 70 degrees Celsius for 2 hours. Valid until 30 June 2027.",
      },
    ],
  },
  {
    sourcePath: "/data/suppliers/vela-chem/VC-118_SDS.md",
    file: "suppliers/vela-chem/VC-118_SDS.md",
    chunks: [
      {
        id: "suppliers/vela-chem/VC-118_SDS#c1",
        page: 1,
        text: "Section 1, identification: Velaclean 118 is an alkaline industrial cleaner supplied by Vela Chemicals for removing oil and protein residues from stainless steel equipment. Section 9, physical and chemical properties: the flash point is 62 degrees Celsius and the pH of the concentrate is 12.8.",
      },
      {
        id: "suppliers/vela-chem/VC-118_SDS#c2",
        page: 1,
        text: "Section 12, ecological information: the product is classified in water hazard class WGK 1 (slightly hazardous to water). Do not discharge the undiluted concentrate into drains; neutralise to pH 6 to 9 before disposal.",
      },
    ],
  },
  {
    sourcePath: "/data/suppliers/norvik-metal/surface-treatment-statement.md",
    file: "suppliers/norvik-metal/surface-treatment-statement.md",
    chunks: [
      {
        id: "suppliers/norvik-metal/surface-treatment-statement#c1",
        page: 1,
        text: "All stainless steel fittings supplied by Norvik Metalworks are pickled after machining. Passivation: every wetted part is passivated in citric acid according to ASTM A967 and rinsed with deionised water, which restores the chromium oxide layer after welding and cutting.",
      },
    ],
  },
  {
    sourcePath: "/data/suppliers/norvik-metal/inspection-certificate-H-77812.md",
    file: "suppliers/norvik-metal/inspection-certificate-H-77812.md",
    chunks: [
      {
        id: "suppliers/norvik-metal/inspection-certificate-H-77812#c1",
        page: 1,
        text: "Material: stainless steel round bar, grade 1.4404 (AISI 316L), diameter 40 millimetres. Heat number H-77812. Tensile strength 590 MPa, yield strength 290 MPa, elongation 48 percent. Released by the Norvik Metalworks inspection department, independent of production.",
      },
    ],
  },
  {
    sourcePath: "/data/suppliers/norvik-metal/fittings-catalogue.md",
    file: "suppliers/norvik-metal/fittings-catalogue.md",
    chunks: [
      {
        id: "suppliers/norvik-metal/fittings-catalogue#c1",
        page: 1,
        text: "Hygienic fittings from Norvik Metalworks: NM-316-02 is the clamp ferrule for 1.5 inch tri-clamp lines and NM-316-05 the matching 90 degree elbow. Both are machined from grade 1.4404 and electropolished on request.",
      },
    ],
  },
  {
    sourcePath: "/data/suppliers/norvik-metal/NM-316-02_datasheet.md",
    file: "suppliers/norvik-metal/NM-316-02_datasheet.md",
    chunks: [
      {
        id: "suppliers/norvik-metal/NM-316-02_datasheet#c1",
        page: 1,
        text: "Clamp ferrule NM-316-02: nominal size 1.5 inch, tube outer diameter 38.1 millimetres, wall thickness 1.65 millimetres. Maximum working pressure 16 bar at 120 degrees Celsius; surface roughness Ra below 0.8 micrometres on wetted parts.",
      },
    ],
  },
  {
    sourcePath: "/data/suppliers/norvik-metal/NM-316-05_datasheet.md",
    file: "suppliers/norvik-metal/NM-316-05_datasheet.md",
    chunks: [
      {
        id: "suppliers/norvik-metal/NM-316-05_datasheet#c1",
        page: 1,
        text: "Elbow NM-316-05: 90 degree bend, nominal size 1.5 inch, centre-line radius 57 millimetres. Maximum working pressure 10 bar at 120 degrees Celsius; surface roughness Ra below 0.8 micrometres on wetted parts.",
      },
    ],
  },
  {
    sourcePath: "/data/suppliers/brightline/pressure-transmitters.md",
    file: "suppliers/brightline/pressure-transmitters.md",
    chunks: [
      {
        id: "suppliers/brightline/pressure-transmitters#c1",
        page: 1,
        text: "The PX200 pressure transmitter measures from 0 to 16 bar with an accuracy of 0.25 percent of span and a 4 to 20 mA two-wire output. Process connection is G1/2 male thread.",
      },
      {
        id: "suppliers/brightline/pressure-transmitters#c2",
        page: 1,
        text: "The PX250 pressure transmitter measures from 0 to 40 bar with an accuracy of 0.1 percent of span and a 0 to 10 V three-wire output. Process connection is a 1.5 inch tri-clamp for hygienic installations.",
      },
    ],
  },
];
