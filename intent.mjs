// Петля намерений на стороне локального сервера (спека 2026-09-14 §9).
// Здесь — всё, что не требует процесса сервера: клиент облачного API
// намерений, кэш в служебных таблицах SQLite (не события: журнал не
// меняется), решения «пропустить / отказать» и тексты для агента.
// Облако не пишет в журнал — отказывает локальный сервер, узнав решение человека.

import { createHash } from "node:crypto";

import { normalizeBaseUrl } from "./sync.mjs";

export const INTENTS_PATH = "/api/mcp/intents";
export const WORK_LOGS_PATH = "/api/mcp/work-logs";
export const FEATURE_QUESTIONS_PATH = "/api/mcp/read/feature-questions";
export const SYSTEM_MAP_PATH = "/api/mcp/read/system-map";
export const FEATURE_QUESTION_ANSWER_PATH = "/api/mcp/feature-questions/answer";
export const FEATURE_HANDOFF_PATH = "/api/mcp/features/handoff";
export const ARCHITECTURE_REVIEW_PATH = "/api/mcp/read/architecture-review";
export const ARCHITECTURE_REVIEW_TEXT_PATH = "/api/mcp/architecture/review";
export const ARCHITECTURE_CHECK_PATH = "/api/mcp/read/architecture-check";
// Синхронный разбор текста в облаке ждёт AI до 90 с — запас на сеть.
export const ARCHITECTURE_TEXT_TIMEOUT_MS = 100_000;
export const INTENT_TIMEOUT_MS = 2000;
export const INTENT_POLL_MS = 60_000;
// Совпадает с CHANGE_LIMIT облака (packages/core listChanges).
export const CHANGES_PAGE = 100;

// Служебные таблицы кэша — не события: журнал они не меняют, после
// переигрывания схемы создаются заново (это только кэш).
export const INTENT_CACHE_DDL = `
CREATE TABLE IF NOT EXISTS intent_cache (
    intent_task_id        TEXT PRIMARY KEY,
    target_url            TEXT NOT NULL,
    workspace_id          TEXT NOT NULL,
    state_json            TEXT NOT NULL,
    seen_criteria_version INTEGER NOT NULL,
    seen_criteria         TEXT,
    fetched_at            TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS intent_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
`;

export const UNSUPPORTED_NOTICE =
	"облако не поддерживает состояние намерений (старая версия сервера) — проверки намерений выключены до перезапуска";

export const PRIORITY_LABELS = {
	URGENT: "срочно",
	HIGH: "высокий",
	MEDIUM: "средний",
	LOW: "низкий",
	NONE: "без приоритета",
};

export const INTENT_STATE_LABELS = {
	proposed: "предложено",
	taken: "взято",
	in_progress: "в работе",
	reported_unverified: "отчёт не проверен",
	done: "сделано",
	failed: "провалено",
	done_manual: "сделано вручную",
	cancelled: "отменено",
};

const JOURNAL_LABELS = {
	untouched: "не начато",
	in_progress: "в работе",
	reported_unverified: "отчёт не проверен",
	done: "принято",
	failed: "провалено",
};

export const INTERVENTION_LABELS = {
	TAKE: "взято",
	RELEASE: "отпущено в инбокс",
	RETURN_TO_INBOX: "возвращено в инбокс",
	CANCEL: "отменено",
	DONE_MANUAL: "закрыто вручную",
	CLEAR_OVERRIDE: "ручное решение снято",
	CRITERIA_CHANGED: "критерии изменены",
	ASSIGNEE_CHANGED: "исполнитель изменён",
	PRIORITY_CHANGED: "приоритет изменён",
};

// ============ время и критерии ============

// События журнала пишут время SQLite «YYYY-MM-DD HH:MM:SS» в UTC.
export function parseJournalAt(value) {
	if (!value) return null;
	const text = String(value);
	const date = new Date(text.includes("T") ? text : `${text.replace(" ", "T")}Z`);
	return Number.isNaN(date.getTime()) ? null : date;
}

