// Project passport: a short, deterministic snapshot of a repository (stack, checks,
// agent rules, recent commits) for the agent to show the owner before sending it
// to the journal. Read-only; zero dependencies.
//
// Safety: only a fixed list of files is opened. Anything that looks like a secret
// (.env*, *.pem, *.key, names containing "secret") is never opened, and manifests
// are summarised by name/scripts, never copied wholesale.

import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";

const README_LINES = 60;
const RULES_LINES = 80;
const MAX_BYTES = 256 * 1024;
const CHECK_SCRIPTS = ["test", "build", "lint", "typecheck"];
const PRESENCE_MANIFESTS = [
	"pyproject.toml",
	"Cargo.toml",
	"go.mod",
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"Gemfile",
	"composer.json",
];
const RULE_FILES = [
	"CLAUDE.md",
	"AGENTS.md",
	"GEMINI.md",
	".cursorrules",
	".github/copilot-instructions.md",
];

// A name is unsafe if its basename is an env file, key, or "secret"-ish.
export function isSecretName(path) {
	const base = path.split("/").pop() ?? "";
	return /^\.env/i.test(base) || /\.(pem|key)$/i.test(base) || /secret/i.test(base);
}

// Regular, non-symlink, not too big, not secret-named; null otherwise.
function readSafe(root, rel) {
	if (isSecretName(rel)) return null;
	const full = join(root, rel);
	try {
		if (!lstatSync(full).isFile()) return null;
		// A symlinked parent (e.g. .github -> elsewhere) must not lead outside the repo.
		if (!realpathSync(full).startsWith(realpathSync(root) + sep)) return null;
		if (statSync(full).size > MAX_BYTES) return null;
		return readFileSync(full, "utf8");
	} catch {
		return null;
	}
}

function head(text, n) {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	while (lines.length && lines.at(-1) === "") lines.pop();
	return lines.slice(0, n).join("\n");
}

function readGitLog(root, commits) {
	try {
		const out = execFileSync(
			"git",
			["-C", root, "log", `-n${commits}`, "--no-color", "--format=%h%x09%s"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 },
		);
		return out
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const i = line.indexOf("\t");
				return { hash: line.slice(0, i), subject: line.slice(i + 1) };
			});
	} catch {
		return [];
	}
}

export function collectPassport({ rootPath, commits = 10 }) {
	const n = Number.isInteger(commits) && commits > 0 ? Math.min(commits, 100) : 10;
	statSync(rootPath); // throws on a missing path: the tool reports it
	const filesRead = [];
	const read = (rel) => {
		const text = readSafe(rootPath, rel);
		if (text !== null) filesRead.push(rel);
		return text;
	};

	const stack = [];
	const checks = [];
	const pkgText = read("package.json");
	if (pkgText !== null) {
		let pkg = null;
		try {
			pkg = JSON.parse(pkgText);
		} catch {}
		if (pkg && typeof pkg === "object") {
			const bits = [`package.json${typeof pkg.name === "string" ? ` (${pkg.name})` : ""}`];
			const node = pkg.engines?.node;
			if (typeof node === "string") bits.push(`node ${node}`);
			stack.push(`- ${bits.join(", ")}`);
			const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
			for (const name of CHECK_SCRIPTS) {
				if (typeof scripts[name] === "string") {
					checks.push(`- ${name === "test" ? "npm test" : `npm run ${name}`}`);
				}
			}
		} else {
			stack.push("- package.json (unreadable)");
		}
	}
	for (const name of PRESENCE_MANIFESTS) {
		// presence only: contents are never read
		try {
			if (lstatSync(join(rootPath, name)).isFile()) {
				filesRead.push(name);
				stack.push(`- ${name}`);
			}
		} catch {}
	}

	let about = "";
	try {
		const readme = readdirSync(rootPath)
			.filter((f) => /^readme(\..+)?$/i.test(f))
			.sort()[0];
		if (readme) {
			const text = read(readme);
			if (text !== null) about = head(text, README_LINES);
		}
	} catch {}

	const rules = [];
	for (const rel of RULE_FILES) {
		const text = read(rel);
		if (text !== null) rules.push(`### ${rel}\n${head(text, RULES_LINES)}`);
	}

	const log = readGitLog(rootPath, n);
	const lastCommit = log[0] ?? null;

	const parts = [];
	if (about) parts.push(`## About\n${about}`);
	parts.push(`## Stack\n${stack.length ? stack.join("\n") : "not detected"}`);
	parts.push(`## Checks\n${checks.length ? checks.join("\n") : "not detected"}`);
	parts.push(`## Rules\n${rules.length ? rules.join("\n\n") : "none found"}`);
	parts.push(
		`## Recent work\nwhat was being done — commits, not accepted tasks\n${
			log.length ? log.map((c) => `- ${c.hash} ${c.subject}`).join("\n") : "- no commits"
		}`,
	);
	parts.push(`last_commit: ${lastCommit ? `${lastCommit.hash} ${lastCommit.subject}` : "none"}`);

	return { markdown: `${parts.join("\n\n")}\n`, lastCommit, filesRead };
}
