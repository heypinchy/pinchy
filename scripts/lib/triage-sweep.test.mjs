import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BUCKET_ORDER,
  BUCKET_DESCRIPTIONS,
  SWEEP_QUERY,
  ROSTER_LIMIT,
  classifyIssue,
  classifyIssues,
  parseSweepResponse,
  formatSweepReport,
} from "./triage-sweep.mjs";

function issue(overrides = {}) {
  return {
    number: 1,
    title: "Something",
    url: "https://github.com/heypinchy/pinchy/issues/1",
    createdAt: "2026-01-01T00:00:00Z",
    authorLogin: "clemenshelm",
    authorAssociation: "OWNER",
    labels: ["enhancement"],
    comments: [{ authorLogin: "clemenshelm", authorAssociation: "OWNER" }],
    openPrs: [],
    mergedPrs: [],
    trackedBy: [],
    ...overrides,
  };
}

test("an issue with a merged cross-referenced PR is a closed-by-pr candidate", () => {
  const entry = classifyIssue(issue({ mergedPrs: [872, 979] }));

  assert.equal(entry.bucket, "closed-by-pr");
  assert.deepEqual(entry.evidence.mergedPrs, [872, 979]);
});

test("an issue referenced by an open tracking issue is subsumed", () => {
  const entry = classifyIssue(issue({ trackedBy: [543] }));

  assert.equal(entry.bucket, "subsumed");
  assert.deepEqual(entry.evidence.trackedBy, [543]);
});

test("an issue carrying no labels at all is untriaged", () => {
  const entry = classifyIssue(issue({ labels: [] }));

  assert.equal(entry.bucket, "untriaged");
});

// The weekly pass filters on "nobody has looked at this yet". `triage` and
// `external` are set by the issue-triage workflow the moment a report lands,
// so treating them as evidence of a look would hide every incoming report
// behind a label the reporter's own arrival created.
test("process labels are not evidence that anyone looked", () => {
  const entry = classifyIssue(issue({ labels: ["triage", "external"] }));

  assert.equal(entry.bucket, "untriaged");
});

test("any category label means the issue was triaged", () => {
  for (const label of ["bug", "enhancement", "priority:P1", "wontfix"]) {
    const entry = classifyIssue(
      issue({
        labels: [label, "triage"],
        comments: [{ authorLogin: "x", authorAssociation: "OWNER" }],
      }),
    );
    assert.notEqual(entry.bucket, "untriaged", `${label} should count`);
  }
});

test("an enhancement nobody ever commented on is no-discussion", () => {
  const entry = classifyIssue(issue({ labels: ["enhancement"], comments: [] }));

  assert.equal(entry.bucket, "no-discussion");
});

test("a labelled, discussed issue with no merge evidence is active", () => {
  assert.equal(classifyIssue(issue({ labels: ["bug"] })).bucket, "active");
});

// The whole point of the sweep is that the strongest evidence wins. An issue
// can easily be unlabeled AND solved by a merged PR — reporting it as merely
// unlabeled would bury the one fact that decides its fate.
test("merge evidence outranks every weaker signal", () => {
  const entry = classifyIssue(
    issue({ labels: [], comments: [], mergedPrs: [42], trackedBy: [543] }),
  );

  assert.equal(entry.bucket, "closed-by-pr");
});

// The sweep's worst wrong answer, found by making it: the first full pass
// closed #128, #333 and #829 as "nobody is going to build this" while an open
// PR sat against each one. It read merged PRs only, so work in flight was
// invisible — and an open PR has already answered the question the 37signals
// rule asks. This outranks even merge evidence: a merged PR plus an open one
// means the follow-up is live, which is the opposite of a closable issue.
test("an open pull request outranks every other signal", () => {
  const entry = classifyIssue(
    issue({
      labels: [],
      comments: [],
      openPrs: [399],
      mergedPrs: [42],
      trackedBy: [543],
    }),
  );

  assert.equal(entry.bucket, "in-flight");
  assert.deepEqual(entry.evidence.openPrs, [399]);
});