// Вывод в UTC: у агента и у человека в облаке могут быть разные пояса.
export function formatWhen(value) {
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) return "время неизвестно";
	return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function criteriaLines(text) {
	return String(text ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

export function pluralCriteria(count) {
	if (count === 0) return "без критериев";
	const mod10 = count % 10;
	const mod100 = count % 100;
	const word =
		mod10 === 1 && mod100 !== 11
			? "критерий"
			: mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
				? "критерия"
				: "критериев";
	return `${count} ${word}`;
}

export function diffCriteria(previous, next) {
	const before = criteriaLines(previous);
	const after = criteriaLines(next);
	const lines = [
		...before.filter((line) => !after.includes(line)).map((line) => `  − ${line}`),
		...after.filter((line) => !before.includes(line)).map((line) => `  + ${line}`),
	];
	return lines.length > 0
		? lines.join("\n")
		: "  (набор строк тот же, изменился порядок или пробелы)";
}

function personName(person, fallback) {
	return person?.name?.trim() || fallback;
}

// «Лид, 2026-09-14 10:05 UTC: «комментарий»» — для ручного решения и вмешательства.
function byLine(entry) {
	const when = entry?.at ? `, ${formatWhen(entry.at)}` : "";
	const note = entry?.note ? `: «${entry.note}»` : "";
	return `${personName(entry?.by, "человек")}${when}${note}`;
}

const priorityLabel = (value) => PRIORITY_LABELS[value] ?? value;

const REOPEN_CLOCK_SLACK_MS = 5 * 60 * 1000;

function reopenedAfterAttempt({ view, seenReopenedAt, localCreatedAt }) {
	if (seenReopenedAt !== null && seenReopenedAt !== undefined) {
		return (view.reopenedAt ?? "") !== seenReopenedAt;
	}
	const reopenedAt = view.reopenedAt ? new Date(view.reopenedAt) : null;
	return (
		reopenedAt !== null &&
		localCreatedAt !== null &&
		reopenedAt.getTime() > localCreatedAt.getTime() + REOPEN_CLOCK_SLACK_MS
	);
}

function gateExitHint(localStatus, { draftContinuation, markFailedReason }) {
	if (localStatus === "DRAFT") {
		return `Не делегируй эту задачу: черновик остаётся в журнале как история. ${draftContinuation} Или закрой черновик drop_task с причиной.`;
	}
	return `Закрой попытку: mark_failed { task_id, reason: "${markFailedReason}" }.`;
}

// ============ решение перед записью события ============

export function decideIntentGate({
	act,
	view,
	seen = null,
	seenReopenedAt = null,
	localStatus = null,
	localCreatedAt = null,
}) {
	const notices = [];
	const name = `«${view.title}» (${view.id})`;

	if (view.override?.kind === "CANCELLED") {
		return {
			block: `намерение ${name} отменено в облаке — ${byLine(view.override)}. ${gateExitHint(localStatus, { draftContinuation: "Работа по намерению не нужна.", markFailedReason: "отменено человеком: <причина>" })}`,
			notices,
		};
	}
	if (view.override?.kind === "DONE_MANUAL") {
		return {
			block: `намерение ${name} закрыто человеком вручную — ${byLine(view.override)}. ${gateExitHint(localStatus, { draftContinuation: "Работа по намерению не нужна.", markFailedReason: "закрыто человеком вручную: <причина>" })}`,
			notices,
		};
	}

	if (act === "draft") {
		if (view.intentState !== "TAKEN" || !view.isMine) {
			const holder =
				view.intentState === "TAKEN" && view.takenBy
					? ` (взял ${personName(view.takenBy, "другой участник")})`
					: "";
			return {
				block: `намерение ${name} не взято тобой${holder} — сначала take { task_id: "${view.id}" }.`,
				notices,
			};
		}
	} else {
		const returnedAfter = reopenedAfterAttempt({ view, seenReopenedAt, localCreatedAt });
		if (
			!view.isMine &&
			view.intentState === "PROPOSED" &&
			!view.takenBy &&
			!returnedAfter &&
			!view.reopenedAt
		) {
			return {
				block: `намерение ${name} не взято — сначала take { task_id: "${view.id}" }, затем повтори.`,
				notices,
			};
		}
		if (!view.isMine || returnedAfter) {
			const why =
				!view.isMine && view.intentState === "TAKEN" && view.takenBy
					? `его взял ${personName(view.takenBy, "другой участник")}`
					: "возвращено в инбокс";
			const last = view.lastIntervention ? ` — ${byLine(view.lastIntervention)}` : "";
			return {
				block: `намерение ${name} больше не твоё: ${why}${last}. ${gateExitHint(localStatus, { draftContinuation: `Если намерение снова твоё — заведи новую задачу: take { task_id: "${view.id}" } → draft_task с другим slug.`, markFailedReason: "намерение забрано: <причина>" })}`,
				notices,
			};
		}
	}

	if (seen && view.criteriaVersion > seen.criteriaVersion) {
		const change = `критерии приёмки ${name} изменились (версия ${seen.criteriaVersion} → ${view.criteriaVersion}):\n${diffCriteria(seen.criteria, view.acceptanceCriteria)}`;
		if (act === "accept") {
			return {
				block: `${change}\nСверься с новыми критериями: intent_status { task_id: "${view.id}" } — после этого accept пройдёт.`,
				notices,
			};
		}
		notices.push(change);
	}

	if (seen?.priority && view.priority && view.priority !== seen.priority) {
		notices.push(
			`приоритет ${name}: ${priorityLabel(seen.priority)} → ${priorityLabel(view.priority)}`,
		);
	}

	return { block: null, notices };
}

// ============ тексты ============

export function formatInboxItem(item, projects) {
	const priority =
		item.priority && item.priority !== "NONE" ? ` [${priorityLabel(item.priority)}]` : "";
	const owner = item.isMine ? "моя" : "свободная";
	const criteria = pluralCriteria(criteriaLines(item.acceptanceCriteria).length);
	const project = projects.length === 0 ? "не привязан (sync_scope)" : projects.join(" | ");
	return (
		`- ${item.id}${priority} ${item.title} — ${owner} · ${criteria}\n` +
		`  фича: ${item.feature?.title ?? "без фичи"} · пространство: ${item.workspace?.slug ?? "?"} · проект журнала: ${project}`
	);
}

export function formatTakeContext({ alreadyTaken, context }, projects) {
	const feature = context.feature;
	const slug = context.workspace?.slug ?? "?";
	const criteria = criteriaLines(context.acceptanceCriteria);
	const projectLine =
		projects.length === 1
			? `Проект журнала: ${projects[0]} (привязан к пространству ${slug})`
			: projects.length > 1
				? `Проекты журнала этого пространства: ${projects.join(", ")} — выбери подходящий`
				: `Проект журнала не привязан к пространству ${slug}: sync_scope { workspace: "${slug}", projects: ["<проект>"] }`;
	const draftProject = projects.length === 1 ? `project: "${projects[0]}", ` : "project, ";
	return [
		alreadyTaken
			? "Намерение уже было забрано ранее — повторная выдача контекста (take идемпотентен)."
			: "Намерение забрано из инбокса.",
		"",
		`intent_task_id: ${context.id}`,
		`Пространство: ${slug}`,
		...(context.priority && context.priority !== "NONE"
			? [`Приоритет: ${priorityLabel(context.priority)}`]
			: []),
		...(context.assignee ? [`Исполнитель: ${personName(context.assignee, "?")}`] : []),
		projectLine,
		"",
		...(feature
			? [
					`## Контекст фичи: ${feature.title}`,
					feature.description ?? "(описание фичи отсутствует)",
					...(feature.clarifications ? ["", `Уточнения: ${feature.clarifications}`] : []),
				]
			: ["Фича не привязана."]),
		"",
		`## Намерение: ${context.title}`,
		context.description ?? "(описания нет — уточни постановку сам)",
		"",
		criteria.length > 0
			? `## Критерии приёмки (версия ${context.criteriaVersion ?? 1})`
			: "## Критерии приёмки",
		...(criteria.length > 0
			? criteria
			: ["(критериев нет — сформулируй проверяемые сам и вынеси их в task_text)"]),
		"",
		`Рекомендованный slug: ${context.recommendedSlug}`,
		"",
		`Дальше: search_precedents по теме → draft_task с intent_task_id: "${context.id}" (${draftProject}slug, title, полный task_text по правилам журнала; критерии приёмки — дословно в task_text) → delegate → обычный цикл. evidence при accept ссылается на критерии.`,
	].join("\n");
}

// Причины облака, когда задачу или её фичу человек удалил (спека delete-features-tasks §6).
const DELETED_REASONS = {
	task_deleted: "задача удалена",
	feature_deleted: "фича удалена",
};

export function isDeletedReason(reason) {
	return Object.hasOwn(DELETED_REASONS, reason);
}

export function deletedReasonText(reason) {
	return DELETED_REASONS[reason] ?? String(reason);
}

export function formatTakeRejection(taskId, body) {
	const name = body?.intent?.title ? `«${body.intent.title}»` : taskId;
	switch (body?.reason) {
		case "assigned_to_other":
			return `не взято: намерение ${name} назначено на ${personName(body.by, "другого участника")}`;
		case "taken_by_other":
			return `не взято: намерение ${name} уже взял ${personName(body.by, "другой участник")}${body.at ? ` (${formatWhen(body.at)})` : ""}`;
		case "overridden":
			return `не взято: намерение ${name} ${body.override === "DONE_MANUAL" ? "закрыто вручную" : "отменено"} — ${byLine(body)}`;
		case "feature_not_in_progress":
			return `не взято: фича намерения ${name} не в работе (статус ${body.featureStatus})`;
		case "task_deleted":
		case "feature_deleted":
			return `не взято: ${deletedReasonText(body.reason)} — намерение ${name} больше недоступно`;
		default:
			return `не взято: намерение ${name} — ${body?.reason ?? "облако отказало"}`;
	}
}

export function formatReleaseRejection(taskId, result) {
	if (result?.kind === "forbidden") {
		return "не отпущено: намерение из пространства, где ты не участник";
	}
	const reason = result?.body?.reason;
	switch (reason) {
		case "not_taken_by_you":
		case "taken_by_other":
			return `не отпущено: намерение ${taskId} взято не тобой`;
		case "overridden":
			return `не отпущено: намерение ${taskId} закрыто человеком (отменено или сделано вручную) — отпускать нечего`;
		case "already_in_state":
			return `не отпущено: намерение ${taskId} уже в инбоксе`;
		case "conflict":
			return `не отпущено: намерение ${taskId} облако не успело применить (одновременное изменение) — повтори`;
		case "task_deleted":
		case "feature_deleted":
			return `не отпущено: ${deletedReasonText(reason)} — намерение ${taskId} больше недоступно`;
		default:
			return `не отпущено: ${reason ?? "облако отказало"}`;
	}
}

// intent_status по удалённому намерению: облако ответило отказом с причиной, состояния нет.
export function formatIntentDeleted(intentTaskId, reason) {
	return `намерение ${intentTaskId}: ${deletedReasonText(reason)} — состояние недоступно, брать и списывать время нельзя`;
}

export function formatIntentStatus(view, { seen = null, cachedAt = null } = {}) {
	const lines = [];
	if (cachedAt) lines.push(`(облако недоступно — по кэшу на ${formatWhen(cachedAt)})`);
	lines.push(`Намерение «${view.title}» (${view.id})`);
	const journal = view.derived?.journal
		? ` · журнал: ${JOURNAL_LABELS[view.derived.journal] ?? view.derived.journal}`
		: "";
	lines.push(
		`Состояние: ${INTENT_STATE_LABELS[view.derived?.state] ?? view.derived?.state ?? "?"}${journal}`,
	);
	if (view.override) {
		lines.push(
			`Ручное решение: ${view.override.kind === "DONE_MANUAL" ? "сделано вручную" : "отменено"} — ${byLine(view.override)}`,
		);
	}
	lines.push(
		`Пространство: ${view.workspace?.slug ?? "?"} · фича: ${view.feature?.title ?? "без фичи"}`,
	);
	const taker = view.takenBy
		? `${personName(view.takenBy, "?")}${view.isMine ? " (это ты)" : ""}`
		: "никто";
	lines.push(`Исполнитель: ${personName(view.assignee, "не назначен")} · взял: ${taker}`);
	lines.push(`Приоритет: ${priorityLabel(view.priority)}`);
	const criteria = criteriaLines(view.acceptanceCriteria);
	lines.push(`Критерии приёмки (версия ${view.criteriaVersion}):`);
	lines.push(...(criteria.length > 0 ? criteria : ["(критериев нет)"]));
	if (seen && view.criteriaVersion > seen.criteriaVersion) {
		lines.push(
			`Изменения с прошлого просмотра (версия ${seen.criteriaVersion} → ${view.criteriaVersion}):`,
			diffCriteria(seen.criteria, view.acceptanceCriteria),
		);
	}
	if (view.lastIntervention) {
		lines.push(
			`Последнее вмешательство: ${INTERVENTION_LABELS[view.lastIntervention.kind] ?? view.lastIntervention.kind} — ${byLine(view.lastIntervention)}`,
		);
	}
	return lines.join("\n");
}

const OWNERSHIP_LOST = "намерение больше не твоё";

export function describeIntentChange(view, previous) {
	if (previous && previous.intentUpdatedAt === view.intentUpdatedAt) return null;
	const parts = [];
	if (view.lastIntervention) {
		parts.push(
			`${INTERVENTION_LABELS[view.lastIntervention.kind] ?? view.lastIntervention.kind} — ${byLine(view.lastIntervention)}`,
		);
	}
	if (previous?.isMine && !view.isMine) parts.push(OWNERSHIP_LOST);
	if (previous && view.criteriaVersion > previous.criteriaVersion) {
		parts.push(
			`критерии изменились (версия ${view.criteriaVersion}) — intent_status покажет разницу`,
		);
	}
	if (previous && previous.priority !== view.priority) {
		parts.push(`приоритет: ${priorityLabel(previous.priority)} → ${priorityLabel(view.priority)}`);
	}
	if (parts.length === 0) return null;
	return `«${view.title}» (${view.id}): ${parts.join("; ")}`;
}

export function formatSyncWarning(warning, journalTaskId) {
	if (warning?.code !== "intent_not_found") {
		return `синк: предупреждение облака ${JSON.stringify(warning)}`;
	}
	const task = journalTaskId ?? `seq ${warning.seq}`;
	const where = warning.workspace ? `в пространстве ${warning.workspace}` : "в облаке";
	return `синк: задача ${task} ссылается на намерение ${warning.intentTaskId}, которого нет ${where} — связь с доской не создана; проверь проект задачи и sync_scope`;
}

export function formatNotices(lines) {
	return `Изменения по твоим намерениям:\n${lines.map((line) => `- ${line}`).join("\n")}`;
}

// ============ URL API намерений ============

export function intentUrlFromBase(base, intentId) {
	return `${normalizeBaseUrl(base)}${INTENTS_PATH}/${encodeURIComponent(intentId)}`;
}

export function intentReleaseUrlFromBase(base, intentId) {
	return `${intentUrlFromBase(base, intentId)}/release`;
}

export function intentChangesUrlFromBase(base, since, cursor) {
	const url = new URL(`${normalizeBaseUrl(base)}${INTENTS_PATH}/changes`);
	url.searchParams.set("since", since);
	if (cursor) url.searchParams.set("cursor", cursor);
	return url.toString();
}

export function intentsUrlFromBase(base) {
	return `${normalizeBaseUrl(base)}${INTENTS_PATH}`;
}

export function workLogsUrlFromBase(base) {
	return `${normalizeBaseUrl(base)}${WORK_LOGS_PATH}`;
}

export function featureQuestionsUrlFromBase(base, { workspaceId, project, slug }) {
	const url = new URL(`${normalizeBaseUrl(base)}${FEATURE_QUESTIONS_PATH}`);
	url.searchParams.set("workspaceId", workspaceId);
	url.searchParams.set("project", project);
	url.searchParams.set("slug", slug);
	return url.toString();
}

export function systemMapUrlFromBase(base, { workspaceId, project, element, level, query }) {
	const url = new URL(`${normalizeBaseUrl(base)}${SYSTEM_MAP_PATH}`);
	url.searchParams.set("project", project);
	url.searchParams.set("workspaceId", workspaceId);
	if (element) url.searchParams.set("element", element);
	if (level) url.searchParams.set("level", level);
	if (query) url.searchParams.set("query", query);
	return url.toString();
}

export function architectureReviewUrlFromBase(base, { workspaceId, project, slug }) {
	const url = new URL(`${normalizeBaseUrl(base)}${ARCHITECTURE_REVIEW_PATH}`);
	url.searchParams.set("project", project);
	url.searchParams.set("workspaceId", workspaceId);
	url.searchParams.set("slug", slug);
	return url.toString();
}

export function architectureCheckUrlFromBase(base, { workspaceId, project, taskId }) {
	const url = new URL(`${normalizeBaseUrl(base)}${ARCHITECTURE_CHECK_PATH}`);
	url.searchParams.set("project", project);
	url.searchParams.set("workspaceId", workspaceId);
	url.searchParams.set("task_id", taskId);
	return url.toString();
}

export function architectureReviewTextUrlFromBase(base) {
	return `${normalizeBaseUrl(base)}${ARCHITECTURE_REVIEW_TEXT_PATH}`;
}

export function featureQuestionAnswerUrlFromBase(base) {
	return `${normalizeBaseUrl(base)}${FEATURE_QUESTION_ANSWER_PATH}`;
}

export function featureHandoffUrlFromBase(base) {
	return `${normalizeBaseUrl(base)}${FEATURE_HANDOFF_PATH}`;
}

// ============ клиент API намерений ============

function authHeaders(target, extra = {}) {
	return { authorization: `Bearer ${target.token}`, "cache-control": "no-store", ...extra };
}

async function readJson(res) {
	try {
		return await res.json();
	} catch {
		return null;
	}
}

function networkError(err) {
	return err?.cause?.code ?? err?.message ?? String(err);
}

// 404 с телом роута — намерения нет; любой другой 404 — маршрута нет вовсе.
function notFoundKind(body) {
	return body?.error === "Intent not found" ? { kind: "not_found" } : { kind: "unsupported" };
}

export async function fetchIntent({ target, intentTaskId, timeoutMs = INTENT_TIMEOUT_MS }) {
	let res;
	try {
		res = await fetch(intentUrlFromBase(target.url, intentTaskId), {
			headers: authHeaders(target),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		return { kind: "unavailable", error: networkError(err) };
	}
	const body = await readJson(res);
	if (res.ok && body && typeof body.id === "string") return { kind: "ok", view: body };
	if (res.status === 409 && isDeletedReason(body?.reason)) {
		return { kind: "deleted", reason: body.reason, view: body.intent ?? null };
	}
	if (res.status === 404) return notFoundKind(body);
	if (res.status === 403) return { kind: "forbidden" };
	return { kind: "unavailable", error: `HTTP ${res.status}` };
}

export async function fetchIntentChanges({ target, since, cursor, timeoutMs = INTENT_TIMEOUT_MS }) {
	let res;
	try {
		res = await fetch(intentChangesUrlFromBase(target.url, since, cursor), {
			headers: authHeaders(target),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		return { kind: "unavailable", error: networkError(err) };
	}
	const body = await readJson(res);
	if (res.ok && Array.isArray(body?.items)) {
		const { items, serverTime, nextCursor } = body;
		if (
			nextCursor != null &&
			(typeof nextCursor !== "string" || !nextCursor || nextCursor === cursor)
		) {
			return { kind: "unavailable", error: "Invalid changes cursor" };
		}
		return { kind: "ok", items, serverTime, nextCursor };
	}
	if (res.status === 400 && cursor) return { kind: "invalid_cursor" };
	if (res.status === 404) return { kind: "unsupported" };
	return { kind: "unavailable", error: `HTTP ${res.status}` };
}

export async function postIntentRelease({
	target,
	intentTaskId,
	note = null,
	timeoutMs = INTENT_TIMEOUT_MS,
}) {
	let res;
	try {
		res = await fetch(intentReleaseUrlFromBase(target.url, intentTaskId), {
			method: "POST",
			headers: authHeaders(target, { "content-type": "application/json" }),
			body: JSON.stringify({ note }),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		return { kind: "unavailable", error: networkError(err) };
	}
	const body = await readJson(res);
	if (res.ok) return { kind: "ok", body };
	if (res.status === 409) return { kind: "rejected", body };
	if (res.status === 404) return notFoundKind(body);
	if (res.status === 403) return { kind: "forbidden" };
	return { kind: "unavailable", error: `HTTP ${res.status}` };
}

// publish_intent (спека 2026-09-25 §3–4): 404 с телом роута — нет намерения
// intentTaskId; любой другой 404 — старое облако без маршрута.
export async function postIntentPublish({ target, body, timeoutMs = INTENT_TIMEOUT_MS }) {
	let res;
	try {
		res = await fetch(intentsUrlFromBase(target.url), {
			method: "POST",
			headers: authHeaders(target, { "content-type": "application/json" }),
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		return { kind: "unavailable", error: networkError(err) };
	}
	const payload = await readJson(res);
	if (res.ok && typeof payload?.intentId === "string") return { kind: "ok", body: payload };
	if (res.status === 409) return { kind: "rejected", body: payload };
	if (res.status === 404) return notFoundKind(payload);
	if (res.status === 403) return { kind: "forbidden" };
	if (res.status === 400)
		return { kind: "invalid", issues: Array.isArray(payload?.issues) ? payload.issues : [] };
	return { kind: "unavailable", error: `HTTP ${res.status}` };
}

// Вопросы AI-продакта по фиче (спека 2026-10-20 feature-questions §4). 404 с
// error «Feature not found» — фичи с ключом (project, slug) нет; любой другой
// 404 — старое облако без маршрута. 403 может содержать причину отказа в доступе.
// 409 — отказ с reason (вопрос снят / чужой).
const FEATURE_NOT_FOUND = "Feature not found";

function classifyFeatureQuestionsResponse(res, payload, isOk) {
	if (res.ok && isOk(payload)) return { kind: "ok", body: payload };
	if (res.status === 409) return { kind: "rejected", reason: payload?.reason ?? null };
	if (res.status === 404) {
		return payload?.error === FEATURE_NOT_FOUND
			? { kind: "not_found", reason: typeof payload?.reason === "string" ? payload.reason : null }
			: { kind: "unsupported" };
	}
	if (res.status === 403) {
		return {
			kind: "forbidden",
			reason: typeof payload?.reason === "string" ? payload.reason : null,
		};
	}
	if (res.status === 400)
		return { kind: "invalid", issues: Array.isArray(payload?.issues) ? payload.issues : [] };
	return { kind: "unavailable", error: `HTTP ${res.status}` };
}

export async function getFeatureQuestions({
	target,
	workspaceId,
	project,
	slug,
	timeoutMs = INTENT_TIMEOUT_MS,
}) {
	let res;
	try {
		res = await fetch(featureQuestionsUrlFromBase(target.url, { workspaceId, project, slug }), {
			headers: authHeaders(target),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		return { kind: "unavailable", error: networkError(err) };
	}
	const payload = await readJson(res);
	return classifyFeatureQuestionsResponse(res, payload, (body) => Array.isArray(body?.questions));
}

// Карта системы (спека system-map §6): { text } от GET read/system-map. 404 с телом роута
// {error:"not found"} — проект или пространство недоступны; любой другой 404 — маршрута нет.
export async function getSystemMap({
	target,
	workspaceId,
	project,
	element,
	level,
	query,
	timeoutMs = INTENT_TIMEOUT_MS,
}) {
	let res;
	try {
		res = await fetch(
			systemMapUrlFromBase(target.url, { workspaceId, project, element, level, query }),
			{ headers: authHeaders(target), signal: AbortSignal.timeout(timeoutMs) },
		);
	} catch (err) {
		return { kind: "unavailable", error: networkError(err) };
	}
	const payload = await readJson(res);
	if (res.ok && typeof payload?.text === "string") return { kind: "ok", text: payload.text };
	if (res.status === 404) {
		return payload?.error === "not found" ? { kind: "not_found" } : { kind: "unsupported" };
	}
	if (res.status === 409) {
		return {
			kind: "ambiguous",
			workspaces: Array.isArray(payload?.workspaces) ? payload.workspaces : [],
		};
	}
	if (res.status === 403) return { kind: "forbidden" };
	if (res.status === 400) return { kind: "invalid", error: payload?.error ?? "неверный запрос" };
	return { kind: "unavailable", error: `HTTP ${res.status}` };
}

// Инструменты архитектора (спека ai-architect §4.4, §5): ответ { status, text } — status ok | queued |
// no_map | unavailable приходит с 200 и несёт готовый текст для агента. 404 с телом роута
// {error:"not found"} — проект недоступен, {error:"Feature not found"|"Task not found", reason} —
// нет фичи или задачи; любой другой 404 — маршрута нет (старое облако).
const ARCHITECTURE_ENTITY_NOT_FOUND = ["Feature not found", "Task not found"];

async function classifyArchitectureResponse(res) {
	const payload = await readJson(res);
	if (res.ok && typeof payload?.text === "string") {
		return { kind: "ok", status: payload.status ?? "ok", text: payload.text };
	}
	if (res.status === 404) {
		if (payload?.error === "not found") return { kind: "no_project" };
		if (ARCHITECTURE_ENTITY_NOT_FOUND.includes(payload?.error)) {
			return {
				kind: "not_found",
				reason: typeof payload?.reason === "string" ? payload.reason : null,
			};
		}
		return { kind: "unsupported" };
	}
	if (res.status === 409) {
		return {
			kind: "ambiguous",
			workspaces: Array.isArray(payload?.workspaces) ? payload.workspaces : [],
		};
	}
	if (res.status === 403) return { kind: "forbidden" };
	if (res.status === 400) return { kind: "invalid", error: payload?.error ?? "неверный запрос" };
	return { kind: "unavailable", error: `HTTP ${res.status}` };
}

async function fetchArchitecture(url, init, timeoutMs) {
	let res;
	try {
		res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
	} catch (err) {
		return { kind: "unavailable", error: networkError(err) };
	}
	return classifyArchitectureResponse(res);
}

export function getArchitectureReview({
	target,
	workspaceId,
	project,
	slug,
	timeoutMs = INTENT_TIMEOUT_MS,
}) {
	return fetchArchitecture(
		architectureReviewUrlFromBase(target.url, { workspaceId, project, slug }),
		{ headers: authHeaders(target) },
		timeoutMs,
	);
}

export function postArchitectureReview({
	target,
	workspaceId,
	project,
	text,
	title,
	timeoutMs = ARCHITECTURE_TEXT_TIMEOUT_MS,
}) {
	return fetchArchitecture(
		architectureReviewTextUrlFromBase(target.url),
		{
			method: "POST",
			headers: authHeaders(target, { "content-type": "application/json" }),
			body: JSON.stringify({ workspaceId, project, text, ...(title ? { title } : {}) }),
		},
		timeoutMs,
	);
}

export function getArchitectureCheck({
	target,
	workspaceId,
	project,
	taskId,
	timeoutMs = INTENT_TIMEOUT_MS,
}) {
	return fetchArchitecture(
		architectureCheckUrlFromBase(target.url, { workspaceId, project, taskId }),
		{ headers: authHeaders(target) },
		timeoutMs,
	);
}

export async function postFeatureQuestionAnswer({ target, body, timeoutMs = INTENT_TIMEOUT_MS }) {
	let res;
	try {
		res = await fetch(featureQuestionAnswerUrlFromBase(target.url), {
			method: "POST",
			headers: authHeaders(target, { "content-type": "application/json" }),
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		return { kind: "unavailable", error: networkError(err) };
	}
	const payload = await readJson(res);
	return classifyFeatureQuestionsResponse(
		res,
		payload,
		(data) => typeof data?.question === "object" && data.question !== null,
	);
}

// Сдача фичи (спека mcp-handoff-feature §2): 200 done | already_done; 409 с outcome
// "blocked" — условия сдачи не выполнены (тело отдаём целиком), другой 409 — отказ.
export async function postFeatureHandoff({ target, body, timeoutMs = INTENT_TIMEOUT_MS }) {
	let res;
	try {
		res = await fetch(featureHandoffUrlFromBase(target.url), {
			method: "POST",
			headers: authHeaders(target, { "content-type": "application/json" }),
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		return { kind: "unavailable", error: networkError(err) };
	}
	const payload = await readJson(res);
	if (res.status === 409 && payload?.outcome === "blocked")
		return { kind: "blocked", body: payload };
	if (res.status === 409) {
		return {
			kind: "rejected",
			reason: payload?.reason ?? payload?.message ?? payload?.error ?? null,
		};
	}
	return classifyFeatureQuestionsResponse(
		res,
		payload,
		(data) => data?.outcome === "done" || data?.outcome === "already_done",
	);
}

export function formatHandoffResult(body) {
	const title = body?.feature?.title ?? "?";
	const url = body?.feature?.url ? ` (${body.feature.url})` : "";
	if (body?.outcome === "already_done") return `Фича уже сдана: ${title} — ничего не записано`;
	const lines = [`Фича сдана: ${title}${url}. Статус DONE. Выпуск регистрирует record_release.`];
	if (body?.warnings) lines.push(`Предупреждения: ${body.warnings}`);
	return lines.join("\n");
}

export function formatHandoffBlocked(body) {
	const lines = [`Фича не сдана: ${body?.message ?? body?.reason ?? "условия сдачи не выполнены"}`];
	const unmet = (body?.handoffChecks ?? []).filter((check) => check?.ok === false);
	if (unmet.length > 0) lines.push(`Не выполнено: ${unmet.map((check) => check.label).join("; ")}`);
	const tasks = body?.blockingTasks ?? [];
	if (tasks.length > 0)
		lines.push(`Мешающие задачи: ${tasks.map((task) => task.title).join("; ")}`);
	return lines.join("\n");
}

const QUESTION_STATUS_RU = { OPEN: "открыт", ANSWERED: "отвечен", WITHDRAWN: "снят" };

export function formatQuestionStatus(status) {
	return QUESTION_STATUS_RU[status] ?? String(status ?? "?").toLowerCase();
}

const SOURCE_NOTE_RU = { MCP: "через MCP", TELEGRAM: "через Telegram" };

// Строка ветки: «автор (через MCP): текст». Уточнение AI-продакта подписано
// «AI-продакт» (его автор в данных — пользователь, запустивший оценку).
export function formatThreadMessage(message) {
	const body = String(message?.body ?? "");
	if (message?.source === "AI_PRODUCT") return `AI-продакт: ${body}`;
	const author = message?.author || "?";
	const note = SOURCE_NOTE_RU[message?.source];
	return note ? `${author} (${note}): ${body}` : `${author}: ${body}`;
}

const QUESTION_ROLE_RU = { ARCHITECT: "архитектор", PRODUCT: "продакт" };

export function formatFeatureQuestions({ project, slug }, body) {
	const title = body?.feature?.title ? ` «${body.feature.title}»` : "";
	const link = body?.feature?.url ? ` — ${body.feature.url}` : "";
	const head = `Фича ${project}/${slug}${title}${link}`;
	const questions = body?.questions ?? [];
	if (questions.length === 0) return `${head}\nУ фичи нет вопросов AI-продакта и архитектора`;
	const blocks = questions.map((q) => {
		const role = QUESTION_ROLE_RU[q.role];
		const lines = [
			`Вопрос ${q.id} — ${formatQuestionStatus(q.status)}${role ? `, ${role}` : ""}`,
			q.text,
		];
		if (q.url) lines.push(`ссылка: ${q.url}`);
		const thread = q.thread ?? [];
		if (thread.length > 0) {
			lines.push("ветка:");
			for (const message of thread) lines.push(`- ${formatThreadMessage(message)}`);
		}
		return lines.join("\n");
	});
	return `${head}\nВопросов: ${questions.length}\n\n${blocks.join("\n\n")}`;
}

export function formatAnswerResult(questionId, question) {
	return `Ответ записан в ветку вопроса ${question?.id ?? questionId}, статус: ${formatQuestionStatus(question?.status ?? "ANSWERED")}`;
}

// log_time (спека time-tracking Р11–Р12): списание времени в облаке. 404 с
// текстом задачи — задачи нет в этой цели; любой другой 404 — старое облако
// без маршрута; 409 с task_deleted / feature_deleted — задача или фича удалена.
// Локальная SQLite не участвует.
export async function postWorkLog({ target, body, timeoutMs = INTENT_TIMEOUT_MS }) {
	let res;
	try {
		res = await fetch(workLogsUrlFromBase(target.url), {
			method: "POST",
			headers: authHeaders(target, { "content-type": "application/json" }),
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		return { kind: "unavailable", error: networkError(err) };
	}
	const payload = await readJson(res);
	if (res.status === 201 && payload && typeof payload.id === "string") {
		return { kind: "ok", body: payload };
	}
	if (res.status === 404) {
		return payload?.error === WORK_LOG_TASK_NOT_FOUND
			? { kind: "not_found" }
			: { kind: "unsupported" };
	}
	if (res.status === 403) return { kind: "forbidden" };
	if (res.status === 409 && isDeletedReason(payload?.reason)) {
		return { kind: "deleted", reason: payload.reason };
	}
	if (res.status === 400) {
		return { kind: "invalid", error: typeof payload?.error === "string" ? payload.error : null };
	}
	return { kind: "unavailable", error: `HTTP ${res.status}` };
}

const WORK_LOG_TASK_NOT_FOUND = "Задача не найдена";

// 90 → «1 ч 30 мин», 45 → «45 мин», 120 → «2 ч» (как formatWorkMinutes в core).
export function formatWorkMinutes(minutes) {
	const total = Math.max(0, Math.round(minutes));
	const h = Math.floor(total / 60);
	const m = total % 60;
	if (h === 0) return `${m} мин`;
	if (m === 0) return `${h} ч`;
	return `${h} ч ${m} мин`;
}

// 210 → «3,5 ч», 120 → «2 ч»: одна цифра после запятой, без «,0» (как formatWorkHours в core).
export function formatWorkHours(minutes) {
	const tenths = Math.round((Math.max(0, minutes) / 60) * 10);
	const whole = Math.floor(tenths / 10);
	const frac = tenths % 10;
	return frac === 0 ? `${whole} ч` : `${whole},${frac} ч`;
}

export function formatWorkLogResult(body) {
	return `Списано ${formatWorkMinutes(body.minutes)} на задачу ${body.taskTitle} (${body.date}). Факт задачи: ${formatWorkHours(body.totalMinutes)}`;
}

export function formatPublishResult(body) {
	return `намерение ${body.intentId} (${body.outcome}), фича ${body.featureId}, критерии v${body.criteriaVersion}\nдальше: /feature → take ${body.intentId}`;
}

export function formatPublishRejection({ project, slug }, body) {
	const intent = body?.intent?.id
		? `${body.intent.id}${body.intent.title ? ` («${body.intent.title}»)` : ""}`
		: "?";
	switch (body?.reason) {
		case "key_taken":
			return `ключ ${project}/${slug} уже занят другим намерением ${intent} — привязка не сделана`;
		case "closed_manually":
			return `карточку ${intent} закрыли вручную в облаке — новую не создаю`;
		case "task_deleted":
		case "feature_deleted":
			return `${deletedReasonText(body.reason)}: намерение ${intent} в облаке удалено — публикация не сделана`;
		default:
			return `облако отказало: ${body?.reason ?? "без причины"}`;
	}
}

// ============ кэш намерений ============

export function readIntentCache(db, intentTaskId) {
	const row = db.prepare("SELECT * FROM intent_cache WHERE intent_task_id = ?").get(intentTaskId);
	if (!row) return null;
	let view = null;
	try {
		view = JSON.parse(row.state_json);
	} catch {
		view = null;
	}
	return { ...row, target_url: changeCloudUrl(row.target_url), view };
}

// Последнее известное состояние пишется всегда; «увиденные» критерии — только
// когда агент их действительно увидел (take, intent_status). Вставка без
// markSeen: версия 0, критерии не сверены на этой машине.
export function writeIntentView(
	db,
	{ target, targetUrl = target.url, view, markSeen, now = new Date() },
) {
	if (target) rememberChangeView(db, target, view);
	const seenColumns = markSeen
		? ", seen_criteria_version = excluded.seen_criteria_version, seen_criteria = excluded.seen_criteria"
		: "";
	db.prepare(
		`INSERT INTO intent_cache(intent_task_id, target_url, workspace_id, state_json, seen_criteria_version, seen_criteria, fetched_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(intent_task_id) DO UPDATE SET
		   target_url = excluded.target_url,
		   workspace_id = excluded.workspace_id,
		   state_json = excluded.state_json,
		   fetched_at = excluded.fetched_at${seenColumns}`,
	).run(
		view.id,
		changeCloudUrl(targetUrl),
		view.workspace?.id ?? "",
		JSON.stringify(view),
		markSeen ? (view.criteriaVersion ?? 1) : 0,
		markSeen ? (view.acceptanceCriteria ?? null) : null,
		now.toISOString(),
	);
}

export function seenOf(cached) {
	if (!cached) return null;
	return {
		criteriaVersion: cached.seen_criteria_version,
		criteria: cached.seen_criteria,
		priority: cached.view?.priority ?? null,
	};
}

export function readIntentMeta(db, key) {
	return db.prepare("SELECT value FROM intent_meta WHERE key = ?").get(key)?.value ?? null;
}

export function writeIntentMeta(db, key, value) {
	db.prepare(
		"INSERT INTO intent_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
	).run(key, value);
}

// Как у сетевого запроса, в адрес входит и путь прокси. Повреждённый
// старый конфиг не должен мешать запуску журнала и работе остальных целей.
export function changeCloudUrl(url) {
	try {
		return normalizeBaseUrl(url);
	} catch {
		return url;
	}
}

// Форматы прежних ключей в intent_meta. После адреса может быть
// отпечаток токена и/или id намерения. Их всегда сохраняем без изменений.
function canonicalChangeKey(key) {
	const match =
		/^(changes_since:)(.+)$/.exec(key) ??
		/^(changes_feed:)(.+)(:[a-f0-9]{64}(?::notices|:view:.+)?)$/.exec(key) ??
		/^(changes_legacy:)(.+)(:[^:]+)$/.exec(key);
	if (!match) return key;
	const [, prefix, url, suffix = ""] = match;
	return prefix + changeCloudUrl(url) + suffix;
}

function mergeChangeMeta(key, current, old) {
	if (current === null || current === old) return old;
	if (key.startsWith("changes_since:"))
		return Date.parse(current) < Date.parse(old) ? current : old;
	const a = JSON.parse(current);
	const b = JSON.parse(old);
	if (Array.isArray(a) && Array.isArray(b)) return JSON.stringify([...new Set([...a, ...b])]);
	if (!a?.since || !b?.since) {
		return !a || Date.parse(b?.intentUpdatedAt) > Date.parse(a.intentUpdatedAt) ? old : current;
	}
	// Несовпадающие позиции непрозрачны. Безопаснее перечитать общее
	// окно с ранней даты, чем потерять хвост одной из страниц.
	return JSON.stringify({
		since: Date.parse(a.since) < Date.parse(b.since) ? a.since : b.since,
		cursor: null,
	});
}

export function normalizeChangeKeys(db) {
	const aliases = [];
	for (const { key } of db
		.prepare("SELECT key FROM intent_meta WHERE key GLOB 'changes_*'")
		.iterate()) {
		const canonical = canonicalChangeKey(key);
		if (canonical !== key) aliases.push([key, canonical]);
	}
	if (!aliases.length) return;
	db.exec("BEGIN IMMEDIATE");
	try {
		for (const [old, key] of aliases) {
			const row = db.prepare("DELETE FROM intent_meta WHERE key = ? RETURNING value").get(old);
			if (row) writeIntentMeta(db, key, mergeChangeMeta(key, readIntentMeta(db, key), row.value));
		}
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

// Один адрес может использоваться с разными личными токенами.
export function changeFeedKey(target) {
	const digest = createHash("sha256").update(target.token).digest("hex");
	return `changes_feed:${changeCloudUrl(target.url)}:${digest}`;
}

// Общий кэш по id нужен журналу для автономной работы. Для опроса
// isMine зависит от личного токена даже при одном адресе и времени.
function changeSnapshot(view) {
	if (!view) return null;
	const { intentUpdatedAt, isMine, criteriaVersion, priority } = view;
	return { intentUpdatedAt, isMine, criteriaVersion, priority };
}

function legacyViewKey(url, id) {
	return `changes_legacy:${changeCloudUrl(url)}:${id}`;
}

function rememberChangeView(db, target, view) {
	// До первого обновления сохраняем исходное состояние старого клиента
	// один раз. Вторая цель не должна получить в качестве базы ответ первой.
	const legacy = legacyViewKey(target.url, view.id);
	if (readIntentMeta(db, legacy) === null) {
		const cached = readIntentCache(db, view.id);
		const original =
			cached?.target_url === changeCloudUrl(target.url) ? changeSnapshot(cached.view) : null;
		db.prepare("INSERT OR IGNORE INTO intent_meta(key, value) VALUES (?, ?)").run(
			legacy,
			JSON.stringify(original),
		);
	}
	writeIntentMeta(
		db,
		`${changeFeedKey(target)}:view:${view.id}`,
		JSON.stringify(changeSnapshot(view)),
	);
}

function previousChangeView(db, key, cached) {
	const id = cached.intent_task_id;
	const previous =
		readIntentMeta(db, `${key}:view:${id}`) ??
		readIntentMeta(db, legacyViewKey(cached.target_url, id));
	return previous === null ? cached.view : JSON.parse(previous);
}

export function nextChangePosition(result, since, pageSize) {
	if (result.nextCursor) return { position: { since, cursor: result.nextCursor }, more: true };
	// Только старое облако не присылает поле вовсе. У него нет способа
	// отличить хвост одной метки времени от уже полученной страницы.
	if (result.nextCursor === undefined && result.items.length >= pageSize) {
		const last = Date.parse(result.items.at(-1)?.intentUpdatedAt);
		if (last > Date.parse(since)) {
			const time = last - 1 > Date.parse(since) ? last - 1 : last;
			return { position: { since: new Date(time).toISOString(), cursor: null }, more: true };
		}
		return { position: { since, cursor: null }, more: false };
	}
	// Перекрытие на границе опросов. Повторы отсекает кэш по intentUpdatedAt.
	const serverTime = Date.parse(result.serverTime);
	return {
		position: {
			since: Number.isNaN(serverTime) ? since : new Date(serverTime - 1000).toISOString(),
			cursor: null,
		},
		more: false,
	};
}

// После перезапуска нужны и следующая позиция, и ещё не отданные агенту уведомления.
export function saveChangePage(db, { key, stored, updated, target, items }) {
	db.exec("BEGIN IMMEDIATE");
	try {
		if (readIntentMeta(db, key) !== stored) {
			db.exec("ROLLBACK");
			return false; // другой процесс за время HTTP-запроса уже обработал страницу
		}
		const lines = [];
		for (const view of items) {
			const cached = readIntentCache(db, view.id);
			if (!cached || cached.target_url !== changeCloudUrl(target.url)) continue;
			const previous = previousChangeView(db, key, cached);
			if (Date.parse(previous?.intentUpdatedAt) >= Date.parse(view.intentUpdatedAt)) continue;
			const line = describeIntentChange(view, previous);
			if (line) lines.push(line);
			if (Date.parse(cached.view?.intentUpdatedAt) >= Date.parse(view.intentUpdatedAt)) {
				rememberChangeView(db, target, view);
			} else {
				writeIntentView(db, { target, view, markSeen: false });
			}
		}
		if (lines.length) {
			const noticeKey = `${key}:notices`;
			const pending = JSON.parse(readIntentMeta(db, noticeKey) ?? "[]");
			writeIntentMeta(db, noticeKey, JSON.stringify([...pending, ...lines]));
		}
		writeIntentMeta(db, key, updated);
		db.exec("COMMIT");
		return true;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

export function drainChangeNotices(db, targets) {
	const byUrl = new Map();
	for (const target of targets) {
		const key = `${changeFeedKey(target)}:notices`;
		if (!readIntentMeta(db, key)) continue;
		const row = db.prepare("DELETE FROM intent_meta WHERE key = ? RETURNING value").get(key);
		if (!row) continue;
		const base = changeCloudUrl(target.url);
		if (!byUrl.has(base)) byUrl.set(base, new Set());
		for (const line of JSON.parse(row.value)) byUrl.get(base).add(line);
	}
	// У нового и прежнего исполнителей один TAKE. В общем ответе оставляем
	// расширенное сообщение, если обе цели уже получили одно и то же вмешательство.
	const lines = [];
	for (const notices of byUrl.values()) {
		for (const line of notices) {
			const shorter = line.replace(`; ${OWNERSHIP_LOST}`, "");
			if (shorter !== line) notices.delete(shorter);
		}
		lines.push(...notices);
	}
	return lines;
}
