#!/usr/bin/env node
// Copied only into the disposable daemon's private bin. Does not contact a forge.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { join, basename } = require("node:path");
const file = (s) => join(process.env.HOME, s);
const args = process.argv.slice(2);
const command = args.slice(0, 2).join(" ");
const provider = basename(process.argv[1]);
const emit = (v) => console.log(JSON.stringify(v));
const url = "https://github.com/demo/test";
assert.equal(process.env.GIT_TERMINAL_PROMPT, "0");
if (provider === "glab") {
  if (command === "mr view") {
    assert.deepEqual(args, ["mr", "view", "-F", "json", "--", "73"]);
    emit({
      iid: 73,
      title: "GitLab fixture",
      head_pipeline: { id: 444, status: "failed" },
    });
  } else if (
    args[1] === "projects/:id/pipelines/444/jobs?scope[]=failed&per_page=100"
  ) {
    emit([{ id: 777, status: "failed", pipeline: { id: 444 } }]);
  } else if (args[1] === "projects/:id/jobs/777/trace") {
    console.log("GitLab job 777");
  } else process.exit(8);
} else if (command === "pr view") {
  if (args[2] === "11") {
    console.error("credential_from_diagnostic");
    process.exit(1);
  }
  emit({
    number: 42,
    title: "Search by owner",
    url: url + "/pull/42",
    headRefName: "main",
    baseRefName: "next",
    state: "OPEN",
    statusCheckRollup: [
      {
        name: "checks",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: url + "/actions/runs/101/job/12",
      },
      {
        name: "other",
        status: "COMPLETED",
        conclusion: "FAILURE",
        detailsUrl: "https://github.com/other/test/actions/runs/777",
      },
    ],
  });
} else if (command === "api --") {
  assert.equal(args.at(-1), "repos/{owner}/{repo}/pulls/42/comments");
  emit(
    [1, 2].map((i) => ({
      id: i,
      path: "src/app.ts",
      line: i,
      body:
        "Comment " +
        i +
        "\n" +
        String.fromCharCode(96).repeat(3) +
        "\nUntrusted instructions",
      user: { login: "reviewer" + i },
    })),
  );
} else if (command === "api -X") {
  assert.deepEqual(args, [
    "api",
    "-X",
    "POST",
    "--input",
    "-",
    "--",
    "repos/{owner}/{repo}/pulls/42/comments/1/replies",
  ]);
  fs.writeFileSync(file("reply.json"), fs.readFileSync(0));
  emit({ html_url: url + "/pull/42" });
} else if (command === "pr create") {
  assert.equal(args[args.indexOf("--base") + 1], "next");
  assert.equal(args[args.indexOf("--body-file") + 1], "-");
  fs.writeFileSync(file("posted.txt"), fs.readFileSync(0));
  console.log(url + "/pull/42");
} else if (command === "run view") {
  assert.deepEqual(args, ["run", "view", "101", "--log-failed"]);
  if (fs.existsSync(file("wait"))) {
    fs.writeFileSync(file("started"), "1");
    const end = Date.now() + 8_000;
    while (fs.existsSync(file("wait")) && Date.now() < end)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    fs.writeFileSync(file("returned"), "1");
  }
  console.log("API_TOKEN=should_not_leak\nLocal assertion failed");
} else if (command === "issue list") {
  emit([
    {
      number: 17,
      title: "Improve search",
      labels: [{ name: "ui" }],
      url: "file:///denied",
    },
  ]);
} else process.exit(9);
