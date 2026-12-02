import test from "node:test";
import assert from "node:assert/strict";
import {
  extractCreatedPrUrlsFromOutput,
  extractPrUrlsFromText,
  isPrCreateCommand,
  isPrStateChangingCommand,
  mergePullRequests,
  normalizePrStatus,
  parsePrUrlInfo,
  summarizeCheckRollup,
} from "./pr-status-core.mjs";
import { createPrStatusTracker, resolveGhExecutable } from "./pr-status.mjs";

test("parsePrUrlInfo validates strict HTTPS pull request URLs and rejects unsafe shapes", () => {
  assert.deepEqual(parsePrUrlInfo("https://github.com/iliedanila/unpaged/pull/1153/"), {
    url: "https://github.com/iliedanila/unpaged/pull/1153",
    host: "github.com",
    owner: "iliedanila",
    repo: "unpaged",
    repoSlug: "iliedanila/unpaged",
    repoName: "unpaged",
    number: 1153,
  });

  const ghe = parsePrUrlInfo("https://git.corp.example/Team/My.Repo/pull/42");
  assert.equal(ghe?.repoSlug, "team/my.repo");
  assert.equal(ghe?.repoName, "My.Repo");
  assert.equal(ghe?.number, 42);

  for (const bad of [
    "",
    "http://github.com/a/b/pull/1",
    "https://user:pass@github.com/a/b/pull/1",
    "https://github.com/a/b/pull/1?foo=bar",
    "https://github.com/a/b/pull/1#discussion",
    "https://github.com/a/b/issues/1",
    "https://github.com/../b/pull/1",
    "https://github.com/a/b/pull/0",
    "https://localhost/a/b/pull/1",
    "--repo=evil/repo",
  ]) {
    assert.equal(parsePrUrlInfo(bad), null, `expected null for ${bad}`);
  }
});

test("extractPrUrlsFromText and extractCreatedPrUrlsFromOutput capture created PRs only and ignore prose, body links, hints, and dry-run", () => {
  const out = extractPrUrlsFromText(
    [
      "Creating pull request for feat/x into main",
      "https://github.com/iliedanila/unpaged/pull/1153",
      "    gh event listen --resource https://github.com/iliedanila/unpaged/pull/999 --event com.github.pull_request.state.changed.v1",
      "Follow-up to https://github.com/acme/app/pull/17",
      "https://github.com/unpaged/plugins/pull/68",
      "https://GITHUB.COM/iliedanila/unpaged/pull/1153",
    ].join("\n")
  );
  assert.deepEqual(
    out.map((item) => item.url),
    [
      "https://github.com/iliedanila/unpaged/pull/1153",
      "https://github.com/unpaged/plugins/pull/68",
    ]
  );

  // Structured MCP PR response ignores PR links inside `body`.
  const fromObj = extractCreatedPrUrlsFromOutput({
    html_url: "https://github.com/acme/app/pull/42",
    body: "Follow-up to https://github.com/acme/app/pull/17 and depends on https://github.com/acme/lib/pull/5",
  });
  assert.deepEqual(
    fromObj.map((item) => item.url),
    ["https://github.com/acme/app/pull/42"]
  );

  // MCP content[].text wrapped JSON and _links.html.href also ignore `body`.
  const fromMcpContent = extractCreatedPrUrlsFromOutput({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          _links: { html: { href: "https://github.com/acme/app/pull/43" } },
          body: "Supersedes https://github.com/acme/app/pull/10",
        }),
      },
    ],
  });
  assert.deepEqual(
    fromMcpContent.map((item) => item.url),
    ["https://github.com/acme/app/pull/43"]
  );

  // Pretty-printed JSON wrapped after Antigravity transcript headers ignores `body`.
  const fromWrappedJson = extractCreatedPrUrlsFromOutput(
    [
      "Created At: 2026-12-02T00:00:00Z",
      "Completed At: 2026-12-02T00:00:01Z",
      JSON.stringify(
        {
          html_url: "https://github.com/acme/app/pull/44",
          body: "Relates to https://github.com/acme/app/pull/12",
        },
        null,
        2
      ),
    ].join("\n")
  );
  assert.deepEqual(
    fromWrappedJson.map((item) => item.url),
    ["https://github.com/acme/app/pull/44"]
  );

  assert.deepEqual(
    extractPrUrlsFromText(
      "Would have created a Pull Request with:\nhttps://github.com/iliedanila/unpaged/pull/99"
    ),
    []
  );
});