test("parseSweepResponse tells an open pull request from a merged one", () => {
  const issues = parseSweepResponse(
    responseWithTimeline([
      { __typename: "PullRequest", number: 8, merged: false, state: "OPEN" },
      {
        __typename: "PullRequest",
        number: 9,
        merged: true,
        state: "MERGED",
        baseRefName: "main",
      },
      { __typename: "PullRequest", number: 10, merged: false, state: "CLOSED" },
    ]),
  );

  // A PR closed without merging is evidence of nothing, and must not be
  // mistaken for work in flight any more than for a completed fix.
  assert.deepEqual(issues[0].openPrs, [8]);
  assert.deepEqual(issues[0].mergedPrs, [9]);
});

test("the report names the open PR that keeps an issue alive", () => {
  const report = formatSweepReport(
    classifyIssues([issue({ number: 77, openPrs: [959] })]),
  );

  assert.match(report, /#77.*open PR #959/);
});

// The half the in-flight bucket structurally cannot cover. PR #163 implements
// #128 and mentions no issue number at all, so GitHub records no
// cross-referenced event and the issue's timeline is genuinely empty. Nothing
// read off that issue can find it; only recognising "OpenAI OAuth Device Code
// Flow" as "Provider OAuth auth (OpenAI first)" does — a semantic match no
// query makes. So the report carries the open-PR roster and the reader makes
// it, in the one place where they are already deciding what to close.
test("the report carries the open-PR roster for the matches no query makes", () => {
  const report = formatSweepReport(classifyIssues([issue({ number: 5 })]), {
    openPrs: [
      { number: 163, title: "feat(oauth): OpenAI ChatGPT subscription" },
      { number: 959, title: "docs: codify the NFC rule" },
    ],
  });

  assert.match(report, /#163 feat\(oauth\): OpenAI ChatGPT subscription/);
  assert.match(report, /#959 docs: codify the NFC rule/);
});

// A missing roster must not read as "no open PRs" — that is the same silent
// green as an empty bucket looking like a clean tracker.
test("an unavailable roster says so rather than showing nothing", () => {
  const report = formatSweepReport(classifyIssues([issue({ number: 5 })]));

  assert.match(report, /roster (was )?not (fetched|available)/i);
});

// external-waiting is a flag, not a bucket, and that is deliberate. Making it
// exclusive would hide the merge evidence on exactly the issues where an
// outside reporter is owed an answer — the ones we most need to get right.
test("an unanswered outside report is flagged without losing its bucket", () => {
  const entry = classifyIssue(
    issue({
      authorLogin: "stranger",
      authorAssociation: "NONE",
      comments: [],
      labels: ["bug"],
      mergedPrs: [900],
    }),
  );

  assert.equal(entry.externalWaiting, true);
  assert.equal(entry.bucket, "closed-by-pr");
});

test("an outside report a maintainer already answered is not waiting", () => {
  const entry = classifyIssue(
    issue({
      authorLogin: "stranger",
      authorAssociation: "NONE",
      comments: [{ authorLogin: "clemenshelm", authorAssociation: "OWNER" }],
    }),
  );

  assert.equal(entry.externalWaiting, false);
});

// Found by running the first full sweep, not by reading the code — the same way
// the process-label bug was found.
//
// `untriaged` outranks `no-discussion`, so an unlabeled enhancement nobody ever
// commented on shows up in exactly one bucket: untriaged. Labelling it — which
// is what the pass does to satisfy the invariant — silently moves it into
// no-discussion, where the NEXT report presents it as a fresh default-close
// candidate. The 2026-08-01 sweep did this to 19 issues in one afternoon.
//
// Same remedy as externalWaiting: an orthogonal flag, so the bucket keeps the
// strongest signal while the fact stays visible on the issues it applies to.
test("a comment-less issue is flagged whatever bucket it lands in", () => {
  const untriaged = classifyIssue(issue({ labels: [], comments: [] }));

  assert.equal(untriaged.bucket, "untriaged");
  assert.equal(untriaged.neverDiscussed, true);

  const discussed = classifyIssue(issue({ labels: [] }));
  assert.equal(discussed.bucket, "untriaged");
  assert.equal(discussed.neverDiscussed, false);
});

test("the report marks comment-less issues so a pass can ask about them", () => {
  const report = formatSweepReport(
    classifyIssues([issue({ number: 61, labels: [], comments: [] })]),
  );

  assert.match(report, /#61.*never discussed/i);
});

test("classifyIssues returns entries ordered by bucket priority", () => {
  const entries = classifyIssues([
    issue({ number: 3, labels: ["bug"] }),
    issue({ number: 1, mergedPrs: [10] }),
    issue({ number: 2, labels: [] }),
  ]);

  const buckets = entries.map((e) => e.bucket);
  const positions = buckets.map((b) => BUCKET_ORDER.indexOf(b));
  assert.deepEqual(
    positions,
    [...positions].sort((a, b) => a - b),
  );
  assert.equal(entries[0].number, 1);
});

test("parseSweepResponse flattens the GraphQL payload", () => {
  const issues = parseSweepResponse({
    data: {
      repository: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 7,
              title: "Wire it up",
              url: "https://example.invalid/7",
              createdAt: "2026-01-01T00:00:00Z",
              author: { login: "stranger" },
              authorAssociation: "NONE",
              labels: { totalCount: 1, nodes: [{ name: "bug" }] },
              comments: {
                totalCount: 1,
                nodes: [
                  { author: { login: "bot[bot]" }, authorAssociation: "NONE" },
                ],
              },
              timelineItems: {
                totalCount: 1,
                nodes: [
                  {
                    source: {
                      __typename: "PullRequest",
                      number: 8,
                      merged: true,
                      baseRefName: "main",
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    },
  });

  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0].labels, ["bug"]);
  assert.deepEqual(issues[0].mergedPrs, [8]);
  assert.equal(issues[0].authorLogin, "stranger");
  assert.equal(issues[0].comments.length, 1);
});

// The dangerous decode error. A PR that was closed without ever merging is
// evidence of nothing, and counting it would recommend closing an issue whose
// fix was abandoned.
test("only merged pull requests count as merge evidence", () => {
  const issues = parseSweepResponse(
    responseWithTimeline([
      { __typename: "PullRequest", number: 8, merged: false },
      {
        __typename: "PullRequest",
        number: 9,
        merged: true,
        baseRefName: "main",
      },
    ]),
  );

  assert.deepEqual(issues[0].mergedPrs, [9]);
});

test("only OPEN tracking issues subsume another issue", () => {
  const issues = parseSweepResponse(
    responseWithTimeline([
      {
        __typename: "Issue",
        number: 543,
        title: "Tracking: Skill Layer",
        state: "OPEN",
      },
      {
        __typename: "Issue",
        number: 100,
        title: "Tracking: done long ago",
        state: "CLOSED",
      },
      {
        __typename: "Issue",
        number: 200,
        title: "Some ordinary issue",
        state: "OPEN",
      },
    ]),
  );

  assert.deepEqual(issues[0].trackedBy, [543]);
});

// Same discipline as parseIssuesResponse: a decode failure must be loud.
// Returning [] here would report an empty tracker, which reads as "nothing to
// triage" — the silent green this sweep exists to prevent.
test("parseSweepResponse throws on a payload it cannot read", () => {
  assert.throws(
    () => parseSweepResponse({ data: { repository: {} } }),
    /nodes/,
  );
  assert.throws(
    () => parseSweepResponse({ errors: [{ message: "Bad credentials" }] }),
    /Bad credentials/,
  );
});

test("parseSweepResponse throws when the query drops pageInfo", () => {
  const response = responseWithTimeline([]);
  delete response.data.repository.issues.pageInfo;

  assert.throws(() => parseSweepResponse(response), /pageInfo/);
});

test("the report names the protected issues explicitly", () => {
  const report = formatSweepReport(
    classifyIssues([
      issue({
        number: 42,
        authorLogin: "stranger",
        authorAssociation: "NONE",
        comments: [],
        labels: ["bug"],
      }),
    ]),
  );

  assert.match(report, /#42/);
  assert.match(report, /external/i);
});

// Every test above runs against a fixture, so all of them stay green if the
// real query stops selecting a field the parser reads. That is not a
// hypothetical: drop `merged` and mergedPrs is empty for every issue, the
// closed-by-pr bucket reads as zero, and an empty bucket looks exactly like a
// clean tracker. These two tests are the only thing standing between a
// one-word edit and a sweep that silently finds nothing.
test("the query selects every field the parser reads", () => {
  // Per fragment, not anywhere in the string: `state` is also selected on the
  // Issue fragment, so a whole-query word match stays green after it is
  // removed from the PullRequest one — and openPrs goes empty for everybody.
  const wanted = [
    [/on PullRequest \{[^}]*\bnumber\b/, "PullRequest.number"],
    [/on PullRequest \{[^}]*\bmerged\b/, "PullRequest.merged → mergedPrs"],
    [/on PullRequest \{[^}]*\bstate\b/, "PullRequest.state → openPrs"],
    [/on PullRequest \{[^}]*\bbaseRefName\b/, "PullRequest.baseRefName"],
    [/on Issue \{[^}]*\bnumber\b/, "Issue.number"],
    [/on Issue \{[^}]*\btitle\b/, "Issue.title → trackedBy"],
    [/on Issue \{[^}]*\bstate\b/, "Issue.state → trackedBy"],
    [
      /on CrossReferencedEvent \{\s*isCrossRepository\b/,
      "event.isCrossRepository",
    ],
    [/source \{[^}]*\b__typename\b/, "source.__typename"],
    [
      /\bauthorAssociation\b[^}]*\bauthor \{ login \}/,
      "issue authorAssociation + author",
    ],
    [
      /comments\(first: \d+\) \{ totalCount nodes \{ authorAssociation author \{ login \} \} \}/,
      "comments fields",
    ],
    [/labels\(first: \d+\) \{ totalCount nodes \{ name \} \}/, "labels fields"],
    [/timelineItems\([^)]*\) \{\s*totalCount/, "timelineItems.totalCount"],
    [/pageInfo \{ hasNextPage endCursor \}/, "pageInfo"],
  ];
  for (const [pattern, what] of wanted) {
    assert.match(SWEEP_QUERY, pattern, `SWEEP_QUERY must select ${what}`);
  }
});

// #139's PR #1021 was merged into release/0.9, not main. The fix is not on the
// branch the issue lives on, so counting it would recommend closing an issue
// whose work has not reached main.
test("only a PR merged into main counts as merge evidence", () => {
  const issues = parseSweepResponse(
    responseWithTimeline([
      {
        __typename: "PullRequest",
        number: 1,
        merged: true,
        state: "MERGED",
        baseRefName: "main",
      },
      {
        __typename: "PullRequest",
        number: 2,
        merged: true,
        state: "MERGED",
        baseRefName: "release/0.9",
      },
    ]),
  );

  assert.deepEqual(issues[0].mergedPrs, [1]);
});

// A PR in another repository can carry the same number as one here, and its
// merge says nothing about this tracker.
test("a cross-repository reference is no evidence at all", () => {
  const response = responseWithTimeline([
    {
      __typename: "PullRequest",
      number: 5,
      merged: true,
      state: "MERGED",
      baseRefName: "main",
    },
    {
      __typename: "PullRequest",
      number: 6,
      merged: false,
      state: "OPEN",
      baseRefName: "main",
    },
    { __typename: "Issue", number: 7, state: "OPEN", title: "Tracking: x" },
    {
      __typename: "PullRequest",
      number: 8,
      merged: true,
      state: "MERGED",
      baseRefName: "main",
    },
  ]);
  const events = response.data.repository.issues.nodes[0].timelineItems.nodes;
  for (const event of events.slice(0, 3)) event.isCrossRepository = true;

  const [parsed] = parseSweepResponse(response);

  assert.deepEqual(parsed.mergedPrs, [8]);
  assert.deepEqual(parsed.openPrs, []);
  assert.deepEqual(parsed.trackedBy, []);
});

// `gh pr list --limit N` stops at N without a word. A roster of exactly N is
// indistinguishable from "that is all of them", right before a block-close.
test("a roster that hit its limit says it may be cut short", () => {
  const full = Array.from({ length: ROSTER_LIMIT }, (_, i) => ({
    number: i + 1,
    title: `PR ${i + 1}`,
  }));

  assert.match(
    formatSweepReport([], { openPrs: full }),
    /may be (incomplete|truncated)/i,
  );
  assert.doesNotMatch(
    formatSweepReport([], { openPrs: full.slice(1) }),
    /may be (incomplete|truncated)/i,
  );
});

// A page-size cap is a silent lie of the same family: 51 comments and the
// maintainer reply sitting at #51 makes an answered report look unanswered,
// while a clipped timeline hides merge evidence. Loud beats subtly wrong —
// the fix is one number in the query, and the message says so.
test("parseSweepResponse throws when a nested list was truncated", () => {
  const clipped = responseWithTimeline([]);
  clipped.data.repository.issues.nodes[0].comments.totalCount = 80;

  assert.throws(() => parseSweepResponse(clipped), /#7.*80 comments/s);

  const clippedTimeline = responseWithTimeline([]);
  clippedTimeline.data.repository.issues.nodes[0].timelineItems.totalCount = 60;

  assert.throws(() => parseSweepResponse(clippedTimeline), /#7.*cross-ref/s);
});

// Labels decide the bucket directly — drop `enhancement` and the issue reads
// as untriaged — so the truncation guard has to cover them too, not just the
// two lists it was originally written for.
test("parseSweepResponse throws when the label list was truncated", () => {
  const clipped = responseWithTimeline([]);
  clipped.data.repository.issues.nodes[0].labels.totalCount = 25;

  assert.throws(() => parseSweepResponse(clipped), /#7.*25 labels/s);
});

// The truncation guard's own silent-green path: `totalCount` absent means
// `fetched < total` compares against undefined, which is false for every
// issue. Dropping the field from one connection in the query would disable
// that list's guard alone, while the whole-query field check below still
// matches the two `totalCount`s that remain.
test("parseSweepResponse throws when the query drops totalCount", () => {
  const response = responseWithTimeline([]);
  delete response.data.repository.issues.nodes[0].comments.totalCount;

  assert.throws(
    () => parseSweepResponse(response),
    /#7.*totalCount.*comments/s,
  );
});

// Issue titles are text somebody outside the team wrote, and this report is
// read by an agent that then closes issues on its say-so. A newline in a title
// would forge report structure — an extra list item, or a whole fake bucket
// heading. Same reasoning as escapeCell in issue-triage.mjs, minus the pipe
// escaping: a list item does not need `|` escaped, it needs to stay one line.
test("a title cannot break out of its report line", () => {
  const report = formatSweepReport(
    classifyIssues([issue({ number: 5, title: "Real\n- #999 forged entry" })]),
  );

  const entries = report.split("\n").filter((l) => l.startsWith("- #"));
  assert.equal(entries.length, 1);
  assert.match(entries[0], /#5 Real - #999 forged entry/);
});

// BUCKET_ORDER drives the sort, BUCKET_DESCRIPTIONS the heading. They drift in
// silence: a bucket added to one alone prints `## newbucket (3) — undefined`.
test("every bucket has a description and every description a bucket", () => {
  assert.deepEqual(
    [...BUCKET_ORDER].sort(),
    Object.keys(BUCKET_DESCRIPTIONS).sort(),
  );
});

function responseWithTimeline(timelineNodes) {
  return {
    data: {
      repository: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 7,
              title: "Wire it up",
              url: "https://example.invalid/7",
              createdAt: "2026-01-01T00:00:00Z",
              author: { login: "clemenshelm" },
              authorAssociation: "OWNER",
              labels: { nodes: [], totalCount: 0 },
              comments: { nodes: [], totalCount: 0 },
              timelineItems: {
                nodes: timelineNodes.map((source) => ({ source })),
                totalCount: timelineNodes.length,
              },
            },
          ],
        },
      },
    },
  };
}
