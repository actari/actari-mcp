// Project passport: collect_passport reads a fixed list of files and `git log`,
// never opens .env*/keys/secrets, and never writes to the repository.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cleanEnv, SCHEMA, startMcp } from "./support/intent-cloud.mjs";
import { collectPassport } from "../passport.mjs";

const MARKER = "leak-check-123";

function git(cwd, ...args) {
	const r = spawnSync("git", args, { cwd, encoding: "utf8" });
	assert.equal(r.status, 0, r.stderr);
	return r.stdout;
}

function makeRepo(prefix = "actari-passport-") {
	const repo = mkdtempSync(join(tmpdir(), prefix));
	git(repo, "init", "-q");
	git(repo, "config", "user.email", "t@example.test");
	git(repo, "config", "user.name", "Tester");
	git(repo, "config", "commit.gpgsign", "false");
	return repo;
}

function commit(repo, file, subject) {
	writeFileSync(join(repo, file), `${subject}\n`);
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", subject);
}

function isolatedEnv() {
	const dir = mkdtempSync(join(tmpdir(), "actari-passport-home-"));
	return cleanEnv({
		HOME: dir,
		ACTARI_DB: join(dir, "journal.db"),
		ACTARI_SCHEMA: SCHEMA,
		ACTARI_SYNC_CONFIG: join(dir, "sync.json"),
	});
}

function section(markdown, name) {
	const m = markdown.match(new RegExp(`## ${name}\\n([\\s\\S]*?)(?=\\n## |$)`));
	return m ? m[1] : "";
}

test("passport: scripts, rules, recent work, and no .env values", () => {
	const repo = makeRepo();
	writeFileSync(
		join(repo, "package.json"),
		JSON.stringify({
			name: "demo-app",
			scripts: { test: "node --test", lint: "biome check", dev: "next dev" },
			engines: { node: ">=22" },
		}),
	);
	writeFileSync(join(repo, "CLAUDE.md"), "# Rules\nAlways write tests first.\n");
	writeFileSync(join(repo, ".env"), `SECRET_VALUE=${MARKER}\n`);
	writeFileSync(join(repo, ".env.local"), `SECRET_VALUE=${MARKER}\n`);
	writeFileSync(join(repo, "server.pem"), `-----BEGIN ${MARKER}-----\n`);
	commit(repo, "a.txt", "first commit");
	commit(repo, "b.txt", "second commit");
	commit(repo, "c.txt", "third commit");
	git(repo, "status", "--porcelain");

	const before = git(repo, "status", "--porcelain");
	const { markdown, lastCommit, filesRead } = collectPassport({ rootPath: repo });
	assert.equal(git(repo, "status", "--porcelain"), before, "repository is not modified");

	assert.ok(!markdown.includes(MARKER), "no secret value in markdown");
	assert.ok(!filesRead.some((f) => /\.env|\.pem|\.key|secret/i.test(f)), filesRead.join(","));
	assert.ok(filesRead.includes("package.json") && filesRead.includes("CLAUDE.md"));

	assert.match(section(markdown, "Stack"), /demo-app/);
	const checks = section(markdown, "Checks");
	assert.match(checks, /npm test/);
	assert.match(checks, /npm run lint/);
	assert.doesNotMatch(checks, /dev/);
	assert.match(section(markdown, "Rules"), /Always write tests first/);

	const recent = section(markdown, "Recent work");
	assert.match(recent, /commits, not accepted tasks/);
	assert.equal(recent.split("\n").filter((l) => /^- [0-9a-f]{7,} /.test(l)).length, 3);
	assert.equal(lastCommit.subject, "third commit");
	assert.match(markdown, new RegExp(`^last_commit: ${lastCommit.hash} third commit$`, "m"));
});

test("passport: repository without commits does not throw", () => {
	const repo = makeRepo();
	const { markdown, lastCommit } = collectPassport({ rootPath: repo });
	assert.equal(lastCommit, null);
	assert.match(markdown, /^last_commit: none$/m);
});

test("passport: no manifests -> Stack says not detected", () => {
	const repo = makeRepo();
	commit(repo, "a.txt", "init");
	const { markdown } = collectPassport({ rootPath: repo });
	assert.match(section(markdown, "Stack"), /not detected/);
});