test("isPrCreateCommand and isPrStateChangingCommand distinguish real PR commands from dry-run", () => {
  assert.equal(isPrCreateCommand("gh pr create --title 'feat' --body 'x'"), true);
  assert.equal(isPrCreateCommand("cd ../plugins && gh pr create --fill"), true);
  assert.equal(
    isPrCreateCommand(
      'git commit -m "$(cat <<\'EOF\'\nDon\'t crash on empty plan\nEOF\n)" && git push -u origin HEAD && gh pr create --title "Fix crash" --body "Body"'
    ),
    true
  );
  assert.equal(isPrCreateCommand(`git commit -am "Don't break" && gh pr create --title 'Fix'`), true);
  assert.equal(isPrCreateCommand('gh pr create --title "Ignore --dry-run flag" --body "ok"'), true);
  assert.equal(isPrCreateCommand("gh pr create --dry-run --fill"), false);
  assert.equal(isPrCreateCommand("gh pr view 1153"), false);

  assert.equal(isPrStateChangingCommand("gh pr merge 1153 --merge"), true);
  assert.equal(isPrStateChangingCommand("gh pr close 68"), true);
  assert.equal(isPrStateChangingCommand("gh pr ready 68"), true);
  assert.equal(isPrStateChangingCommand("gh pr reopen 68"), true);
  assert.equal(isPrStateChangingCommand("gh pr list"), false);
  assert.equal(isPrStateChangingCommand('git commit -m "fix gh pr merge parsing"'), false);
});

