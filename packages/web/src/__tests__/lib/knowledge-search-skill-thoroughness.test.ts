import { describe, it, expect } from "vitest";
import { getSkillBody } from "@/lib/skills";

// A usage analysis of a customer's Knowledge Base agent found false "not
// found" answers and users rephrasing the same question several times. The
// questions came in German, Slovenian and Polish against mostly English
// documents, and archived folders are left out of search by default, so the
// agent could not even see that archived material existed. The skill used to
// allow exactly one rephrase and to look in the archive only when the user
// asked for it. These tests pin the thorough-search rules that replaced that.
describe("knowledge-search skill: search thoroughly before abstaining", () => {
  const body = getSkillBody("knowledge-search");

  it("no longer stops after a single rephrase", () => {
    expect(body).not.toMatch(/rephrase once/i);
  });

  it("asks for two or three differently phrased searches before giving up", () => {
    expect(body).toMatch(/two or three/i);
    expect(body).toMatch(/different/i);
  });

  it("names an English pivot: a query in the language the documents are likely written in", () => {
    expect(body).toMatch(/language the documents are (likely|probably) written in/i);
    expect(body).toMatch(/often English/i);
  });

  it("names a query with the specific term or code from the question on its own", () => {
    expect(body).toMatch(/term, code, name or number/i);
    expect(body).toMatch(/on its own/i);
  });

  it("retries once with include_archived: true when nothing current answers the question", () => {
    expect(body).toMatch(/once with `include_archived: true`/);
    expect(body).not.toMatch(/only when the user explicitly asks for archived/i);
  });

  it("tells the user when the answer exists only in archived documents", () => {
    expect(body).toMatch(/only in archived documents/i);
    expect(body).toMatch(/superseded/i);
  });

  it("bounds the search, so a miss does not turn into a loop", () => {
    expect(body).toMatch(/(do not|don't) (keep searching|loop)|at most/i);
  });

  it("keeps abstention honest: never answers from memory and says so when it is not there", () => {
    expect(body).toMatch(/Never add a claim from background knowledge/);
    expect(body).toMatch(/I couldn't find this in the knowledge base/);
  });

  it("keeps the answer-language rule (#1296) untouched", () => {
    expect(body).toContain(
      "**Answer in the user's language.** Match the language of the question, even when the source documents are in a different one. Translate the content; keep proper nouns, document titles, and quoted clause text as written."
    );
  });

  it("does not let an English query change the language of the answer", () => {
    // The pivot is a search technique. A model that writes its query in
    // English must still answer in the language the user wrote in.
    expect(body).toMatch(/language of a query[^.]*(no|not)[^.]*language of your answer/i);
  });

  it("numbers citations continuously across several searches", () => {
    expect(body).toMatch(/more than one search/i);
    expect(body).toMatch(/one continuous numbering/i);
  });

  it("stops at once when the tool says there is nothing to search", () => {
    expect(body).toMatch(/nothing to search/i);
    expect(body).toMatch(/not a miss/i);
  });

  it("tells archived passages apart by the (archived) marker, not by the folder name", () => {
    expect(body).toMatch(/marked `\(archived\)`/);
    expect(body).toMatch(/not (by )?the folder name|folder name is not/i);
  });

  it("lets a partial answer search for the missing part, within the cap, and names the gap otherwise", () => {
    expect(body).toMatch(/search for just that part/i);
    expect(body).toMatch(/within the five searches/i);
    expect(body).toMatch(/say plainly what is missing|name the gap/i);
  });
});