test("passport: other manifests are detected by presence only", () => {
	const repo = makeRepo();
	writeFileSync(join(repo, "pyproject.toml"), `[project]\nname = "${MARKER}"\n`);
	writeFileSync(join(repo, "go.mod"), "module x\n");
	const { markdown } = collectPassport({ rootPath: repo });
	assert.match(section(markdown, "Stack"), /pyproject\.toml/);
	assert.match(section(markdown, "Stack"), /go\.mod/);
	assert.ok(!markdown.includes(MARKER), "manifest content is not copied");
});

test("passport: long instruction file is cut to 80 lines", () => {
	const repo = makeRepo();
	const lines = Array.from({ length: 500 }, (_, i) => `rule line ${i + 1}`);
	writeFileSync(join(repo, "AGENTS.md"), lines.join("\n"));
	const { markdown } = collectPassport({ rootPath: repo });
	const rules = section(markdown, "Rules");
	assert.ok(rules.includes("rule line 80"));
	assert.ok(!rules.includes("rule line 81"));
});

test("passport: symlinked .github outside the repo is not read", () => {
	const repo = makeRepo();
	const outside = mkdtempSync(join(tmpdir(), "actari-passport-outside-"));
	mkdirSync(join(outside, "gh"));
	writeFileSync(join(outside, "gh", "copilot-instructions.md"), `Use ${MARKER}\n`);
	symlinkSync(join(outside, "gh"), join(repo, ".github"));
	const { markdown, filesRead } = collectPassport({ rootPath: repo });
	assert.ok(!markdown.includes(MARKER));
	assert.ok(!filesRead.includes(".github/copilot-instructions.md"));
});

test("passport: commits option limits the log", () => {
	const repo = makeRepo();
	for (let i = 1; i <= 5; i++) commit(repo, `f${i}.txt`, `commit ${i}`);
	const { markdown } = collectPassport({ rootPath: repo, commits: 2 });
	const items = section(markdown, "Recent work")
		.split("\n")
		.filter((l) => /^- [0-9a-f]{7,} /.test(l));
	assert.equal(items.length, 2);
});

test("passport: tools/list and prompts/list, read-only tool, double record is one title", async (t) => {
	const repo = makeRepo();
	writeFileSync(join(repo, ".env"), `SECRET_VALUE=${MARKER}\n`);
	writeFileSync(join(repo, "README.md"), "# Demo\nA demo project.\n");
	commit(repo, "a.txt", "init");
	const before = git(repo, "status", "--porcelain");

	const c = startMcp(t, isolatedEnv());
	const tools = await c.call("tools/list", {});
	const tool = tools.result.tools.find((x) => x.name === "collect_passport");
	assert.ok(tool, "collect_passport is listed");
	assert.deepEqual(tool.inputSchema.required, ["root_path"]);
	const prompts = await c.call("prompts/list", {});
	const prompt = prompts.result.prompts.find((p) => p.name === "passport");
	assert.ok(prompt, "passport prompt is listed");
	const got = await c.call("prompts/get", { name: "passport", arguments: { project: "demo" } });
	const text = got.result.messages[0].content.text;
	assert.match(text, /collect_passport/);
	assert.match(text, /passport: demo/);
	assert.match(text, /kind: "doc"/);

	let r = await c.tool("collect_passport", { root_path: repo });
	assert.equal(r.ok, true, r.text);
	assert.ok(!r.text.includes(MARKER));
	assert.match(r.text, /^last_commit: [0-9a-f]+ init$/m);
	assert.equal(git(repo, "status", "--porcelain"), before);

	r = await c.tool("collect_passport", { root_path: join(repo, "missing") });
	assert.equal(r.ok, false, "missing path is an error");

	r = await c.tool("register_project", { name: "demo", root_path: repo });
	assert.equal(r.ok, true, r.text);
	const title = "passport: demo";
	for (const body of ["first body", "second body"]) {
		r = await c.tool("record_artifact", { project: "demo", kind: "doc", title, body });
		assert.equal(r.ok, true, r.text);
	}
	r = await c.tool("list_artifacts", { project: "demo", kind: "doc" });
	assert.equal(r.ok, true, r.text);
	// Locally every write is a row (a version); the cloud folds rows with the same
	// title into one record with version + 1. Here: one distinct title, newest row wins.
	assert.deepEqual([...new Set(r.data.map((a) => a.title))], [title]);
	assert.equal(r.data.length, 2);
	r = await c.tool("get_artifact", { id: r.data[0].id });
	assert.match(r.text, /second body/);
});