test("summarizeCheckRollup aggregates CheckRun and StatusContext with failing > running > passing precedence", () => {
  assert.deepEqual(summarizeCheckRollup([]), {
    state: "none",
    total: 0,
    passed: 0,
    pending: 0,
    failed: 0,
  });

  assert.deepEqual(
    summarizeCheckRollup([
      { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "CheckRun", status: "COMPLETED", conclusion: "SKIPPED" },
      { __typename: "StatusContext", state: "SUCCESS" },
    ]),
    { state: "passing", total: 3, passed: 3, pending: 0, failed: 0 }
  );

  assert.deepEqual(
    summarizeCheckRollup([
      { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" },
      { __typename: "StatusContext", state: "PENDING" },
    ]),
    { state: "running", total: 3, passed: 1, pending: 2, failed: 0 }
  );

  assert.deepEqual(
    summarizeCheckRollup([
      { __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" },
      { __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" },
      { __typename: "StatusContext", state: "ERROR" },
    ]),
    { state: "failing", total: 4, passed: 1, pending: 1, failed: 2 }
  );
});

test("normalizePrStatus maps OPEN/isDraft/MERGED/CLOSED cleanly", () => {
  const open = normalizePrStatus({
    url: "https://github.com/iliedanila/unpaged/pull/1153",
    state: "OPEN",
    isDraft: false,
    statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
  });
  assert.equal(open?.state, "open");
  assert.equal(open?.checks.state, "passing");

  const draft = normalizePrStatus({
    url: "https://github.com/iliedanila/unpaged/pull/1154",
    state: "OPEN",
    isDraft: true,
    statusCheckRollup: [],
  });
  assert.equal(draft?.state, "draft");
  assert.equal(draft?.checks.state, "none");

  const merged = normalizePrStatus({
    url: "https://github.com/unpaged/plugins/pull/68",
    state: "MERGED",
    isDraft: false,
  });
  assert.equal(merged?.state, "merged");

  const closed = normalizePrStatus({
    url: "https://github.com/unpaged/plugins/pull/69",
    state: "CLOSED",
    isDraft: false,
  });
  assert.equal(closed?.state, "closed");
});

test("mergePullRequests combines recorded session PRs (including cross-repo) with recent discovered branch PRs", () => {
  const nowMs = Date.parse("2026-12-02T00:00:00Z");
  const merged = mergePullRequests({
    recordedPrs: [
      { url: "https://github.com/iliedanila/unpaged/pull/1153", addedAt: "2026-12-01T18:00:00Z" },
      { url: "https://github.com/unpaged/plugins/pull/68", addedAt: "2026-12-01T19:00:00Z" },
    ],
    discoveredPrs: [
      {
        url: "https://github.com/iliedanila/unpaged/pull/1153",
        state: "OPEN",
        isDraft: false,
        createdAt: "2026-12-01T18:00:00Z",
        updatedAt: "2026-12-01T21:00:00Z",
        statusCheckRollup: [{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: "" }],
      },
      {
        // A second open PR on the same branch discovered via gh pr list
        url: "https://github.com/iliedanila/unpaged/pull/1155",
        state: "OPEN",
        isDraft: true,
        createdAt: "2026-12-01T20:00:00Z",
        updatedAt: "2026-12-01T20:00:00Z",
        statusCheckRollup: [],
      },
      {
        // Ancient merged PR from an old reused branch name -> filtered out
        url: "https://github.com/iliedanila/unpaged/pull/100",
        state: "MERGED",
        isDraft: false,
        createdAt: "2026-01-01T10:00:00Z",
        updatedAt: "2026-01-01T12:00:00Z",
      },
    ],
    statusByUrl: new Map([
      [
        "https://github.com/unpaged/plugins/pull/68",
        normalizePrStatus({
          url: "https://github.com/unpaged/plugins/pull/68",
          state: "MERGED",
          isDraft: false,
        }),
      ],
    ]),
    currentRepoSlug: "iliedanila/unpaged",
    planCreatedAt: "2026-12-01T14:40:00Z",
    nowMs,
  });

  assert.equal(merged.length, 3);
  assert.equal(merged[0].number, 1153);
  assert.equal(merged[0].isCrossRepo, false);
  assert.equal(merged[0].state, "open");
  assert.equal(merged[0].checks?.state, "running");

  assert.equal(merged[1].number, 68);
  assert.equal(merged[1].repoName, "plugins");
  assert.equal(merged[1].isCrossRepo, true);
  assert.equal(merged[1].state, "merged");

  assert.equal(merged[2].number, 1155);
  assert.equal(merged[2].state, "draft");
});

test("createPrStatusTracker caches open vs merged TTLs, seeds from branch list, and backs off when gh is unavailable", async () => {
  let nowMs = Date.parse("2026-12-02T00:00:00Z");
  const calls = [];
  let unavailable = false;

  const tracker = createPrStatusTracker({
    now: () => nowMs,
    openTtlMs: 30_000,
    closedTtlMs: 300_000,
    branchListTtlMs: 45_000,
    unavailableBackoffMs: 300_000,
    execGh: async (args, opts) => {
      calls.push({ args, cwd: opts?.cwd });
      if (unavailable) {
        return { ok: false, unavailable: true, error: "not logged into any GitHub hosts" };
      }
      if (args[0] === "pr" && args[1] === "list") {
        assert.ok(args[args.indexOf("--json") + 1].includes("headRepositoryOwner"));
        return {
          ok: true,
          data: [
            {
              url: "https://github.com/iliedanila/unpaged/pull/1153",
              state: "OPEN",
              isDraft: false,
              headRepositoryOwner: { login: "iliedanila" },
              createdAt: "2026-12-01T18:00:00Z",
              updatedAt: "2026-12-01T21:00:00Z",
              statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
            },
            {
              // Fork PR from a different owner sharing the same branch name must be excluded.
              url: "https://github.com/iliedanila/unpaged/pull/999",
              state: "OPEN",
              isDraft: false,
              headRepositoryOwner: { login: "someone-else" },
              createdAt: "2026-12-01T18:30:00Z",
              updatedAt: "2026-12-01T21:00:00Z",
              statusCheckRollup: [],
            },
          ],
        };
      }
      if (args[0] === "pr" && args[1] === "view") {
        return {
          ok: true,
          data: {
            url: args[2],
            state: "MERGED",
            isDraft: false,
            createdAt: "2026-12-01T19:00:00Z",
            updatedAt: "2026-12-01T20:00:00Z",
            statusCheckRollup: [],
          },
        };
      }
      return { ok: false, unavailable: false, error: "unexpected" };
    },
  });

  try {
    // 1. Default branch or missing originSlug triggers zero gh calls.
    assert.deepEqual(
      tracker.getBranchPrs({ repoRoot: "/repo", branch: "main", isDefaultBranch: true, originSlug: "iliedanila/unpaged" }),
      []
    );
    assert.deepEqual(
      tracker.getBranchPrs({ repoRoot: "/repo", branch: "feat/x", isDefaultBranch: false, originSlug: null }),
      []
    );
    assert.equal(calls.length, 0);

    // 2. Non-default branch triggers background gh pr list, filters out other fork owners, and seeds per-URL cache.
    assert.deepEqual(
      tracker.getBranchPrs({ repoRoot: "/repo", branch: "feat/x", isDefaultBranch: false, originSlug: "iliedanila/unpaged" }),
      []
    );
    await tracker.whenIdle();
    assert.equal(calls.length, 1);
    const branchPrs = tracker.getBranchPrs({
      repoRoot: "/repo",
      branch: "feat/x",
      isDefaultBranch: false,
      originSlug: "iliedanila/unpaged",
    });
    assert.deepEqual(
      branchPrs.map((p) => p.number),
      [1153]
    );

    const seeded = tracker.getPrSnapshot([
      "https://github.com/iliedanila/unpaged/pull/1153",
      "https://github.com/unpaged/plugins/pull/68",
    ]);
    // 1153 came straight from branch list cache -> only 68 needs gh pr view!
    assert.equal(seeded.get("https://github.com/iliedanila/unpaged/pull/1153")?.state, "open");
    await tracker.whenIdle();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].args[1], "view");
    assert.equal(calls[1].args[2], "https://github.com/unpaged/plugins/pull/68");

    // 3. After 40s, open PR #1153 refreshes, but merged PR #68 stays cached (300s TTL).
    nowMs += 40_000;
    const snap2 = tracker.getPrSnapshot([
      "https://github.com/iliedanila/unpaged/pull/1153",
      "https://github.com/unpaged/plugins/pull/68",
    ]);
    assert.equal(snap2.get("https://github.com/unpaged/plugins/pull/68")?.state, "merged");
    await tracker.whenIdle();
    assert.equal(calls.length, 3);
    assert.equal(calls[2].args[2], "https://github.com/iliedanila/unpaged/pull/1153");

    // 4. minFreshAt forces immediate refresh even within TTL, and unavailable error backs off.
    unavailable = true;
    nowMs += 1_000;
    tracker.getPrSnapshot(["https://github.com/unpaged/plugins/pull/68"], {
      minFreshAt: new Date(nowMs).toISOString(),
    });
    await tracker.whenIdle();
    assert.equal(calls.length, 4);

    // Next call inside unavailable backoff makes zero gh invocations.
    nowMs += 10_000;
    tracker.getPrSnapshot(["https://github.com/unpaged/plugins/pull/70"]);
    await tracker.whenIdle();
    assert.equal(calls.length, 4);
  } finally {
    tracker.close();
  }
});

test("resolveGhExecutable falls back to Homebrew gh path when GUI PATH omits it on macOS", () => {
  const found = resolveGhExecutable({
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin" },
    homeDir: "/Users/dev",
    existsFn: (p) => p === "/opt/homebrew/bin/gh",
  });
  assert.equal(found, "/opt/homebrew/bin/gh");

  const inPath = resolveGhExecutable({
    platform: "darwin",
    env: { PATH: "/opt/homebrew/bin:/usr/bin" },
    homeDir: "/Users/dev",
    existsFn: (p) => p === "/opt/homebrew/bin/gh",
  });
  assert.equal(inPath, "gh");
});
