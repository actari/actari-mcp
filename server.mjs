#!/usr/bin/env node
// actari — MCP-сервер журнала задач для AI-агентов.
// Хранилище: ~/.actari/journal.db (event sourcing: append-only events,
// проекции tasks/incidents через триггеры, индекс поиска search-index.mjs); путь перекрывается
// ACTARI_DB — см. resolveDbPath в sync.mjs.
// Zero deps: node:sqlite (Node >= 22.5).

import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { ADR_FORMAT_HINT, parseAdrSections } from "./adr.mjs";
import { bugTestRoundTools } from "./tools/bug-test-rounds.mjs";
import { readEnv } from "./env.mjs";
import { collectPassport } from "./passport.mjs";
import { formatAgentPhrases } from "./agent-phrases.mjs";
import {
	createEmbedder,
	embeddingsConfig,
	ensureSearchIndex,
	fillEmbeddings,
	indexPending,
	missingEmbeddingsCount,
	searchModeLine,
	searchPrecedents,
} from "./search-index.mjs";
import { checkToolArguments, formatToolArgumentsError, formatUnknownHint } from "./tool-args.mjs";
import { parseUsageFile } from "./usage-file.mjs";
import { findUsageBySession } from "./usage-session.mjs";
import {
	defaultJournalId,
	fetchCursor,
	inboxUrlFromBase,
	loadSyncConfig,
	loadSyncTargets,
	normalizeBaseUrl,
	parseWorkspaces,
	policyUrlFromBase,
	pushJournal,
	readSyncConfigFile,
	resolveCloudUrl,
	resolveDbPath,
	resolveSyncScope,
	shouldSyncEvent,
	syncUrlFromBase,
	targetAlias,
	writeSyncConfig,
} from "./sync.mjs";
import {
	applyWorkspacePolicies,
	fetchWorkspacePolicies,
	normalizePolicyBody,
	pickStartupPolicy,
	readPolicyFile,
	renderArtifactTitle,
	renderToolDescription,
	resolvePolicy,
	validatePolicyBody,
	writePolicyFile,
} from "./policy.mjs";
import {
	CHANGES_PAGE,
	INTENT_CACHE_DDL,
	INTENT_POLL_MS,
	INTENT_TIMEOUT_MS,
	UNSUPPORTED_NOTICE,
	decideIntentGate,
	deletedReasonText,
	changeFeedKey,
	changeCloudUrl,
	normalizeChangeKeys,
	drainChangeNotices,
	nextChangePosition,
	saveChangePage,
	fetchIntent,
	fetchIntentChanges,
	formatInboxItem,
	formatIntentDeleted,
	formatIntentStatus,
	formatNotices,
	formatReleaseRejection,
	formatAnswerResult,
	formatHandoffBlocked,
	formatHandoffResult,
	formatFeatureQuestions,
	formatPublishRejection,
	formatPublishResult,
	getArchitectureCheck,
	getArchitectureReview,
	getFeatureQuestions,
	getSystemMap,
	formatSyncWarning,
	formatTakeContext,
	formatTakeRejection,
	formatWorkLogResult,
	formatWhen,
	parseJournalAt,
	postArchitectureReview,
	postFeatureHandoff,
	postFeatureQuestionAnswer,
	postIntentPublish,
	postIntentRelease,
	postWorkLog,
	readIntentCache,
	readIntentMeta,
	seenOf,
	writeIntentMeta,
	writeIntentView,
} from "./intent.mjs";

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url));

// Версия — единственный источник правды package.json: продублированная в коде
// строка неминуемо разъезжается с опубликованной.
const PACKAGE_VERSION = JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8")).version;

const HTTP = process.argv.slice(2).includes("--http");
const DB_PATH = resolveDbPath();
const SCHEMA_PATH = readEnv("SCHEMA") ?? join(PACKAGE_DIR, "schema.sql");

// Чистый старт на пустой машине: директория данных создаётся сама,
// иначе node:sqlite падает CANTOPEN ещё до применения схемы.
mkdirSync(dirname(DB_PATH), { recursive: true });

function requireSchemaFile() {
	if (!existsSync(SCHEMA_PATH)) {
		console.error(`actari: схема не найдена: ${SCHEMA_PATH}`);
		process.exit(1);
	}
	return readFileSync(SCHEMA_PATH, "utf8");
}

// ============ перенос старой схемы на месте ============
// Вся база — проекции из events (tasks, projects, artifacts, incidents,
// task_links собираются триггерами). Смена схемы — в одной транзакции: снять проекции,
// пересоздать events, повторить события по seq. Файл базы не подменяется; рядом — бэкап.

function tasksHaveEvidenceColumn(database) {
	return database
		.prepare("PRAGMA table_info(tasks)")
		.all()
		.some((col) => col.name === "evidence");
}

// CHECK типов событий не меняется ALTER'ом — старую схему узнаём по тексту DDL.
// Новый тип события — новая строка в этом списке, иначе IF NOT EXISTS оставит старый CHECK.
const REQUIRED_EVENT_TYPES = ["Dropped", "Released", "UsageRecorded"];
function eventsAcceptAllTypes(database) {
	const row = database
		.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='events'")
		.get();
	const sql = row?.sql ?? "";
	return REQUIRED_EVENT_TYPES.every((type) => sql.includes(`'${type}'`));
}

// payload события старой схемы → новой: Accepted нёс verify_commit
function migratePayload(type, payloadJson) {
	if (type !== "Accepted") return payloadJson;
	const payload = JSON.parse(payloadJson);
	if ("verify_commit" in payload) {
		payload.evidence = payload.verify_commit;
		delete payload.verify_commit;
	}
	return JSON.stringify(payload);
}

function needsEventsMigration(database) {
	return !tasksHaveEvidenceColumn(database) || !eventsAcceptAllTypes(database);
}

// Проекции и индекс поиска целиком собираются из events: при смене схемы их снимаем
// и пересобираем переигрыванием той же транзакцией.
const REBUILT_TABLES = [
	"search_fts",
	"search_vectors",
	"search_chunks",
	"search_meta",
	"task_links",
	"artifacts",
	"incidents",
	"tasks",
	"projects",
];

// Обновление схемы НА МЕСТЕ: файл базы остаётся тем же (тот же inode), живые процессы
// продолжают писать в него — инциденты 93, 152. Возвращает false, если делать нечего
// (другой процесс уже обновил). Ошибка — ROLLBACK, данные целы, исключение наружу.
function migrateEventsInPlace(database, dbPath) {
	database.exec("PRAGMA busy_timeout = 5000");
	if (!needsEventsMigration(database)) return false;

	// бэкап до любых изменений; VACUUM INTO сам забирает и хвост WAL. Ошибка — отказ без изменений
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const backup = `${dbPath}.${stamp}.bak`;
	database.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);

	const schemaSql = requireSchemaFile();
	database.exec("BEGIN IMMEDIATE");
	try {
		// пока ждали блокировку, другой процесс мог уже обновить схему
		if (!needsEventsMigration(database)) {
			database.exec("ROLLBACK");
			return false;
		}
		// seq и at сохраняются: курсоры синка и хронология — часть журнала
		const events = database
			.prepare("SELECT seq, task_id, type, payload, at FROM events ORDER BY seq")
			.all();
		database.exec("PRAGMA defer_foreign_keys = ON");
		for (const table of REBUILT_TABLES) database.exec(`DROP TABLE IF EXISTS ${table}`);
		database.exec("DROP TABLE events"); // триггеры events уходят вместе с таблицей
		database.exec(schemaSql); // events с новым CHECK, индексы, триггеры, проекции
		const insert = database.prepare(
			"INSERT INTO events(seq, task_id, type, payload, at) VALUES (?, ?, ?, ?, ?)",
		);
		for (const e of events) {
			insert.run(e.seq, e.task_id, e.type, migratePayload(e.type, e.payload), e.at);
		}
		database.exec("COMMIT");
		console.error(
			`actari: схема журнала обновлена на месте — перенесено ${events.length} событий, бэкап: ${backup}`,
		);
		return true;
	} catch (err) {
		try {
			database.exec("ROLLBACK");
		} catch {}
		throw new Error(
			`не удалось обновить схему журнала (изменения откатены, данные целы, бэкап: ${backup}): ${err.message}`,
		);
	}
}

// Защита от подмены файла под живым процессом: запись только в тот файл, что открыт при старте.
const DB_REFUSAL = "журнал обновлён другим процессом — перезапустите сессию";
let dbIdentity = null;
function statDbFile() {
	try {
		const st = statSync(DB_PATH);
		return `${st.dev}:${st.ino}`;
	} catch {
		return null;
	}
}
function assertSameDatabaseFile() {
	if (dbIdentity === null || statDbFile() !== dbIdentity) throw new Error(DB_REFUSAL);
}

const db = new DatabaseSync(DB_PATH);
const hasEvents = db
	.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'")
	.get();
if (!hasEvents) {
	db.exec(requireSchemaFile());
} else if (needsEventsMigration(db)) {
	try {
		migrateEventsInPlace(db, DB_PATH);
	} catch (err) {
		console.error(`actari: ${err.message}`);
		process.exit(1);
	}
}
dbIdentity = statDbFile();

// Служебные таблицы кэша намерений (спека 2026-09-14 §9.1) — не события.
db.exec(INTENT_CACHE_DDL);
normalizeChangeKeys(db);

// Индекс поиска: создаётся и при смене версии перестраивается НА МЕСТЕ в транзакции
// (файл базы не подменяется — инциденты 92, 93, 152).
ensureSearchIndex(db);

// Допустимые переходы: событие → из каких статусов его можно применить.
const VALID_FROM = {
	Delegated: ["DRAFT", "REWORK"],
	ReportSubmitted: ["DELEGATED"],
	Accepted: ["REPORTED"],
	ReworkRequested: ["REPORTED"],
	Failed: ["DELEGATED", "REPORTED", "REWORK"],
	Dropped: ["DRAFT"],
};

// Подсказка выхода к отказу перехода — должна быть исполнимой из текущего статуса
function transitionHint(type, status) {
	if (type !== "Dropped") return "";
	if (["DELEGATED", "REPORTED", "REWORK"].includes(status)) {
		return " — задача уже в работе, закрывай её mark_failed";
	}
	return " — задача уже закрыта";
}

const getTaskStmt = db.prepare("SELECT * FROM tasks WHERE task_id = ?");
const insertEventStmt = db.prepare("INSERT INTO events(task_id, type, payload) VALUES (?, ?, ?)");

// Авто-пуш синка: fire-and-forget после успешной записи события. НИКОГДА не
// блокирует и не роняет запись: нет конфига — молчаливый no-op, ошибка/офлайн —
// одна строка в stderr (курсор просто отстаёт до следующего пуша).
let syncInFlight = false;
let syncQueued = null;
function scheduleAutoPush() {
	try {
		// Без целей на момент записи не ставим отправку в очередь. Иначе появившийся
		// позже sync.json может открыть весь журнал ещё до первого sync_scope.
		const targets = loadSyncTargets({ dbPath: DB_PATH });
		if (targets.length > 0) enqueueAutoPush(targets);
	} catch (err) {
		console.error(`actari: авто-пуш синка не прошёл: ${err.message}`);
	}
}

// Между любыми двумя запросами могут смениться настройки и привязки.
// Для GET нужен действующий адресат, для POST — ещё и доступ ко всему батчу.
function canAutoPush(target, batch) {
	const configured = loadSyncTargets({ dbPath: DB_PATH, log: () => {} }).some(
		(t) => t.url === target.url && t.journalId === target.journalId && t.token === target.token,
	);
	if (!configured || !batch) return configured;

	assertSameDatabaseFile();
	const scope = resolveSyncScope({
		projects: db.prepare("SELECT name, cloud_workspace_id FROM projects").all(),
		workspaceId: batch.workspaceId,
		workspaceCount: batch.workspaceCount,
	});
	return batch.events.every((event) => shouldSyncEvent(event, scope.projects));
}

function enqueueAutoPush(targets) {
	if (syncInFlight) {
		syncQueued = targets;
		return;
	}
	syncInFlight = true;
	setImmediate(async () => {
		try {
			// Цели независимы: ошибка одной — строка в stderr, остальные едут.
			const result = await pushJournal({ dbPath: DB_PATH, targets, canSend: canAutoPush });
			for (const target of result.targets) {
				for (const warning of target.warnings ?? []) pushNotice(syncWarningText(warning));
				if (!target.error) continue;
				const where = targets.length > 1 ? ` (${target.alias})` : "";
				console.error(`actari: авто-пуш синка не прошёл${where}: ${target.error}`);
			}
		} catch (err) {
			console.error(`actari: авто-пуш синка не прошёл: ${err.message}`);
		} finally {
			syncInFlight = false;
			if (syncQueued) {
				const queued = syncQueued;
				syncQueued = null;
				enqueueAutoPush(queued);
			}
		}
	});
}

// Общая точка записи события: вставка + авто-пуш (только после успешной вставки).
// Индексация поиска — в той же транзакции, что и событие; сбой индекса не теряет событие
// (savepoint откатывается, индекс догонит при следующей записи или поиске).
function appendEvent(taskId, type, payloadJson) {
	assertSameDatabaseFile();
	db.exec("BEGIN IMMEDIATE");
	try {
		insertEventStmt.run(taskId, type, payloadJson);
		db.exec("SAVEPOINT search_index");
		try {
			indexPending(db);
			db.exec("RELEASE search_index");
		} catch (err) {
			db.exec("ROLLBACK TO search_index");
			db.exec("RELEASE search_index");
			console.error(`actari: индекс поиска не обновлён, догонит позже: ${err.message}`);
		}
		db.exec("COMMIT");
	} catch (err) {
		try {
			db.exec("ROLLBACK");
		} catch {}
		throw err;
	}
	scheduleAutoPush();
}

// Переход допустим из текущего статуса? Возвращает строку задачи.
function assertTransition(taskId, type) {
	const guard = VALID_FROM[type];
	const task = getTaskStmt.get(taskId);
	if (!guard) return task;
	if (!task) throw new Error(`Задача ${taskId} не найдена`);
	if (!guard.includes(task.status)) {
		throw new Error(
			`${type} недопустим из статуса ${task.status} (допустимо из: ${guard.join(", ")})${transitionHint(type, task.status)}`,
		);
	}
	return task;
}

function emit(taskId, type, payload) {
	assertTransition(taskId, type);
	appendEvent(taskId, type, JSON.stringify(payload ?? {}));
	return compactTask(getTaskStmt.get(taskId));
}

// Компактный вид строки задачи: без задания и отчёта, с их длинами.
// has_report сохраняет проверку «отчёт записался» (инцидент 2026-09-01).
function compactTask(task) {
	const { task_text, report_text, ...rest } = task;
	return {
		...rest,
		task_text_length: task_text?.length ?? 0,
		report_length: report_text?.length ?? 0,
		has_report: Boolean(report_text),
	};
}

// ============ намерения облака (спека 2026-09-14 §9) ============

const INTENT_TIMEOUT = Number(readEnv("INTENT_TIMEOUT_MS")) || INTENT_TIMEOUT_MS;
const INBOX_TIMEOUT = Number(readEnv("INBOX_TIMEOUT_MS")) || 10_000;
const INTENT_POLL = Number(readEnv("INTENT_POLL_MS")) || INTENT_POLL_MS;

// Уведомления для агента приклеиваются к ответу следующего инструмента
// (диспетчер tools/call) и очищаются: протолкнуть сообщение в разговор MCP
// не может, а ответ инструмента агент видит всегда.
const pendingNotices = [];

function pushNotice(line) {
	if (line && !pendingNotices.includes(line)) pendingNotices.push(line);
}

function drainNotices() {
	for (const line of drainChangeNotices(db, usableTargets())) pushNotice(line);
	return pendingNotices.splice(0, pendingNotices.length);
}

// Уведомления — отдельным блоком content: результат инструмента часто JSON,
// и приклеенный к нему текст сломал бы разбор у любого клиента.
function contentWithNotices(text) {
	const lines = drainNotices();
	const content = [typeof text === "string" ? { type: "text", text } : text];
	if (lines.length > 0) content.push({ type: "text", text: formatNotices(lines) });
	return content;
}

// В облаке нет маршрута намерений (старая версия) — проверки до перезапуска выключены.
let intentsUnsupported = false;

function markIntentsUnsupported() {
	if (!intentsUnsupported) pushNotice(UNSUPPORTED_NOTICE);
	intentsUnsupported = true;
}

function usableTargets() {
	return loadSyncTargets({ dbPath: DB_PATH, log: () => {} }).filter(
		(target) => target.url && target.token,
	);
}

// Цели в порядке вероятности: сначала та, откуда намерение уже приходило.
function orderedTargets(preferredUrl) {
	const targets = usableTargets();
	if (!preferredUrl) return targets;
	return [
		...targets.filter((target) => changeCloudUrl(target.url) === preferredUrl),
		...targets.filter((target) => changeCloudUrl(target.url) !== preferredUrl),
	];
}

// Проект с cloud_workspace_id и первая цель синка — для вопросов фичи
// (спека feature-questions §6: workspaceId проекта, первая цель).
function featureQuestionsTarget(project) {
	const row = requireProject(project);
	if (!row.cloud_workspace_id) {
		throw new Error(
			`проект ${project} не привязан к облаку (register_project с cloud_workspace_id или sync_scope) — локальный флоу продолжается`,
		);
	}
	const [target] = orderedTargets(null);
	if (!target) {
		throw new Error("облако не настроено (нет sync.json / token) — локальный флоу продолжается");
	}
	return { target, row };
}

const SYSTEM_MAP_LEVELS = ["context", "container", "component", "entity"];

function featureQuestionsFailure(tool, row, result) {
	switch (result.kind) {
		case "rejected":
			return result.reason ?? "облако отклонило запрос";
		case "not_found":
			return result.reason ?? "фича не найдена в облаке";
		case "forbidden":
			return result.reason || `нет доступа к пространству ${row.cloud_workspace_id} (403)`;
		case "unsupported":
			return `облако не поддерживает ${tool} (старая версия сервера)`;
		case "invalid": {
			const first = result.issues[0];
			return `облако отклонило ${tool}: ${first ? `${(first.path ?? []).join(".")}: ${first.message}` : "неверный запрос"}`;
		}
		default:
			return `облако недоступно: ${result.error}; повторите ${tool} позже`;
	}
}

function systemMapFailure(project, row, result) {
	switch (result.kind) {
		case "not_found":
			return `проект ${project} не найден в облаке или нет доступа к его пространству`;
		case "ambiguous":
			return `проект ${project} есть в нескольких пространствах (${result.workspaces.join(", ")}) — привяжите его к одному через register_project с cloud_workspace_id`;
		case "forbidden":
			return `нет доступа к пространству ${row.cloud_workspace_id} (403)`;
		case "unsupported":
			return "облако не поддерживает system_map (старая версия сервера)";
		case "invalid":
			return `облако отклонило system_map: ${result.error}`;
		default:
			return `облако недоступно: ${result.error}; повторите system_map позже`;
	}
}

// Архитектор (спека ai-architect §5): отказ облака, нет карты, облако не настроено — текст для агента,
// не ошибка протокола: скиллы /brief, /feature и /accept продолжают работу без блока «Архитектура».
function architectureFailure(tool, project, result) {
	switch (result.kind) {
		case "no_project":
			return `проект ${project} не найден в облаке или нет доступа к его пространству`;
		case "not_found":
			return result.reason ?? "не найдено в облаке";
		case "ambiguous":
			return `проект ${project} есть в нескольких пространствах (${result.workspaces.join(", ")}) — привяжите его к одному через register_project с cloud_workspace_id`;
		case "forbidden":
			return `нет доступа к ${tool} (403): для разбора текста нужен токен с правом записи`;
		case "unsupported":
			return `облако не поддерживает ${tool} (старая версия сервера)`;
		case "invalid":
			return `облако отклонило ${tool}: ${result.error}`;
		default:
			return `облако недоступно: ${result.error}; повторите ${tool} позже`;
	}
}

// Обёртка: любой сбой подготовки или запроса становится строкой «Архитектура: <причина>».
async function architectureAnswer(tool, project, run) {
	try {
		const resolved = featureQuestionsTarget(project);
		const result = await run(resolved);
		if (result.kind === "ok") return result.text;
		return `Архитектура: ${architectureFailure(tool, project, result)}`;
	} catch (err) {
		return `Архитектура: ${err.message}`;
	}
}

// intent_task_id журнальной задачи — из последнего TaskDrafted (redraft может сменить).
function intentOfJournalTask(taskId) {
	const row = db
		.prepare(
			"SELECT json_extract(payload, '$.intent_task_id') AS intent FROM events WHERE task_id = ? AND type = 'TaskDrafted' ORDER BY seq DESC LIMIT 1",
		)
		.get(taskId);
	return typeof row?.intent === "string" && row.intent ? row.intent : null;
}

// Состояние намерения: облако, иначе кэш. offline — синк не настроен (журнал
// живёт локально, проверять не у кого); unsupported — старое облако.
async function lookupIntent(intentTaskId) {
	const cached = readIntentCache(db, intentTaskId);
	if (intentsUnsupported) return { view: null, cached, unsupported: true };
	const targets = orderedTargets(cached?.target_url);
	if (targets.length === 0) return { view: null, cached, offline: true };
	let unavailable = null;
	for (const target of targets) {
		const result = await fetchIntent({ target, intentTaskId, timeoutMs: INTENT_TIMEOUT });
		if (result.kind === "ok") return { view: result.view, cached, target };
		// Задача или фича удалена: состояния нет, причина — в deleted (кэш не трогаем).
		if (result.kind === "deleted") return { view: null, cached, deleted: result.reason };
		if (result.kind === "unsupported") {
			markIntentsUnsupported();
			return { view: null, cached, unsupported: true };
		}
		if (result.kind === "unavailable") unavailable = result.error;
	}
	if (unavailable) return { view: cached?.view ?? null, cached, unavailable };
	return { view: null, cached, missing: true };
}

// Проверка перед записью события (спека §9.2). Отказ — исключение с текстом,
// событие не пишется. Возвращает состояние, по которому решали (или null).
async function checkIntentGate(act, intentTaskId, localCreatedAt = null, extra = {}) {
	if (!intentTaskId) return null;
	const found = await lookupIntent(intentTaskId);
	if (found.unsupported || found.offline) return null;
	if (found.deleted) {
		pushNotice(
			`намерение ${intentTaskId}: ${deletedReasonText(found.deleted)} в облаке — проверка состояния пропущена`,
		);
		return null;
	}
	if (found.missing) {
		pushNotice(
			`намерение ${intentTaskId} не найдено в облаке (удалено или чужое) — проверка состояния пропущена`,
		);
		return null;
	}
	if (found.unavailable) {
		pushNotice(
			found.view
				? `состояние намерения ${intentTaskId} не проверено: облако недоступно (${found.unavailable}) — решение по кэшу на ${formatWhen(found.cached.fetched_at)}`
				: `состояние намерения ${intentTaskId} не проверено: облако недоступно (${found.unavailable}), кэша нет — пропускаю`,
		);
		if (!found.view) return null;
	}
	const decision = decideIntentGate({
		act,
		view: found.view,
		seen: found.cached
			? seenOf(found.cached)
			: { criteriaVersion: 0, criteria: null, priority: found.view?.priority ?? null },
		localCreatedAt,
		seenReopenedAt: extra.seenReopenedAt ?? null,
		localStatus: extra.localStatus ?? null,
	});
	if (found.target) {
		writeIntentView(db, { target: found.target, view: found.view, markSeen: false });
	}
	for (const notice of decision.notices) pushNotice(notice);
	if (decision.block) throw new Error(decision.block);
	return { view: found.view, fromCloud: Boolean(found.target) };
}

// reopenedAt облака, увиденный при заведении черновика: пара задача журнала +
// намерение (redraft может сменить намерение). Служебная таблица, не событие.
function draftReopenedKey(taskId, intentTaskId) {
	return `draft_reopened:${taskId}:${intentTaskId}`;
}

// Акт над задачей: переход допустим → намерение позволяет → событие.
async function emitWithIntentGate(taskId, type, act, payload) {
	const task = assertTransition(taskId, type);
	const intentTaskId = intentOfJournalTask(taskId);
	await checkIntentGate(act, intentTaskId, parseJournalAt(task.created_at), {
		seenReopenedAt: intentTaskId
			? readIntentMeta(db, draftReopenedKey(taskId, intentTaskId))
			: null,
		localStatus: task.status,
	});
	return emit(taskId, type, payload);
}

// Проект журнала должен вести в пространство намерения, иначе события не
// доедут до его доски (спека §9.3).
async function checkProjectBinding(projectRow, view) {
	if (!view?.workspace?.id) return;
	const bound = projectRow.cloud_workspace_id || null;
	if (bound === view.workspace.id) return;
	const bind = `sync_scope { workspace: "${view.workspace.slug}", projects: ["${projectRow.name}"] }`;
	if (bound) {
		throw new Error(
			`проект «${projectRow.name}» привязан к другому пространству (${bound}), а намерение ${view.id} — из пространства ${view.workspace.slug}: события не доедут до его доски. Заведи задачу в проекте этого пространства или перепривяжи: ${bind}.`,
		);
	}
	const [target] = orderedTargets(readIntentCache(db, view.id)?.target_url);
	const cursor = target
		? await fetchCursor({ config: target, timeoutMs: INTENT_TIMEOUT })
		: { error: "синк не настроен" };
	if (Array.isArray(cursor.workspaces) && cursor.workspaces.length > 1) {
		throw new Error(
			`проект «${projectRow.name}» не привязан к пространству, а пространств у токена несколько — журнал этого проекта никуда не уедет. Привяжи: ${bind}.`,
		);
	}
	pushNotice(
		cursor.error
			? `проект «${projectRow.name}» не привязан к пространству ${view.workspace.slug}, число пространств проверить не удалось (${cursor.error}) — привязать: ${bind}`
			: `проект «${projectRow.name}» не привязан к пространству — пока пространство одно, журнал уедет в ${view.workspace.slug}; привязать явно: ${bind}`,
	);
}

// Сводка намерения для get_task: без отказов, только факт.
async function summarizeIntent(intentTaskId) {
	const found = await lookupIntent(intentTaskId);
	if (!found.view) {
		const source = found.unsupported
			? "unsupported"
			: found.offline
				? "offline"
				: found.missing
					? "missing"
					: found.deleted
						? found.deleted
						: "unavailable";
		return { intent_task_id: intentTaskId, state: null, source };
	}
	if (found.target) {
		writeIntentView(db, { target: found.target, view: found.view, markSeen: false });
	}
	return {
		intent_task_id: intentTaskId,
		state: found.view.derived?.state ?? null,
		override: found.view.override?.kind ?? null,
		is_mine: Boolean(found.view.isMine),
		criteria_version: found.view.criteriaVersion,
		source: found.target ? "cloud" : "cache",
	};
}

// Проекты локального реестра, привязанные к пространству.
function projectsOfWorkspace(workspaceId) {
	if (!workspaceId) return [];
	return db
		.prepare("SELECT name FROM projects WHERE cloud_workspace_id = ? ORDER BY name")
		.all(workspaceId)
		.map((row) => row.name);
}

function syncWarningText(warning) {
	const row = db.prepare("SELECT task_id FROM events WHERE seq = ?").get(warning.seq);
	return formatSyncWarning(warning, row?.task_id ?? null);
}

const getProjectStmt = db.prepare("SELECT * FROM projects WHERE name = ?");

// Нормализация имени проекта для поиска почти-дублей: dompro ~ dom-pro ~ DomPro
function normalizeProjectName(name) {
	return name.toLowerCase().replaceAll("-", "");
}

// Путь с гарантированным завершающим слэшем — для честного prefix-сравнения
function withSlash(p) {
	return p.endsWith("/") ? p : `${p}/`;
}

// Пересечение корней: равенство, вложенность в любую сторону
function pathsOverlap(a, b) {
	const A = withSlash(a);
	const B = withSlash(b);
	return A === B || A.startsWith(B) || B.startsWith(A);
}

// Проекты, чей корень покрывает путь (или пересекается с ним) — общая логика resolve_project
// и определения проекта текущего каталога для search_precedents.
function projectsByPath(all, path) {
	return all.filter(
		(p) => withSlash(path).startsWith(withSlash(p.root_path)) || pathsOverlap(p.root_path, path),
	);
}

// HTTP-клиент сообщает свой каталог на каждый запрос. У процесса сервиса свой cwd.
function currentProjectOfCwd(clientCwd) {
	try {
		const cwd = HTTP ? clientCwd : process.cwd();
		if (!cwd) return null;
		const all = db.prepare("SELECT name, root_path FROM projects").all();
		const inside = projectsByPath(all, cwd).filter((p) =>
			withSlash(cwd).startsWith(withSlash(p.root_path)),
		);
		inside.sort((a, b) => b.root_path.length - a.root_path.length);
		return inside[0]?.name ?? null;
	} catch {
		return null;
	}
}

function findProjectConflicts(name, root_path) {
	const all = db.prepare("SELECT name, root_path FROM projects").all();
	const norm = normalizeProjectName(name);
	return all.filter(
		(p) =>
			p.name !== name &&
			(normalizeProjectName(p.name) === norm || pathsOverlap(p.root_path, root_path)),
	);
}

function requireProject(name) {
	const p = getProjectStmt.get(name);
	if (!p) {
		throw new Error(
			`Проект "${name}" не зарегистрирован — сначала register_project (list_projects покажет существующие)`,
		);
	}
	return p;
}

// ============ политика ============

function readPolicy() {
	return readPolicyFile({ dbPath: DB_PATH });
}

// Эффективная политика проекта (строка projects). Файл читается заново:
// на машине может быть несколько серверов, все видят одну политику.
function policyForProject(projectRow) {
	return resolvePolicy({ file: readPolicy(), project: projectRow });
}

// Политики пространств — вниз, как инбокс: облако отдаёт, сервер пишет кэш.
// В журнал облако не пишет никогда — policy.json это конфиг.
async function pullWorkspacePolicies() {
	const config = loadSyncConfig({ dbPath: DB_PATH, log: () => {} });
	if (!config?.url || !config?.token) return { skipped: true };
	const result = await fetchWorkspacePolicies({
		config,
		policyUrl: policyUrlFromBase(config.url),
	});
	if (result.error) return result;
	const file = applyWorkspacePolicies(readPolicy(), result.workspaces);
	writePolicyFile({ dbPath: DB_PATH, file });
	return { updated: Object.keys(file.workspaces).length };
}

function describePull(result) {
	if (result.skipped) return null;
	if (result.error) return `политика пространств: ошибка — ${result.error}`;
	return `политика пространств: обновлено ${result.updated}`;
}

// Стартовый pull — fire-and-forget: офлайн не мешает работе по кэшу.
setImmediate(async () => {
	const line = describePull(await pullWorkspacePolicies());
	if (line?.includes("ошибка")) console.error(`actari: ${line}`);
});

function today() {
	const d = new Date();
	const mm = String(d.getMonth() + 1).padStart(2, "0");
	const dd = String(d.getDate()).padStart(2, "0");
	return `${d.getFullYear()}-${mm}-${dd}`;
}

// ============ инструменты ============

// Описания четырёх актов рендерятся один раз на сессию из политики старта.
const STARTUP_POLICY = pickStartupPolicy(readPolicy());
const BASE_DESCRIPTIONS = {
	draft:
		"Поставить задачу в журнал (событие TaskDrafted). task_text — полный текст задания для исполнителя.",
	delegate:
		"Отметить делегацию задачи исполнителю (событие Delegated). Допустимо из DRAFT или REWORK. " +
		"Запуск исполнителя — вне журнала.",
	report:
		"Записать отчёт исполнителя (событие ReportSubmitted). Допустимо из DELEGATED. " +
		"Архитектурные решения, принятые в работе, — отдельным record_artifact kind=adr.",
	accept:
		"Принять задачу (событие Accepted). Допустимо из REPORTED. evidence — чем подтверждена " +
		"приёмка (хэш коммита, ссылка на прогон); обязательность задаёт политика проекта. " +
		"Проверь, что решения из спеки и отчёта записаны как adr.",
};
const describe = (act) => renderToolDescription(BASE_DESCRIPTIONS[act], STARTUP_POLICY, act);

// ============ токены AI по задаче (UsageRecorded) ============

const USAGE_BREAKDOWN_FIELDS = [
	"input_tokens",
	"output_tokens",
	"cache_read_tokens",
	"cache_write_tokens",
];
const USAGE_TOKEN_FIELDS = ["total_tokens", ...USAGE_BREAKDOWN_FIELDS];

// Сумма по событиям UsageRecorded задачи; нет записей — null (в get_task поля usage нет).
// Поле разбивки суммируется по записям, где оно есть; ни у одной нет — null.
function summarizeUsage(taskId) {
	const rows = db
		.prepare("SELECT payload FROM events WHERE task_id = ? AND type = 'UsageRecorded' ORDER BY seq")
		.all(taskId);
	if (rows.length === 0) return null;
	const sums = { total_tokens: 0 };
	for (const field of USAGE_BREAKDOWN_FIELDS) sums[field] = null;
	const byRole = { executor: 0, acceptance: 0 };
	let cost = null;
	for (const row of rows) {
		const payload = JSON.parse(row.payload);
		const total = Number.isFinite(payload.total_tokens) ? payload.total_tokens : 0;
		sums.total_tokens += total;
		for (const field of USAGE_BREAKDOWN_FIELDS) {
			if (Number.isFinite(payload[field])) sums[field] = (sums[field] ?? 0) + payload[field];
		}
		if (payload.role in byRole) byRole[payload.role] += total;
		if (Number.isFinite(payload.cost_usd)) cost = (cost ?? 0) + payload.cost_usd;
	}
	const usage = { ...sums };
	if (cost !== null) usage.cost_usd = Math.round(cost * 1e6) / 1e6;
	usage.records = rows.length;
	usage.by_role = byRole;
	return usage;
}

// Векторы досчитываются фоном после ответа: порциями, пока есть недостающие (не больше BACKGROUND_EMBED_MAX за запуск).
const BACKGROUND_EMBED_MAX = 512;
let embedFillInFlight = false;
function scheduleEmbeddingFill(embedder) {
	if (embedFillInFlight || missingEmbeddingsCount(db, embedder) === 0) return;
	embedFillInFlight = true;
	setImmediate(async () => {
		try {
			let done = 0;
			while (done < BACKGROUND_EMBED_MAX) {
				const n = await fillEmbeddings(db, embedder, { max: 64 });
				if (n === 0) break;
				done += n;
			}
		} catch (err) {
			console.error(`actari: фоновый расчёт векторов поиска не удался: ${err.message}`);
		} finally {
			embedFillInFlight = false;
		}
	});
}

// Снимки не должны уйти по очереди во все подключенные облака при 404.
// target выбирает ровно одну настроенную цель, никогда не произвольный URL.
const checkCloud = {
	type: "string",
	description: "Алиас подключения, обязателен при нескольких облаках",
};
const checkCardFields = {
	target: checkCloud,
	feature_id: { type: "string", description: "Id карточки фичи в облаке" },
	task_id: { type: "string", description: "Id задачи или недочёта в облаке" },
};

function checkCard({ feature_id, task_id }) {
	if (Boolean(feature_id?.trim()) === Boolean(task_id?.trim()))
		throw new Error("Укажите ровно одно поле feature_id или task_id");
	return feature_id?.trim() ? { featureId: feature_id.trim() } : { taskId: task_id.trim() };
}

async function requestChecks(alias, ref, input) {
	const path = input
		? "/api/mcp/check-results"
		: `/api/mcp/read/check-results?${new URLSearchParams(ref)}`;
	return requestCheckCloud(alias, path, input ? { target: ref, input } : undefined);
}

async function requestCheckCloud(alias, path, input, image = false) {
	const deferral = path.includes("/bug-deferral") || path.includes("/deferred-bugs");
	const targets = usableTargets();
	if (!targets.length) throw new Error("Подключите облако через connect для работы с проверками");
	const cloud = alias
		? targets.find((item) => item.alias === alias)
		: targets.length === 1
			? targets[0]
			: null;
	if (!cloud)
		throw new Error(
			`Уточните target. Доступные подключения — ${targets.map((item) => item.alias).join(", ")}`,
		);
	const base = normalizeBaseUrl(cloud.url);
	let response, body;
	try {
		response = await fetch(base + path, {
			method: input ? "POST" : "GET",
			headers: {
				Authorization: `Bearer ${cloud.token}`,
				...(input ? { "Content-Type": "application/json" } : {}),
			},
			body: input ? JSON.stringify(input) : undefined,
			signal: AbortSignal.timeout(INBOX_TIMEOUT),
			redirect: "error",
		});
		if (image && response.ok) {
			const mimeType = response.headers.get("content-type");
			if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType)) throw new Error();
			const bytes = Buffer.from(await response.arrayBuffer());
			if (!bytes.length || bytes.length > 5 * 1024 * 1024) throw new Error();
			return { type: "image", mimeType, data: bytes.toString("base64") };
		}
		body = await response.json();
	} catch {
		if (deferral && response?.status === 404)
			throw new Error("Облако не поддерживает отсрочку. Проверьте версию сервера.");
		if (deferral && !input)
			throw new Error("Нет данных о недочётах. Проверьте подключение и версию сервера.");
		throw new Error(
			input
				? "Нет подтверждения из облака. Повторите отправку с тем же submission_key"
				: "Не удалось прочитать проверки из облака",
		);
	}
	if (deferral && response.status === 403)
		throw new Error("Недостаточно прав для доступа к недочёту");
	if (deferral && response.status === 404)
		throw new Error("Недочёт или пространство недоступны. Проверьте версию сервера.");
	if (deferral && response.status === 409)
		throw new Error(
			`CONFLICT — ${body?.error ?? "Состояние изменилось."} Перечитайте карточку через get_bug.`,
		);
	if (response.status === 403) throw new Error("Недостаточно прав для доступа к проверке");
	if (response.status === 401) throw new Error("Проверьте токен подключения к облаку");
	if (response.status === 404) throw new Error("Карточка, проверка или материал недоступны");
	if (response.status === 409 && ["CONFLICT", "CONFIRM"].includes(body?.code))
		throw new Error(`${body.code} — ${body.error}`);
	if (!response.ok) throw new Error(body?.error ?? "Облако отклонило запрос проверки");
	return body;
}

const TOOLS = [
	...bugTestRoundTools(checkCloud, requestCheckCloud),
	{
		name: "collect_passport",
		description:
			"Read-only snapshot of a repository for the project passport: stack, checks, agent rules and recent commits " +
			"(README, manifests, CLAUDE.md/AGENTS.md and git log only; never .env, keys or secrets). Returns markdown " +
			"with a last_commit line. Show it to the owner; after a yes, send it with record_artifact kind=doc, " +
			'title "passport: <project>" (same title again = new version of the same record).',
		inputSchema: {
			type: "object",
			properties: {
				root_path: { type: "string", description: "Repository root on disk" },
				commits: { type: "number", description: "How many recent commits to list (default 10)" },
			},
			required: ["root_path"],
		},
		handler: ({ root_path, commits = 10 }) => {
			try {
				return collectPassport({ rootPath: root_path, commits }).markdown;
			} catch (err) {
				throw new Error(`cannot read ${root_path}: ${err.code ?? err.message}`);
			}
		},
	},
	{
		name: "search_precedents",
		description:
			"Поиск похожих задач (задания + отчёты), артефактов и инцидентов по всем проектам: слова с морфологией " +
			(HTTP
				? "(ru/en), cwd повышает приоритет проекта; "
				: "(ru/en), проект текущего каталога выше остальных; ") +
			"артефакт — одной записью, свежайшей подходящей версией " +
			"(у старой версии — version_label). project — жёсткий фильтр (инциденты без проекта при нём не возвращаются). " +
			"Инциденты — первые 280 символов; целиком — с full: true.",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "Ключевые слова (любой язык)" },
				...(HTTP
					? {
							cwd: {
								type: "string",
								description:
									"Абсолютный путь рабочего каталога клиента для ранжирования по проекту",
							},
						}
					: {}),
				limit: { type: "number", description: "Максимум задач и артефактов (default 5)" },
				project: { type: "string", description: "Искать только в этом проекте" },
				full: { type: "boolean", description: "true — инциденты целиком" },
			},
			required: ["query"],
		},
		handler: async ({ query, limit = 5, full = false, project, cwd }) => {
			const cfg = embeddingsConfig();
			const embeddings = createEmbedder(cfg);
			const result = await searchPrecedents(db, {
				query,
				project: project || null,
				limit,
				full,
				currentProject: currentProjectOfCwd(cwd),
				embeddings,
				log: (line) => console.error(line),
			});
			if (embeddings) scheduleEmbeddingFill(embeddings);
			return result;
		},
	},
	{
		name: "register_project",
		description:
			"Зарегистрировать проект (событие ProjectRegistered): имя = неймспейс задач, root_path = " +
			"привязка к папке на диске, cloud_workspace_id = маппинг на пространство в облаке (опционально). " +
			"Повторная регистрация обновляет путь/маппинг. Задачи и артефакты принимаются только для зарегистрированных проектов.",
		inputSchema: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "Короткое имя (латиница/цифры/дефисы), напр. dom-pro",
				},
				root_path: { type: "string", description: "Абсолютный путь к корню проекта" },
				cloud_workspace_id: {
					type: "string",
					description: "Id пространства в облаке (опционально)",
				},
				force: {
					type: "boolean",
					description:
						"Осознанно зарегистрировать несмотря на похожий проект (guard от почти-дублей)",
				},
			},
			required: ["name", "root_path"],
		},
		handler: ({ name, root_path, cloud_workspace_id, force }) => {
			if (!/^[a-z0-9-]+$/.test(name)) {
				throw new Error("Имя проекта: латиница/цифры/дефисы — оно входит в task_id как неймспейс");
			}
			// Guard от почти-дублей: похожее имя или пересекающийся корень.
			// Точное совпадение имени — легальная перерегистрация (обновление пути).
			if (!force) {
				const conflicts = findProjectConflicts(name, root_path);
				if (conflicts.length > 0) {
					const listing = conflicts.map((p) => `"${p.name}" (${p.root_path})`).join(", ");
					throw new Error(
						`Похоже, проект уже зарегистрирован: ${listing}. ` +
							"Используй существующее имя (resolve_project найдёт проект по пути), " +
							"либо повтори с force: true, если это осознанно отдельный проект.",
					);
				}
			}
			appendEvent(
				"_general",
				"ProjectRegistered",
				JSON.stringify({ name, root_path, cloud_workspace_id: cloud_workspace_id ?? null }),
			);
			return getProjectStmt.get(name);
		},
	},
	{
		name: "resolve_project",
		description:
			"Найти уже зарегистрированный проект ПЕРЕД register_project/бутстрапом: по пути (какой проект " +
			"покрывает эту папку) и/или по имени (похожие имена, dompro ~ dom-pro). Пустой ответ = проекта нет.",
		inputSchema: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: "Абсолютный путь (папка проекта или файла внутри него)",
				},
				name: { type: "string", description: "Предполагаемое имя проекта" },
			},
		},
		handler: ({ path, name }) => {
			const all = db.prepare("SELECT name, root_path, cloud_workspace_id, at FROM projects").all();
			const byPath = path ? projectsByPath(all, path) : [];
			const norm = name ? normalizeProjectName(name) : null;
			const byName = norm
				? all.filter(
						(p) =>
							normalizeProjectName(p.name) === norm ||
							normalizeProjectName(p.name).includes(norm) ||
							norm.includes(normalizeProjectName(p.name)),
					)
				: [];
			const seen = new Set();
			const matches = [...byPath, ...byName].filter((p) => !seen.has(p.name) && seen.add(p.name));
			return { matches };
		},
	},
	{
		name: "list_projects",
		description: "Реестр проектов: имя, путь на диске, маппинг на пространство в облаке.",
		inputSchema: { type: "object", properties: {} },
		handler: () =>
			db
				.prepare("SELECT name, root_path, cloud_workspace_id, at FROM projects ORDER BY name")
				.all(),
	},
	{
		name: "draft_task",
		description: describe("draft"),
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Имя проекта, напр. dom-pro" },
				slug: { type: "string", description: "Короткий латинский слаг, напр. gantt-ranks" },
				title: { type: "string", description: "Человекочитаемое название" },
				task_text: { type: "string", description: "Полный текст задания для исполнителя" },
				task_id: {
					type: "string",
					description: "Явный id (иначе соберётся как <project>/<дата>-<slug>)",
				},
				intent_task_id: {
					type: "string",
					description:
						"Id облачного Task-намерения (из take): связка journal→intent едет в payload события",
				},
			},
			required: ["project", "title", "task_text"],
		},
		handler: async ({ project, slug, title, task_text, task_id, intent_task_id }) => {
			if (!task_id) {
				if (!slug || !/^[a-z0-9-]+$/.test(slug)) {
					throw new Error("Нужен slug (латиница/цифры/дефисы) или явный task_id");
				}
				task_id = `${project}/${today()}-${slug}`;
			} else if (!task_id.startsWith(`${project}/`)) {
				throw new Error(
					`task_id должен начинаться с "${project}/" — неймспейс проекта входит в id`,
				);
			}
			const projectRow = requireProject(project);
			const { policy } = policyForProject(projectRow);
			const requiredTitle = policy.enforce.draft_requires_artifact;
			if (requiredTitle) {
				const artifactTitle = renderArtifactTitle(requiredTitle, project);
				const has = db
					.prepare("SELECT 1 FROM artifacts WHERE project = ? AND title = ? LIMIT 1")
					.get(project, artifactTitle);
				if (!has) {
					throw new Error(
						`политика «${policy.name}» требует артефакт «${artifactTitle}» до постановки задач — создай его (record_artifact kind=spec, промпт bootstrap) или измени политику`,
					);
				}
			}
			const existing = getTaskStmt.get(task_id);
			if (existing && !["DRAFT", "REWORK"].includes(existing.status)) {
				throw new Error(
					`Задача ${task_id} уже в статусе ${existing.status} — редактировать нельзя, заведи новую`,
				);
			}
			// Намерение: взято этим пользователем и не закрыто человеком; проект
			// ведёт в его пространство (спека §9.2–9.3).
			const gate = await checkIntentGate("draft", intent_task_id ?? null);
			// Правка DRAFT или REWORK не меняет created_at задачи: после возврата
			// намерения облако считает её историей. Отказ не трогает увиденный
			// reopenedAt — иначе следующий delegate прошёл бы по «свежей» метке.
			if (existing && intent_task_id && gate?.view) {
				const seenReopened = readIntentMeta(db, draftReopenedKey(task_id, intent_task_id));
				if (seenReopened !== null && (gate.view.reopenedAt ?? "") !== seenReopened) {
					const when = formatWhen(gate.view.reopenedAt);
					const next = `draft_task с другим slug и intent_task_id: "${intent_task_id}"`;
					throw new Error(
						existing.status === "REWORK"
							? `попытка ${task_id} заведена до возврата намерения в инбокс (${when}) — облако считает её историей. Закрой её: mark_failed { task_id: "${task_id}", reason: "намерение возвращено в инбокс" }, затем заведи новую задачу: ${next}.`
							: `черновик ${task_id} заведён до возврата намерения в инбокс (${when}) — он остаётся в журнале как история. Заведи новую задачу: ${next}.`,
					);
				}
			}
			await checkProjectBinding(projectRow, gate?.view);
			// Связка с намерением — свободный payload события: схема БД не меняется,
			// облачный транслятор прочитает intent_task_id при материализации.
			const drafted = emit(task_id, "TaskDrafted", {
				project,
				title,
				task_text,
				...(intent_task_id ? { intent_task_id } : {}),
			});
			if (intent_task_id && gate?.fromCloud) {
				writeIntentMeta(db, draftReopenedKey(task_id, intent_task_id), gate.view.reopenedAt ?? "");
			}
			return drafted;
		},
	},
	{
		name: "delegate",
		description: describe("delegate"),
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string" },
				executor: { type: "string", description: "grok / codex / subagent / inline" },
			},
			required: ["task_id", "executor"],
		},
		handler: ({ task_id, executor }) =>
			emitWithIntentGate(task_id, "Delegated", "delegate", { executor }),
	},
	{
		name: "submit_report",
		description: describe("report"),
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string" },
				report: { type: "string", description: "Полный текст отчёта исполнителя" },
				duration_minutes: {
					type: "number",
					minimum: 1,
					maximum: 1440,
					description:
						"Сколько минут заняла работа (необязательно): если передано, облако считает время AI по ней",
				},
			},
			required: ["task_id", "report"],
		},
		handler: ({ task_id, report, duration_minutes }) => {
			// tool-args проверяет только базовый тип: целость и диапазон — здесь, до события.
			if (duration_minutes !== undefined && duration_minutes !== null) {
				if (
					!Number.isInteger(duration_minutes) ||
					duration_minutes < 1 ||
					duration_minutes > 1440
				) {
					throw new Error("duration_minutes — целое число минут от 1 до 1440; отчёт не записан");
				}
				return emitWithIntentGate(task_id, "ReportSubmitted", "report", {
					report,
					duration_minutes,
				});
			}
			return emitWithIntentGate(task_id, "ReportSubmitted", "report", { report });
		},
	},
	{
		name: "accept",
		description: describe("accept"),
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string" },
				evidence: {
					type: "string",
					description:
						"Подтверждение приёмки: хэш коммита/мержа, ссылка на прогон CI, вывод тестов",
				},
				outcome: { type: "string", description: "accepted (default) | accepted-with-fixes" },
			},
			required: ["task_id"],
		},
		handler: async ({ task_id, evidence, outcome = "accepted" }) => {
			const task = getTaskStmt.get(task_id);
			if (!task) throw new Error(`Задача ${task_id} не найдена`);
			const trimmed = typeof evidence === "string" ? evidence.trim() : "";
			const { policy } = policyForProject(requireProject(task.project));
			if (policy.enforce.accept_requires_evidence && !trimmed) {
				const hint = policy.guidance.accept.trim();
				throw new Error(
					`политика «${policy.name}» требует подтверждение приёмки: передай evidence (хэш коммита, ссылка на прогон).` +
						(hint ? `\n\n${hint}` : ""),
				);
			}
			return emitWithIntentGate(task_id, "Accepted", "accept", {
				outcome,
				...(trimmed ? { evidence: trimmed } : {}),
			});
		},
	},
	{
		name: "request_rework",
		description:
			"Вернуть задачу на доработку (событие ReworkRequested), из REPORTED. Дальше — новая delegate.",
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string" },
				reason: { type: "string", description: "Что именно не так (по итогам верификации)" },
			},
			required: ["task_id", "reason"],
		},
		handler: ({ task_id, reason }) =>
			emitWithIntentGate(task_id, "ReworkRequested", "rework", { reason }),
	},
	{
		name: "mark_failed",
		description: "Закрыть задачу как проваленную (событие Failed), из DELEGATED/REPORTED/REWORK.",
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string" },
				reason: { type: "string" },
			},
			required: ["task_id", "reason"],
		},
		handler: ({ task_id, reason }) => emit(task_id, "Failed", { reason }),
	},
	{
		name: "drop_task",
		description:
			"Отказаться от черновика (событие Dropped), только из DRAFT. Задача остаётся в истории и находится search_precedents; вернуть нельзя — передумали, заведи новую задачу и свяжи relates.",
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string" },
				reason: { type: "string", description: "Почему отказываемся (обязательно)" },
			},
			required: ["task_id", "reason"],
		},
		handler: ({ task_id, reason }) => {
			const text = String(reason ?? "").trim();
			if (!text) throw new Error("drop_task: нужна причина отказа (reason)");
			return emit(task_id, "Dropped", { reason: text });
		},
	},
	{
		name: "record_incident",
		description:
			"Записать грабли/урок (событие IncidentRecorded). Для инцидентов вне конкретной задачи " +
			"task_id можно опустить.",
		inputSchema: {
			type: "object",
			properties: {
				description: { type: "string", description: "Что случилось" },
				lesson: { type: "string", description: "Как обходить впредь" },
				task_id: { type: "string" },
			},
			required: ["description", "lesson"],
		},
		handler: ({ description, lesson, task_id = "_general" }) => {
			appendEvent(task_id, "IncidentRecorded", JSON.stringify({ description, lesson }));
			return { recorded: true, task_id, description, lesson };
		},
	},
	{
		name: "record_release",
		description:
			"Записать выпуск (событие Released): что уехало на прод в проекте. Пишет любой процесс выкатки после того, как изменения на проде. items — свободные строки (slug фич или что угодно), журнал их с задачами не сверяет; ref — коммит или тег выкатки. После sync облако рассылает уведомление о выпуске. Передай notes — название и фразу «что нового» на каждый пункт: облако соберёт из них понятное сообщение о выпуске. В облаке закрывает открытый (или замороженный) релиз пространства: фичи выкатки попадают в релиз, следующий открывается сам.",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Зарегистрированный проект журнала" },
				items: {
					type: "array",
					items: { type: "string" },
					description: "Что выкачено: slug фич или свободные строки",
				},
				ref: { type: "string", description: "Коммит или тег выкатки" },
				summary: { type: "string", description: "Короткое пояснение (необязательно)" },
				notes: {
					type: "array",
					description:
						"Для людей, на каждый пункт items: название и одна фраза, что изменилось для пользователя (до 160 символов). Из них облако собирает сообщение о выпуске в Telegram; у фичи с карточкой в облаке название берётся из карточки, фраза — отсюда. Без notes пункт покажется slug'ом.",
					items: {
						type: "object",
						properties: {
							item: { type: "string", description: "Пункт из items" },
							title: {
								type: "string",
								description: "Название для людей, напр. «Трекер Umami на actari.dev»",
							},
							note: { type: "string", description: "Одна фраза «что нового»" },
						},
						required: ["item", "title"],
					},
				},
			},
			required: ["project", "items"],
		},
		handler: ({ project, items, ref, summary, notes }) => {
			requireProject(project);
			const list = [
				...new Set(
					(Array.isArray(items) ? items : [])
						.map((item) => String(item ?? "").trim())
						.filter(Boolean),
				),
			];
			if (list.length === 0)
				throw new Error("record_release: нужен хотя бы один пункт выпуска (items)");
			const payload = { project, items: list };
			const refText = String(ref ?? "").trim();
			const summaryText = String(summary ?? "").trim();
			if (refText) payload.ref = refText;
			if (summaryText) payload.summary = summaryText;
			const known = new Set(list);
			const seen = new Set();
			const noteList = [];
			(Array.isArray(notes) ? notes : []).forEach((entry, index) => {
				const item = String(entry?.item ?? "").trim();
				const title = String(entry?.title ?? "").trim();
				if (!known.has(item))
					throw new Error(`record_release: notes[${index}].item «${item}» нет в items`);
				if (!title) throw new Error(`record_release: notes[${index}].title пуст`);
				if (seen.has(item)) return;
				seen.add(item);
				const note = String(entry?.note ?? "").trim();
				noteList.push(note ? { item, title, note } : { item, title });
			});
			if (noteList.length > 0) payload.notes = noteList;
			appendEvent("_general", "Released", JSON.stringify(payload));
			const { seq } = db
				.prepare("SELECT seq FROM events WHERE type = 'Released' ORDER BY seq DESC LIMIT 1")
				.get();
			return { recorded: true, seq, task_id: "_general", ...payload };
		},
	},
	{
		name: "link_tasks",
		description:
			"Связать задачи (событие TaskLinked, направленно from → to). kind: continues " +
			"(«from — продолжение to»; для продолжения заводи НОВУЮ задачу и линкуй на старую), " +
			"relates, blocks («from блокирует to»), discovered_from («from найдена в ходе to»).",
		inputSchema: {
			type: "object",
			properties: {
				from_task_id: { type: "string" },
				to_task_id: { type: "string" },
				kind: { type: "string", description: "continues | relates | blocks | discovered_from" },
			},
			required: ["from_task_id", "to_task_id", "kind"],
		},
		handler: ({ from_task_id, to_task_id, kind }) => {
			if (!["continues", "relates", "blocks", "discovered_from"].includes(kind)) {
				throw new Error("kind: continues | relates | blocks | discovered_from");
			}
			if (from_task_id === to_task_id) throw new Error("Задача не может ссылаться на себя");
			for (const id of [from_task_id, to_task_id]) {
				if (!getTaskStmt.get(id)) throw new Error(`Задача ${id} не найдена`);
			}
			appendEvent(from_task_id, "TaskLinked", JSON.stringify({ to_task_id, kind }));
			return db
				.prepare("SELECT from_task, to_task, kind, at FROM task_links WHERE from_task = ?")
				.all(from_task_id);
		},
	},
	{
		name: "log_usage",
		description:
			"Записать токены AI по задаче (событие UsageRecorded): расход исполнителя или приёмки. " +
			"Статус задачи не меняет; допустимо из любого статуса, кроме DRAFT. Числа — только из результата " +
			"субагента или вывода запуска, не на глаз. Лучше всего передать session { client, id }: " +
			"сервер сам найдёт токены по id, который вернул клиент (Claude Code — agentId субагента или " +
			'session_id, opencode — id из <task id="ses_…">, Codex — thread_id или task_name из ' +
			"spawn_agent). Или usage_file: сервер посчитает токены из транскрипта Claude Code (JSONL), " +
			"вывода `claude -p --output-format json`, `opencode run --format json` или " +
			"`codex exec --json`. Либо total_tokens, либо разбивка (input/output/cache), либо " +
			"usage_file, либо session — один источник на вызов. role: executor — исполнитель, " +
			"acceptance — приёмка. " +
			"source: subagent — субагент/форк Claude Code, headless — внешний исполнитель по профилю.",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Зарегистрированный проект задачи" },
				task_id: { type: "string" },
				role: { type: "string", description: "executor | acceptance" },
				source: { type: "string", description: "subagent | headless" },
				model: { type: "string", description: "Модель (из usage_file, если не передана)" },
				usage_file: {
					type: "string",
					description:
						"Путь к файлу запуска: транскрипт субагента (~/.claude/projects/…/subagents/agent-<id>.jsonl), вывод claude -p --output-format json, opencode run --format json или codex exec --json. Числа считает сервер.",
				},
				session: {
					type: "object",
					description:
						"Сессия клиента, токены которой сервер найдёт сам: { client: claude-code | opencode | codex, id }. claude-code — agentId субагента или session_id; opencode — id сессии ses_…; codex — thread_id (UUID) или task_name субагента (/root/…). Числа считает сервер.",
					properties: {
						client: { type: "string", description: "claude-code | opencode | codex" },
						id: { type: "string" },
					},
					required: ["client", "id"],
				},
				total_tokens: { type: "number", description: "Всего токенов (целое ≥ 0)" },
				input_tokens: { type: "number" },
				output_tokens: { type: "number" },
				cache_read_tokens: { type: "number" },
				cache_write_tokens: { type: "number" },
				cost_usd: { type: "number", description: "Стоимость по данным клиента (≥ 0)" },
			},
			required: ["project", "task_id", "role", "source"],
		},
		handler: ({ project, task_id, role, source, model, usage_file, session, ...numbers }) => {
			if (!["executor", "acceptance"].includes(role)) {
				throw new Error("role: executor | acceptance; токены не записаны");
			}
			if (!["subagent", "headless"].includes(source)) {
				throw new Error("source: subagent | headless; токены не записаны");
			}
			// tool-args проверяет только базовый тип: целость и знак — здесь, до события.
			for (const field of USAGE_TOKEN_FIELDS) {
				const value = numbers[field];
				if (value === undefined || value === null) continue;
				if (!Number.isInteger(value) || value < 0) {
					throw new Error(`${field} — целое число токенов ≥ 0; токены не записаны`);
				}
			}
			const cost = numbers.cost_usd;
			if (cost !== undefined && cost !== null && (!Number.isFinite(cost) || cost < 0)) {
				throw new Error("cost_usd — число ≥ 0; токены не записаны");
			}
			const given = USAGE_TOKEN_FIELDS.filter(
				(field) => numbers[field] !== undefined && numbers[field] !== null,
			);
			const hasFile = typeof usage_file === "string" && usage_file.trim() !== "";
			const hasSession = session !== undefined && session !== null;
			const hasNumbers = given.length > 0 || (cost !== undefined && cost !== null);
			if ((hasFile ? 1 : 0) + (hasSession ? 1 : 0) + (hasNumbers ? 1 : 0) > 1) {
				throw new Error(
					"числа, usage_file и session вместе нельзя — один источник; токены не записаны",
				);
			}
			if (!hasFile && !hasSession && given.length === 0) {
				throw new Error(
					"нужны session, usage_file, total_tokens или разбивка токенов; токены не записаны",
				);
			}
			const task = getTaskStmt.get(task_id);
			if (!task) throw new Error(`Задача ${task_id} не найдена`);
			if (task.status === "DRAFT") {
				throw new Error(
					`UsageRecorded недопустим из статуса DRAFT: токены пишут после делегирования; токены не записаны`,
				);
			}
			if (task.project !== project) {
				throw new Error(
					`проект «${project}» не совпадает с проектом задачи «${task.project}»; токены не записаны`,
				);
			}
			const payload = { project, role, source };
			if (hasFile || hasSession) {
				let parsed;
				try {
					parsed = hasFile ? parseUsageFile(usage_file) : findUsageBySession(session);
				} catch (err) {
					throw new Error(
						`${hasFile ? "usage_file" : "session"}: ${err.message}; токены не записаны`,
					);
				}
				const { format, model: fileModel, cost_usd, total_tokens, ...tokens } = parsed;
				const resolvedModel = model || fileModel;
				if (resolvedModel) payload.model = resolvedModel;
				Object.assign(payload, tokens);
				// итог клиента (Codex) важнее суммы полей, если он есть
				payload.total_tokens =
					total_tokens ??
					tokens.input_tokens +
						tokens.output_tokens +
						tokens.cache_read_tokens +
						tokens.cache_write_tokens;
				if (cost_usd !== undefined) payload.cost_usd = cost_usd;
				payload.usage_format = format;
			} else {
				if (model) payload.model = model;
				for (const field of USAGE_TOKEN_FIELDS) {
					if (numbers[field] !== undefined && numbers[field] !== null) {
						payload[field] = numbers[field];
					}
				}
				if (payload.total_tokens === undefined) {
					payload.total_tokens = USAGE_BREAKDOWN_FIELDS.reduce(
						(sum, field) => sum + (payload[field] ?? 0),
						0,
					);
				}
				if (cost !== undefined && cost !== null) payload.cost_usd = cost;
			}
			appendEvent(task_id, "UsageRecorded", JSON.stringify(payload));
			return {
				recorded: true,
				task_id,
				role,
				total_tokens: payload.total_tokens,
				usage: summarizeUsage(task_id),
			};
		},
	},
	{
		name: "record_artifact",
		description:
			"Зафиксировать артефакт: спеку, план, ADR, решение или заметку (событие ArtifactRecorded). " +
			"Повторная запись с тем же title = новая версия (старая остаётся в истории). " +
			"kind=adr — архитектурное решение, которое дорого отменить: выбор модели данных, библиотеки, " +
			"протокола, границы модулей. Тело — markdown с разделами «## Контекст», «## Решение» " +
			"(обязательны), «## Последствия», «## Альтернативы» (по желанию); без «Контекста» и «Решения» " +
			"запись отклоняется. Привяжи ADR к задаче через task_id: так облако положит его в документы " +
			"фичи. Повторная запись с тем же title обновляет тот же ADR.",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string" },
				kind: {
					type: "string",
					description:
						"spec | plan | adr | decision | note | doc. adr — архитектурное решение в формате " +
						"«Контекст / Решение / Последствия / Альтернативы» (первые два раздела обязательны)",
				},
				title: { type: "string" },
				body: { type: "string", description: "Полный текст артефакта (markdown)" },
				task_id: {
					type: "string",
					description: "Опциональная привязка к задаче журнала (для adr — чтобы облако нашло фичу)",
				},
			},
			required: ["project", "kind", "title", "body"],
		},
		handler: ({ project, kind, title, body, task_id = "_general" }) => {
			if (!["spec", "plan", "adr", "decision", "note", "doc"].includes(kind)) {
				throw new Error("kind: spec | plan | adr | decision | note | doc");
			}
			requireProject(project);
			if (kind === "adr") {
				const adr = parseAdrSections(body);
				if (!adr.context || !adr.decision) throw new Error(ADR_FORMAT_HINT);
			}
			appendEvent(task_id, "ArtifactRecorded", JSON.stringify({ project, kind, title, body }));
			return db
				.prepare(
					"SELECT id, task_id, project, kind, title, at FROM artifacts ORDER BY id DESC LIMIT 1",
				)
				.get();
		},
	},
	{
		name: "get_artifact",
		description: "Полный текст артефакта по id (id даёт search_precedents / list_artifacts).",
		inputSchema: {
			type: "object",
			properties: { id: { type: "number" } },
			required: ["id"],
		},
		handler: ({ id }) => {
			const a = db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id);
			if (!a) throw new Error(`Артефакт ${id} не найден`);
			return a;
		},
	},
	{
		name: "list_artifacts",
		description:
			"Список артефактов с фильтрами по проекту/типу/задаче (без тела — только заголовки).",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string" },
				kind: { type: "string", description: "spec | plan | adr | decision | note | doc" },
				task_id: { type: "string" },
				limit: { type: "number", description: "default 20" },
			},
		},
		handler: ({ project, kind, task_id, limit = 20 }) => {
			const cond = [];
			const args = [];
			if (project) {
				cond.push("project = ?");
				args.push(project);
			}
			if (kind) {
				cond.push("kind = ?");
				args.push(kind);
			}
			if (task_id) {
				cond.push("task_id = ?");
				args.push(task_id);
			}
			const where = cond.length ? `WHERE ${cond.join(" AND ")}` : "";
			return db
				.prepare(
					`SELECT id, task_id, project, kind, title, at FROM artifacts ${where} ORDER BY id DESC LIMIT ?`,
				)
				.all(...args, limit);
		},
	},
	{
		name: "connect",
		description:
			"Подключить журнал к облаку Actari (или к своему on-premise через url): проверяет связь (GET курсора с токеном) и при успехе " +
			"сам пишет sync.json рядом с базой — ручная настройка не нужна. Токен личный: один токен " +
			"покрывает все пространства пользователя, журнал раскладывается по ним согласно sync_scope. " +
			"journal_id по умолчанию собирается из имени пользователя и машины. Повторный connect " +
			"перезаписывает конфиг (осознанная смена облака/токена); чтобы ДОБАВИТЬ вторую цель, а не " +
			"заменить текущую, передай alias — журнал будет пушиться во все цели сразу. " +
			"При ошибке связи конфиг не трогается.",
		inputSchema: {
			type: "object",
			properties: {
				url: {
					type: "string",
					description:
						"Базовый URL инстанса: не указан — управляемое облако Actari; свой on-premise — напр. https://wh.acme.internal (можно с префиксом прокси). Пути эндпоинтов сервер добавит сам",
				},
				token: { type: "string", description: "Личный MCP-токен (Bearer)" },
				journal_id: {
					type: "string",
					description: "Имя журнала (default: <username>-<hostname>, нормализованное)",
				},
				alias: {
					type: "string",
					description:
						"Имя цели в конфиге. Задан — цель добавляется к уже настроенным (журнал " +
						"поедет во все); не задан — конфиг перезаписывается как раньше",
				},
			},
			required: ["token"],
		},
		handler: async ({ url, token, journal_id, alias }) => {
			const journalId = journal_id ?? defaultJournalId();
			if (!/^[a-z0-9-]+$/.test(journalId)) {
				return `не подключено: journal_id «${journalId}» — допустимы только строчные латинские буквы, цифры и дефисы`;
			}
			// На вход — базовый адрес инстанса; пути эндпоинтов знает сервер.
			// Полный URL журнала-синка тоже принимаем: так писали до 0.8.1.
			let baseUrl;
			let cursorUrl;
			try {
				baseUrl = normalizeBaseUrl(resolveCloudUrl({ url }));
				cursorUrl = new URL(syncUrlFromBase(baseUrl));
			} catch {
				return `не подключено: некорректный url «${url}»`;
			}
			cursorUrl.searchParams.set("journalId", journalId);
			let res;
			try {
				res = await fetch(cursorUrl, {
					headers: {
						authorization: `Bearer ${token}`,
						"cache-control": "no-store",
						pragma: "no-cache",
					},
				});
			} catch (err) {
				const code = err.cause?.code ?? err.message;
				// Частый случай on-premise: сертификат внутреннего CA.
				const hint = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(String(code))
					? " — похоже на самоподписанный сертификат; укажите корневой сертификат через NODE_EXTRA_CA_CERTS=/path/to/ca.pem"
					: "";
				return `не подключено: ${cursorUrl.origin} недоступен (${code})${hint}`;
			}
			if (!res.ok) {
				const reason =
					res.status === 401
						? "токен не принят (невалидный или отозванный)"
						: res.status === 403
							? "доступ запрещён"
							: "облако отвергло запрос";
				return `не подключено: HTTP ${res.status} — ${reason}. Конфиг не записан.`;
			}
			let workspaces;
			try {
				workspaces = parseWorkspaces(await res.json());
			} catch {
				return `не подключено: ${cursorUrl.origin} ответил не-JSON (это точно адрес инстанса Actari?). Конфиг не записан.`;
			}
			if (!workspaces) {
				return "не подключено: облако не вернуло workspaces (несовместимая версия сервера). Конфиг не записан.";
			}
			// Конфиг: одна цель — плоский вид (как до многоцелевого синка), несколько —
			// {targets: [...]}. Цель с тем же alias (или тем же url+журналом)
			// заменяется, остальные остаются на месте.
			const existing = readSyncConfigFile({ dbPath: DB_PATH });
			const existingTargets = Array.isArray(existing?.targets)
				? existing.targets.filter((t) => t && typeof t === "object" && !Array.isArray(t))
				: existing?.url || existing?.token || existing?.journalId
					? [existing]
					: [];
			const fresh = { ...(alias ? { alias } : {}), url: baseUrl, token, journalId };
			let config;
			if (alias || existingTargets.length > 1 || Array.isArray(existing?.targets)) {
				const sameTarget = (t, index) =>
					alias
						? targetAlias(t, index) === alias
						: t.url === baseUrl && (t.journalId ?? journalId) === journalId;
				const kept = existingTargets.filter((t, index) => !sameTarget(t, index));
				config = { targets: [...kept, fresh] };
			} else {
				config = { url: baseUrl, token, journalId };
			}
			const configPath = writeSyncConfig({ dbPath: DB_PATH, config });
			scheduleAutoPush();
			// Токен личный: показать, какие пространства он открывает, — иначе
			// человек не узнает, куда вообще может уехать журнал.
			const spaces =
				workspaces.length === 0
					? "пространств у пользователя нет — журнал пока никуда не поедет"
					: `пространства: ${workspaces.map((w) => `${w.slug} (курсор ${w.lastSeq})`).join(", ")}`;
			const searchCfg = embeddingsConfig();
			let connected = `подключено: журнал ${journalId}, ${spaces}, конфиг ${configPath}\n${searchModeLine(searchCfg)}${searchCfg.reason ? ` (${searchCfg.reason})` : ""}`;
			if (config.targets) {
				// Целей стало несколько — человек должен видеть, куда теперь едет журнал.
				const aliases = config.targets.map((t, index) => targetAlias(t, index)).join(", ");
				connected += `\nцелей синка: ${config.targets.length} (${aliases}) — журнал поедет во все`;
			}
			// Журнал один на машину: сказать про область надо здесь, а не после
			// того, как чужие задачи уже уехали (или молча не уехало ничего).
			const registry = db.prepare("SELECT name, cloud_workspace_id FROM projects").all();
			if (workspaces.length === 1) {
				const scope = resolveSyncScope({
					projects: registry,
					workspaceId: workspaces[0].id,
					workspaceCount: 1,
				});
				if (!scope.projects && registry.length > 1) {
					return (
						`${connected}\nвнимание: область синка не задана — в пространство ${workspaces[0].slug} уедут ВСЕ ` +
						`проекты журнала (${registry.map((p) => p.name).join(", ")}). ` +
						"Ограничить: sync_scope { projects: [...] }."
					);
				}
			} else if (workspaces.length > 1 && registry.length > 0) {
				const mapped = registry.filter((p) => p.cloud_workspace_id);
				if (mapped.length === 0) {
					return (
						`${connected}\nвнимание: пространств несколько, а область синка не задана — ` +
						"журнал НИКУДА не поедет, пока проекты не привязаны: " +
						"sync_scope { workspace: <slug>, projects: [...] }."
					);
				}
			}
			return connected;
		},
	},
	{
		name: "sync_scope",
		description:
			"Область синка: какие проекты журнала в какое пространство уезжают. Токен личный, " +
			"пространств у пользователя может быть несколько — привязка называет пространство " +
			'его SLUG\'ом: sync_scope { workspace: "dom-pro", projects: [...] } (список ' +
			"пространств спрашивается у облака, id руками знать не нужно). Пустой массив " +
			"projects снимает привязку к этому пространству. Параметр target выбирает СЕРВЕР " +
			"при нескольких целях синка (алиас из sync.json). Без аргументов — показать по " +
			"каждому серверу пространства пользователя и какие проекты в какое уедут. " +
			"Локальный журнал один на машину и хранит все проекты сразу — без области при " +
			"нескольких пространствах журнал никуда не поедет.",
		inputSchema: {
			type: "object",
			properties: {
				projects: {
					type: "array",
					items: { type: "string" },
					description:
						"Имена зарегистрированных проектов, которые синкаются в это пространство. " +
						"Пустой массив снимает привязку со всех проектов этого пространства.",
				},
				workspace: {
					type: "string",
					description:
						"Slug пространства, к которому привязываются проекты (из списка облака). " +
						"Не нужен, если пространство одно.",
				},
				target: {
					type: "string",
					description:
						"Цель синка (СЕРВЕР): алиас из sync.json или её url. Не нужен, если цель одна.",
				},
			},
		},
		handler: async ({ projects, workspace, target }) => {
			const targets = loadSyncTargets({ dbPath: DB_PATH });
			if (targets.length === 0) return "синк не настроен (нет sync.json) — сначала connect";

			// Список пространств локально знать неоткуда — спрашиваем каждое облако.
			const entries = [];
			for (const t of targets) {
				entries.push({ target: t, cursor: await fetchCursor({ config: t }) });
			}

			// Отчёт по одному серверу: строка на каждое пространство пользователя.
			const describe = (entry) => {
				const registry = db.prepare("SELECT name, cloud_workspace_id FROM projects").all();
				const workspaces = entry.cursor.workspaces ?? [];
				if (workspaces.length === 0) {
					return ["пространств у пользователя нет — журналу некуда ехать"];
				}
				return workspaces.map((ws) => {
					const scope = resolveSyncScope({
						projects: registry,
						workspaceId: ws.id,
						workspaceCount: workspaces.length,
					});
					const source =
						scope.source === "env"
							? "ACTARI_SYNC_PROJECTS"
							: scope.source === "mapping"
								? "маппинг cloud_workspace_id"
								: "область не задана";
					if (!scope.projects) {
						return `${ws.slug}: ВСЕ проекты (${source})`;
					}
					const names = [...scope.projects].join(", ") || "(пусто — не уедет ничего)";
					return `${ws.slug}: ${names} (${source})`;
				});
			};

			if (Array.isArray(projects)) {
				// Привязка всегда к ОДНОМУ пространству одного сервера.
				let chosen;
				if (typeof target === "string" && target.trim()) {
					const needle = target.trim().toLowerCase();
					chosen = entries.find(
						(e) =>
							e.target.alias.toLowerCase() === needle ||
							(e.target.url ?? "").toLowerCase() === needle,
					);
					if (!chosen) {
						throw new Error(
							`Цель «${target}» не найдена. Доступные: ${entries.map((e) => e.target.alias).join(", ")}`,
						);
					}
				} else if (entries.length === 1) {
					chosen = entries[0];
				} else {
					throw new Error(
						`Целей синка несколько — укажи target: ${entries.map((e) => e.target.alias).join(", ")}`,
					);
				}

				if (chosen.cursor.error) {
					return `не удалось спросить облако (${chosen.target.alias}): ${chosen.cursor.error}`;
				}
				const workspaces = chosen.cursor.workspaces ?? [];
				if (workspaces.length === 0) {
					return "у пользователя нет пространств в этом облаке — привязывать не к чему";
				}
				// Пространство называется slug'ом — id человеку знать не нужно.
				let chosenWs;
				if (typeof workspace === "string" && workspace.trim()) {
					const needle = workspace.trim().toLowerCase();
					chosenWs = workspaces.find(
						(ws) => ws.slug.toLowerCase() === needle || ws.id === workspace.trim(),
					);
					if (!chosenWs) {
						throw new Error(
							`Пространство «${workspace}» не найдено. Доступные: ${workspaces.map((ws) => ws.slug).join(", ")}`,
						);
					}
				} else if (workspaces.length === 1) {
					chosenWs = workspaces[0];
				} else {
					throw new Error(
						`Пространств несколько — укажи workspace: ${workspaces.map((ws) => ws.slug).join(", ")}`,
					);
				}

				const known = db.prepare("SELECT name, root_path, cloud_workspace_id FROM projects").all();
				const byName = new Map(known.map((p) => [p.name, p]));
				const missing = projects.filter((name) => !byName.has(name));
				if (missing.length > 0) {
					throw new Error(
						`Не зарегистрированы: ${missing.join(", ")} (list_projects покажет реестр)`,
					);
				}
				// Маппинг живёт в проекции projects, а она наполняется событиями:
				// меняем его перерегистрацией, а не правкой таблицы.
				// Снятие привязки — пустая строка, а не null: триггер схемы делает
				// coalesce(excluded, старое), то есть null трактует как «не трогать»
				// (так register_project без cloud_workspace_id не стирает маппинг).
				// Чужие пространства не трогаем: снимаем только привязку к текущему —
				// именно поэтому соседнее пространство не теряет свои проекты.
				const wanted = new Set(projects);
				for (const project of known) {
					const targetWorkspace = wanted.has(project.name)
						? chosenWs.id
						: project.cloud_workspace_id === chosenWs.id
							? ""
							: project.cloud_workspace_id;
					if ((targetWorkspace ?? null) === (project.cloud_workspace_id ?? null)) continue;
					appendEvent(
						"_general",
						"ProjectRegistered",
						JSON.stringify({
							name: project.name,
							root_path: project.root_path,
							cloud_workspace_id: targetWorkspace,
						}),
					);
				}
			}

			const footer =
				"Привязать проекты: sync_scope { workspace: <slug>, projects: [...] }" +
				(entries.length > 1 ? " (+ target: <алиас> для выбора сервера)" : "") +
				".\nОбщие события (task_id = _general) и ProjectRegistered при активной области не отправляются.";

			// Один сервер — плоский отчёт по пространствам.
			if (entries.length === 1) {
				const [entry] = entries;
				if (entry.cursor.error) return `не удалось спросить облако: ${entry.cursor.error}`;
				const lines = describe(entry).map((line) => `- ${line}`);
				return `область синка (пространства пользователя):\n${lines.join("\n")}\n${footer}`;
			}

			const blocks = entries.map((entry) => {
				if (entry.cursor.error) {
					return `- ${entry.target.alias} (${entry.target.url}): облако недоступно — ${entry.cursor.error}`;
				}
				const lines = describe(entry).map((line) => `    - ${line}`);
				return `- ${entry.target.alias} (${entry.target.url}):\n${lines.join("\n")}`;
			});
			return `область синка по целям (${entries.length}):\n${blocks.join("\n")}\n${footer}`;
		},
	},
	{
		name: "sync",
		description:
			"Принудительно отправить журнал в облако (push, только вверх): GET курсор → " +
			"POST события с seq > курсора. Конфиг: sync.json рядом с базой (url, token, journalId) " +
			"либо env ACTARI_SYNC_URL/TOKEN/JOURNAL_ID. Без конфига синк выключен.",
		inputSchema: { type: "object", properties: {} },
		handler: async () => {
			const targets = loadSyncTargets({ dbPath: DB_PATH });
			if (targets.length === 0) return "синк не настроен (нет sync.json)";
			const result = await pushJournal({ dbPath: DB_PATH, targets });
			for (const target of result.targets) {
				for (const warning of target.warnings ?? []) pushNotice(syncWarningText(warning));
			}
			const policyLine = describePull(await pullWorkspacePolicies());
			const withPolicy = (text) => (policyLine ? `${text}\n${policyLine}` : text);
			if (targets.length === 1) {
				const [only] = result.targets;
				if (only.error) return withPolicy(`ошибка синка: ${only.error}`);
				const workspaces = only.workspaces ?? [];
				if (workspaces.length === 0) {
					return withPolicy("отправлено 0 событий: у пользователя нет пространств");
				}
				if (workspaces.length === 1) {
					return withPolicy(`отправлено ${only.pushed} событий, курсор ${only.lastSeq}`);
				}
				// Несколько пространств: сводка по каждому — упавшее не должно
				// прятаться за успехом соседнего.
				const wsLines = workspaces.map((ws) =>
					ws.error
						? `- ${ws.slug}: ошибка — ${ws.error}`
						: `- ${ws.slug}: отправлено ${ws.pushed} событий, курсор ${ws.lastSeq}`,
				);
				return withPolicy(
					`пространств ${workspaces.length}, отправлено ${only.pushed} событий:\n${wsLines.join("\n")}`,
				);
			}
			// Несколько целей: сводка по каждой — упавшая цель не должна прятаться
			// за успехом соседней.
			const lines = result.targets.map((t) =>
				t.error
					? `- ${t.alias}: ошибка синка — ${t.error}`
					: `- ${t.alias}: отправлено ${t.pushed} событий, курсор ${t.lastSeq}`,
			);
			const failed = result.targets.filter((t) => t.error).length;
			const head = failed
				? `целей ${result.targets.length}, из них с ошибкой ${failed}:`
				: `целей ${result.targets.length}, все успешно:`;
			return withPolicy(`${head}\n${lines.join("\n")}`);
		},
	},
	{
		name: "inbox",
		description:
			"Инбокс намерений из облака: мои и свободные задачи фич в работе, мои первыми, по приоритету " +
			"(pull: облако только отдаёт список, забирается через take). Токен личный — у каждой строки видно " +
			"пространство и проект журнала, привязанный к нему. При нескольких целях синка собирается со всех.",
		inputSchema: { type: "object", properties: {} },
		handler: async () => {
			const targets = loadSyncTargets({ dbPath: DB_PATH, log: () => {} });
			if (targets.length === 0) return "инбокс не настроен (нет sync.json)";
			const usable = targets.filter((target) => target.url && target.token);
			if (usable.length === 0) return "инбокс не настроен: в конфиге синка нужны url и token";
			const items = new Map();
			const errors = [];
			for (const target of usable) {
				const label = usable.length > 1 ? `${target.alias}: ` : "";
				try {
					const res = await fetch(inboxUrlFromBase(target.url), {
						headers: { authorization: `Bearer ${target.token}` },
						signal: AbortSignal.timeout(INBOX_TIMEOUT),
					});
					if (!res.ok) {
						errors.push(`${label}HTTP ${res.status}`);
						continue;
					}
					const body = await res.json();
					for (const item of Array.isArray(body?.items) ? body.items : []) {
						if (!items.has(item.id)) items.set(item.id, item);
					}
				} catch (err) {
					errors.push(`${label}${err.message}`);
				}
			}
			if (items.size === 0) {
				return errors.length > 0
					? `ошибка инбокса: ${errors.join("; ")}`
					: "инбокс пуст: 0 намерений";
			}
			const lines = [...items.values()].map((item) =>
				formatInboxItem(item, projectsOfWorkspace(item.workspace?.id)),
			);
			const tail = errors.length > 0 ? `\n\nчасть целей не ответила: ${errors.join("; ")}` : "";
			return `${items.size} намерений:\n${lines.join("\n")}\n\nЗабрать: take { task_id: <id> }.${tail}`;
		},
	},
	{
		name: "take",
		description:
			"Забрать намерение из инбокса облака (атомарно; повторный take своего — тот же контекст). " +
			"Отвечает болванкой для draft_task: контекст фичи, текст намерения, критерии приёмки с версией, " +
			"приоритет, проект журнала этого пространства, intent_task_id. Чужое, отменённое или из фичи " +
			"не в работе — отказ с причиной. Дальше: search_precedents → draft_task (с intent_task_id) → delegate → …",
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string", description: "Id облачного Task-намерения (из inbox)" },
			},
			required: ["task_id"],
		},
		handler: async ({ task_id }) => {
			const targets = loadSyncTargets({ dbPath: DB_PATH, log: () => {} });
			if (targets.length === 0) return "инбокс не настроен (нет sync.json)";
			if (!targets.some((target) => target.url && target.token)) {
				return "инбокс не настроен: в конфиге синка нужны url и token";
			}
			const errors = [];
			let forbidden = false;
			for (const target of orderedTargets(readIntentCache(db, task_id)?.target_url)) {
				let res;
				try {
					res = await fetch(inboxUrlFromBase(target.url), {
						method: "POST",
						headers: {
							authorization: `Bearer ${target.token}`,
							"content-type": "application/json",
						},
						body: JSON.stringify({ taskId: task_id }),
						signal: AbortSignal.timeout(INBOX_TIMEOUT),
					});
				} catch (err) {
					errors.push(err.message);
					continue;
				}
				// Намерение живёт в одной из целей: 404 — ищем в следующей.
				if (res.status === 404) continue;
				if (res.status === 403) {
					forbidden = true;
					continue;
				}
				let body = null;
				try {
					body = await res.json();
				} catch {
					body = null;
				}
				if (res.status === 409) return formatTakeRejection(task_id, body);
				if (!res.ok || !body?.context) {
					errors.push(`HTTP ${res.status}`);
					continue;
				}
				// Увиденные критерии — те, что отдал take: смена до draft даст разницу.
				if (body.intent?.id) {
					writeIntentView(db, { target, view: body.intent, markSeen: true });
				}
				return formatTakeContext(body, projectsOfWorkspace(body.context.workspace?.id));
			}
			if (errors.length > 0) return `ошибка take: ${errors.join("; ")}`;
			if (forbidden) return "ошибка take: HTTP 403 — намерение из пространства, где ты не участник";
			return `намерение ${task_id} не найдено в облаке`;
		},
	},
	{
		name: "intent_status",
		description:
			"Состояние облачного намерения: выведенное состояние и факт журнала, ручное решение человека " +
			"(отменено / сделано вручную) с автором и комментарием, исполнитель, приоритет, критерии приёмки " +
			"с версией и разницей с тем, что ты уже видел. Помечает критерии увиденными — после этого accept " +
			"по новым критериям пройдёт. task_id — id намерения или журнальной задачи (project/…).",
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string", description: "Id намерения облака или задачи журнала" },
			},
			required: ["task_id"],
		},
		handler: async ({ task_id }) => {
			const intentTaskId = String(task_id).includes("/") ? intentOfJournalTask(task_id) : task_id;
			if (!intentTaskId) {
				throw new Error(
					`задача журнала ${task_id} не связана с намерением (в TaskDrafted нет intent_task_id)`,
				);
			}
			const found = await lookupIntent(intentTaskId);
			if (found.unsupported) return "облако не поддерживает состояние намерений — обнови облако";
			if (found.offline) return "синк не настроен — состояние намерения узнать не у кого (connect)";
			if (found.missing) return `намерение ${intentTaskId} не найдено в облаке`;
			if (found.deleted) return formatIntentDeleted(intentTaskId, found.deleted);
			if (!found.view) {
				return `состояние намерения ${intentTaskId} не проверено: облако недоступно (${found.unavailable}), кэша нет`;
			}
			const text = formatIntentStatus(found.view, {
				seen: seenOf(found.cached),
				cachedAt: found.target ? null : found.cached?.fetched_at,
			});
			if (found.target) {
				writeIntentView(db, { target: found.target, view: found.view, markSeen: true });
			}
			return text;
		},
	},
	{
		name: "release_intent",
		description:
			"Отпустить взятое намерение обратно в инбокс облака. Нельзя, пока по нему есть живые попытки " +
			"в журнале (DELEGATED / REPORTED / REWORK) — сначала mark_failed. Черновик не мешает: облако " +
			"отсекает прежние попытки. note — причина, её увидит команда.",
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string", description: "Id намерения облака" },
				note: { type: "string", description: "Причина (необязательно)" },
			},
			required: ["task_id"],
		},
		handler: async ({ task_id, note }) => {
			const attempts = db
				.prepare(
					`SELECT t.task_id, t.status FROM tasks t
					 WHERE EXISTS (SELECT 1 FROM events e WHERE e.task_id = t.task_id AND e.type = 'TaskDrafted'
					               AND json_extract(e.payload, '$.intent_task_id') = ?)
					 ORDER BY t.task_id`,
				)
				.all(task_id);
			const live = attempts.filter((row) =>
				["DELEGATED", "REPORTED", "REWORK"].includes(row.status),
			);
			if (live.length > 0) {
				throw new Error(
					`нельзя отпустить намерение ${task_id}: есть живые попытки в журнале — ${live.map((row) => `${row.task_id} (${row.status})`).join(", ")}. Сначала закрой их: mark_failed { task_id, reason }.`,
				);
			}
			const targets = orderedTargets(readIntentCache(db, task_id)?.target_url);
			if (targets.length === 0) return "синк не настроен (нет sync.json)";
			const errors = [];
			for (const target of targets) {
				const result = await postIntentRelease({
					target,
					intentTaskId: task_id,
					note: note ?? null,
					timeoutMs: INTENT_TIMEOUT,
				});
				if (result.kind === "ok") {
					const intent = result.body?.intent;
					if (intent?.id) writeIntentView(db, { target, view: intent, markSeen: false });
					const drafts = attempts.filter((row) => row.status === "DRAFT");
					const tail =
						drafts.length > 0
							? `\nчерновик ${drafts.map((row) => row.task_id).join(", ")} остаётся в журнале — облако считает его историей`
							: "";
					return `намерение «${intent?.title ?? task_id}» отпущено в инбокс${tail}`;
				}
				if (result.kind === "rejected" || result.kind === "forbidden") {
					return formatReleaseRejection(task_id, result);
				}
				if (result.kind === "unsupported") {
					markIntentsUnsupported();
					return "облако не поддерживает release_intent (старая версия сервера)";
				}
				if (result.kind === "unavailable") errors.push(result.error);
			}
			return errors.length > 0
				? `ошибка release_intent: ${errors.join("; ")}`
				: `намерение ${task_id} не найдено в облаке`;
		},
	},
	{
		name: "publish_intent",
		description:
			"Опубликовать бриф в облако: создаёт или обновляет фичу (текст — бриф) и её намерение (критерии) " +
			"по ключу (project, slug) в пространстве проекта. Повтор обновляет, дублей нет; карточку, закрытую " +
			"вручную, не пересоздаёт. intent_task_id — привязать бриф к намерению из inbox вместо создания. " +
			"Отказ не мешает локальному флоу. Дальше: /feature → take <id намерения>.",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Проект журнала (с cloud_workspace_id)" },
				slug: {
					type: "string",
					description: "Slug брифа/фичи — ключ идемпотентности вместе с project",
				},
				title: { type: "string", description: "Заголовок фичи" },
				text: { type: "string", description: "Бриф целиком → описание фичи" },
				acceptance_criteria: { type: "string", description: "Критерии готовности из брифа" },
				intent_task_id: {
					type: "string",
					description: "Id намерения из inbox — привязать, не создавать",
				},
			},
			required: ["project", "slug", "title", "text", "acceptance_criteria"],
		},
		handler: async ({ project, slug, title, text, acceptance_criteria, intent_task_id }) => {
			const row = requireProject(project);
			if (!row.cloud_workspace_id) {
				throw new Error(
					`проект ${project} не привязан к облаку (register_project с cloud_workspace_id или sync_scope) — локальный флоу продолжается`,
				);
			}
			const targets = orderedTargets(
				intent_task_id ? readIntentCache(db, intent_task_id)?.target_url : null,
			);
			if (targets.length === 0) {
				throw new Error(
					"облако не настроено (нет sync.json / token) — локальный флоу продолжается",
				);
			}
			const body = {
				workspaceId: row.cloud_workspace_id,
				project,
				slug,
				title,
				text,
				acceptanceCriteria: acceptance_criteria,
				intentTaskId: intent_task_id ?? null,
			};
			const errors = [];
			let missing = false;
			for (const target of targets) {
				const result = await postIntentPublish({ target, body, timeoutMs: INBOX_TIMEOUT });
				if (result.kind === "ok") {
					// Автор критериев — сам агент: они увидены, accept по ним не споткнётся.
					if (result.body.intent?.id) {
						writeIntentView(db, {
							target,
							view: result.body.intent,
							markSeen: true,
						});
					}
					return formatPublishResult(result.body);
				}
				if (result.kind === "forbidden") continue;
				if (result.kind === "not_found") {
					missing = true;
					continue;
				}
				if (result.kind === "rejected")
					throw new Error(formatPublishRejection({ project, slug }, result.body));
				// Не markIntentsUnsupported: старое облако без POST /intents может уметь GET /intents/[id].
				if (result.kind === "unsupported")
					throw new Error("облако не поддерживает publish_intent (старая версия сервера)");
				if (result.kind === "invalid") {
					const first = result.issues[0];
					throw new Error(
						`облако отклонило publish_intent: ${first ? `${(first.path ?? []).join(".")}: ${first.message}` : "неверный запрос"}`,
					);
				}
				errors.push(result.error);
			}
			if (errors.length > 0) {
				throw new Error(
					`облако недоступно: ${errors.join("; ")}; повторите publish_intent позже — бриф локально записан`,
				);
			}
			if (missing) throw new Error(`намерение ${intent_task_id} не найдено в облаке`);
			throw new Error(
				`нет доступа к пространству ${row.cloud_workspace_id} ни в одной цели синка (403)`,
			);
		},
	},
	{
		name: "feature_questions",
		description:
			"Вопросы AI-продакта по фиче из облака: по каждому id, статус (открыт / отвечен / снят), текст, " +
			"ссылка на вкладку фичи и ветка ответов «автор (источник): текст». Фича задаётся ключом " +
			"(project, slug) — тем же, что у publish_intent. Только чтение. Ответить — answer_question.",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Проект журнала (с cloud_workspace_id)" },
				slug: { type: "string", description: "Slug фичи (ключ вместе с project)" },
			},
			required: ["project", "slug"],
		},
		handler: async ({ project, slug }) => {
			const { target, row } = featureQuestionsTarget(project);
			const result = await getFeatureQuestions({
				target,
				workspaceId: row.cloud_workspace_id,
				project,
				slug,
				timeoutMs: INBOX_TIMEOUT,
			});
			if (result.kind === "ok") return formatFeatureQuestions({ project, slug }, result.body);
			throw new Error(featureQuestionsFailure("feature_questions", row, result));
		},
	},
	{
		name: "system_map",
		description:
			"Карта системы пространства из облака (C4: система, контейнеры, компоненты, сущности домена) " +
			"текстом. Без element/level/query — контекст и контейнеры. element — ключ элемента: описание, " +
			"технологии, состав, связи в обе стороны, источники. level — все элементы уровня. query — поиск " +
			"по словам запроса (имя, описание, технологии). Приоритет: element, затем query, затем level. " +
			"Элемент с пометкой «по истории — проверьте» не подтверждён человеком. Только чтение; карту " +
			"собирают и правят на странице «Система» в облаке.",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Проект журнала (с cloud_workspace_id)" },
				element: { type: "string", description: "Ключ элемента карты, например backend_api" },
				level: {
					type: "string",
					enum: ["context", "container", "component", "entity"],
					description: "Уровень: context, container, component или entity (сущности домена)",
				},
				query: { type: "string", description: "Слова для поиска по карте" },
			},
			required: ["project"],
		},
		handler: async ({ project, element, level, query }) => {
			if (level !== undefined && !SYSTEM_MAP_LEVELS.includes(level)) {
				throw new Error(
					`level: ожидается одно из ${SYSTEM_MAP_LEVELS.join(" | ")}, получено «${level}»`,
				);
			}
			const { target, row } = featureQuestionsTarget(project);
			const result = await getSystemMap({
				target,
				workspaceId: row.cloud_workspace_id,
				project,
				element,
				level,
				query,
				timeoutMs: INBOX_TIMEOUT,
			});
			if (result.kind === "ok") return result.text;
			throw new Error(systemMapFailure(project, row, result));
		},
	},
	{
		name: "architecture_review",
		description:
			"Разбор фичи AI-архитектором из облака для раздела «## Архитектура» спеки: затронутые " +
			"компоненты и сущности карты системы, действующие ADR, конфликты, риски. Это ограничения " +
			"для плана, вопросов архитектору разбор не создаёт. Ровно одно из: slug — сохранённый разбор опубликованной " +
			"фичи (текст фичи изменился или разбора нет — облако ставит свежий в очередь, ответ «поставлен в " +
			"очередь», повторите через минуту); text — синхронный разбор черновика брифа без записи (до " +
			"полутора минут). Нет карты системы, AI выключен или облако недоступно — вернёт строку " +
			"«Архитектура: <причина>» (или текст про карту), не ошибку: работу продолжайте без блока. " +
			"Только чтение.",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Проект журнала (с cloud_workspace_id)" },
				slug: { type: "string", description: "Slug опубликованной фичи (ключ вместе с project)" },
				text: { type: "string", description: "Текст черновика брифа для разбора без записи" },
				title: { type: "string", description: "Название фичи для text (необязательно)" },
			},
			required: ["project"],
		},
		handler: async ({ project, slug, text, title }) => {
			const hasSlug = typeof slug === "string" && slug.trim() !== "";
			const hasText = typeof text === "string" && text.trim() !== "";
			if (hasSlug === hasText) {
				throw new Error(
					hasSlug
						? "architecture_review: передайте либо slug, либо text, не оба сразу"
						: "architecture_review: нужен ровно один из параметров — slug (опубликованная фича) или text (черновик брифа)",
				);
			}
			return architectureAnswer("architecture_review", project, ({ target, row }) =>
				hasSlug
					? getArchitectureReview({
							target,
							workspaceId: row.cloud_workspace_id,
							project,
							slug: slug.trim(),
							timeoutMs: INBOX_TIMEOUT,
						})
					: postArchitectureReview({
							target,
							workspaceId: row.cloud_workspace_id,
							project,
							text,
							title,
						}),
			);
		},
	},
	{
		name: "architecture_check",
		description:
			"Для приёмки: действующие ADR элементов карты, которых касается задача журнала, — с текстом " +
			"«Решения» и строкой «Искать в диффе: …» (идентификаторы из решения), плюс открытые вопросы " +
			"архитектора и открытые расхождения прошлых приёмок фичи. Без AI: сверку с диффом делаете вы, " +
			"итог — строка architecture: вердикта. Проект берётся из префикса task_id (project/…). Нет карты " +
			"или облако недоступно — вернёт строку «Архитектура: <причина>», приёмку продолжайте без блока. " +
			"Только чтение.",
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string", description: "Id задачи журнала вида project/дата-slug" },
			},
			required: ["task_id"],
		},
		handler: async ({ task_id }) => {
			const slash = typeof task_id === "string" ? task_id.indexOf("/") : -1;
			if (slash <= 0) {
				throw new Error(
					`architecture_check: task_id вида project/дата-slug, получено «${task_id ?? ""}»`,
				);
			}
			const project = task_id.slice(0, slash);
			return architectureAnswer("architecture_check", project, ({ target, row }) =>
				getArchitectureCheck({
					target,
					workspaceId: row.cloud_workspace_id,
					project,
					taskId: task_id,
					timeoutMs: INBOX_TIMEOUT,
				}),
			);
		},
	},
	{
		name: "answer_question",
		description:
			"Ответить на вопрос AI-продакта по фиче: текст попадает в ветку вопроса, вопрос становится " +
			"«отвечен». Ответ подписывается владельцем токена с пометкой «через MCP». Фича — ключ " +
			"(project, slug), question_id — из feature_questions. Снятый вопрос или вопрос другой фичи " +
			"облако отклоняет с причиной.",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Проект журнала (с cloud_workspace_id)" },
				slug: { type: "string", description: "Slug фичи (ключ вместе с project)" },
				question_id: { type: "string", description: "Id вопроса из feature_questions" },
				text: { type: "string", description: "Текст ответа" },
			},
			required: ["project", "slug", "question_id", "text"],
		},
		handler: async ({ project, slug, question_id, text }) => {
			const { target, row } = featureQuestionsTarget(project);
			const result = await postFeatureQuestionAnswer({
				target,
				body: {
					workspaceId: row.cloud_workspace_id,
					project,
					slug,
					questionId: question_id,
					text,
				},
				timeoutMs: INBOX_TIMEOUT,
			});
			if (result.kind === "ok") return formatAnswerResult(question_id, result.body.question);
			throw new Error(featureQuestionsFailure("answer_question", row, result));
		},
	},
	{
		name: "handoff_feature",
		description:
			"Сдать принятую фичу до выпуска — тот же переход, что кнопка «Сдать фичу»: статус DONE, " +
			"карточка в «Готовых», в истории событие с источником MCP. Фича — ключ (project, slug) " +
			"или feature (id намерения либо ключ задачи); ровно одно из двух. Незакрытая задача или " +
			"невыполненные условия — отказ с причиной, ничего не меняется; повторный вызов для сданной " +
			"фичи ничего не пишет. Выпуск на прод регистрирует отдельно record_release.",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Проект журнала (с cloud_workspace_id)" },
				slug: { type: "string", description: "Slug фичи (ключ вместе с project)" },
				feature: {
					type: "string",
					description: "Id намерения или ключ задачи (ACT-12) вместо slug",
				},
				note: {
					type: "string",
					description: "Заметка к сдаче (до 2000 символов) — в историю фичи",
				},
			},
			required: ["project"],
		},
		handler: async ({ project, slug, feature, note }) => {
			if (Boolean(slug) === Boolean(feature)) {
				throw new Error("handoff_feature: нужно ровно одно из slug и feature");
			}
			const { target, row } = featureQuestionsTarget(project);
			const body = slug
				? { workspaceId: row.cloud_workspace_id, project, slug }
				: { workspaceId: row.cloud_workspace_id, feature };
			if (note) body.note = note;
			const result = await postFeatureHandoff({ target, body, timeoutMs: INBOX_TIMEOUT });
			if (result.kind === "ok") return formatHandoffResult(result.body);
			if (result.kind === "blocked") throw new Error(formatHandoffBlocked(result.body));
			throw new Error(featureQuestionsFailure("handoff_feature", row, result));
		},
	},
	{
		name: "record_check_result",
		description:
			"Сохранить результат проверки в облаке и получить id и ссылку. Укажите feature_id либо task_id. Нужен токен WRITE. При повторе сохраните submission_key и содержимое, для нового прогона выберите новый ключ. Запись не меняет статус и тест-план.",
		inputSchema: {
			type: "object",
			properties: {
				...checkCardFields,
				submission_key: { type: "string", description: "Уникальный ключ отправки, например UUID" },
				title: { type: "string" },
				outcome: { type: "string", enum: ["PASSED", "FAILED", "BLOCKED"] },
				blocks: {
					type: "array",
					description:
						"Блоки по порядку. Нужен текст. Снимки PNG, JPEG, WebP в base64 без префикса, до 5 МиБ каждый и 10 МиБ суммарно.",
					items: {
						oneOf: [
							{
								type: "object",
								properties: { type: { const: "text" }, text: { type: "string" } },
								required: ["type", "text"],
								additionalProperties: false,
							},
							{
								type: "object",
								properties: { type: { const: "image" }, base64: { type: "string" } },
								required: ["type", "base64"],
								additionalProperties: false,
							},
						],
					},
				},
				environment: { type: "string" },
				build: { type: "string", description: "Сборка или коммит" },
				test_plan_item_id: { type: "string", description: "Id существующего тест-кейса" },
			},
			required: ["submission_key", "title", "outcome", "blocks"],
		},
		handler: async (args) => {
			const card = checkCard(args);
			const { submission_key, title, outcome, blocks, environment, build, test_plan_item_id } =
				args;
			// Проверка tool-args покрывает только верхний уровень. В облако
			// передаём исключительно текст и байты выбранных снимков.
			let total = 0;
			for (const block of blocks) {
				if (block && Object.keys(block).length === 2) {
					if (block.type === "text" && typeof block.text === "string") continue;
					if (block.type === "image" && typeof block.base64 === "string" && block.base64) {
						const size = Buffer.byteLength(block.base64, "base64");
						total += size;
						if (size > 5 * 1024 * 1024 || total > 10 * 1024 * 1024)
							throw new Error("Допустимо до 5 МиБ на снимок и 10 МиБ суммарно");
						if (Buffer.from(block.base64, "base64").toString("base64") === block.base64) continue;
					}
				}
				throw new Error("Допустимы только текст и содержимое снимка в base64");
			}
			return requestChecks(args.target, card, {
				submissionKey: submission_key,
				title,
				outcome,
				blocks,
				environment,
				build,
				testPlanItemId: test_plan_item_id,
			});
		},
	},
	{
		name: "list_check_results",
		description:
			"Прочитать историю проверок карточки в облаке от новых к старым. Укажите feature_id либо task_id.",
		inputSchema: { type: "object", properties: checkCardFields },
		handler: async (args) => requestChecks(args.target, checkCard(args)),
	},
	{
		name: "get_check_result",
		description:
			"Открыть одну проверку по её id в облаке. Ссылки на снимки требуют входа в Actari.",
		inputSchema: {
			type: "object",
			properties: { target: checkCloud, result_id: { type: "string" } },
			required: ["result_id"],
		},
		handler: async ({ target, result_id }) => requestChecks(target, { resultId: result_id }),
	},

	{
		name: "log_time",
		description:
			"Списать время на задачу в облаке — от имени владельца токена, как «Списать время» в карточке. " +
			"task_id — id задачи облака либо id задачи журнала (берётся её намерение, intent_task_id). " +
			"hours — часы числом (1.5 = 1 ч 30 мин), минимум 15 минут; date — ГГГГ-ММ-ДД, по умолчанию сегодня. " +
			"Пишет только в облако, локальный журнал не меняется; без доступа к облаку — ошибка.",
		inputSchema: {
			type: "object",
			properties: {
				task_id: {
					type: "string",
					description: "Id задачи облака или задачи журнала (с intent_task_id)",
				},
				hours: { type: "number", description: "Часы, больше 0: 1.5 = 1 ч 30 мин" },
				date: { type: "string", description: "Дата списания ГГГГ-ММ-ДД, по умолчанию сегодня" },
				note: { type: "string", description: "Комментарий к списанию" },
			},
			required: ["task_id", "hours"],
		},
		handler: async ({ task_id, hours, date, note }) => {
			if (!(hours > 0)) {
				throw new Error("hours должно быть числом больше 0 (часы, например 1.5); время не списано");
			}
			if (date !== undefined && date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
				throw new Error("date — дата в формате ГГГГ-ММ-ДД; время не списано");
			}
			let cloudTaskId = task_id;
			if (task_id.includes("/")) {
				cloudTaskId = intentOfJournalTask(task_id);
				if (!cloudTaskId) {
					throw new Error(
						`Задача журнала ${task_id} не связана с задачей облака (нет intent_task_id) — время не списано`,
					);
				}
			}
			const targets = orderedTargets(readIntentCache(db, cloudTaskId)?.target_url);
			if (targets.length === 0) {
				throw new Error(
					"Облако не подключено (нет sync.json) — log_time пишет только в облако, локально ничего не записано. Подключи: connect",
				);
			}
			const body = {
				taskId: cloudTaskId,
				minutes: Math.round(hours * 60),
				date: date ?? today(),
				...(typeof note === "string" && note !== "" ? { note } : {}),
			};
			const errors = [];
			let forbidden = false;
			let unsupported = false;
			// Задача живёт в одной из целей: 404 — следующая.
			for (const target of targets) {
				const result = await postWorkLog({ target, body, timeoutMs: INBOX_TIMEOUT });
				if (result.kind === "ok") return formatWorkLogResult(result.body);
				if (result.kind === "invalid") {
					throw new Error(result.error ?? "облако отклонило списание: неверный запрос");
				}
				if (result.kind === "deleted") {
					throw new Error(
						`${deletedReasonText(result.reason)}: ${cloudTaskId} в облаке удалена — время не списано`,
					);
				}
				if (result.kind === "forbidden") forbidden = true;
				else if (result.kind === "unsupported") unsupported = true;
				else if (result.kind === "unavailable") errors.push(result.error);
			}
			if (forbidden) {
				throw new Error(
					"Нет прав списывать время на задачу (токен только для чтения или роль наблюдателя)",
				);
			}
			if (errors.length > 0) {
				throw new Error(`Облако недоступно: ${errors.join("; ")} — время не списано`);
			}
			if (unsupported) {
				throw new Error(
					"облако не поддерживает log_time (старая версия сервера) — время не списано",
				);
			}
			throw new Error(`Задача ${cloudTaskId} не найдена в облаке — время не списано`);
		},
	},
	{
		name: "get_policy",
		description:
			"Эффективная политика проекта: правила постановки, отчёта и приёмки (enforce + guidance " +
			"по актам draft/delegate/report/accept) и откуда она взята — пространство, проект, default или lenient.",
		inputSchema: {
			type: "object",
			properties: { project: { type: "string" } },
			required: ["project"],
		},
		handler: ({ project }) => policyForProject(requireProject(project)),
	},
	{
		name: "set_policy",
		description:
			"Задать локальную политику: без project — default для всех локальных проектов, с project — " +
			"для одного. Тело — целиком (schemaVersion, name, enforce, guidance). Для проекта, привязанного " +
			"к пространству облака, отказ: его политика правится в настройках пространства.",
		inputSchema: {
			type: "object",
			properties: {
				project: { type: "string", description: "Имя проекта; пусто — default" },
				policy: { type: "object", description: "Тело политики (см. get_policy)" },
			},
			required: ["policy"],
		},
		handler: ({ project, policy }) => {
			const errors = validatePolicyBody(policy);
			if (errors.length > 0) throw new Error(`политика невалидна:\n- ${errors.join("\n- ")}`);
			const body = normalizePolicyBody(policy);
			const file = readPolicy();
			let written = "default";
			if (project) {
				const row = requireProject(project);
				if (row.cloud_workspace_id) {
					throw new Error(
						`проект "${project}" привязан к пространству ${row.cloud_workspace_id} — его политика правится в настройках пространства, локально не переопределяется`,
					);
				}
				file.projects[project] = body;
				written = `project:${project}`;
			} else {
				file.default = body;
			}
			const path = writePolicyFile({ dbPath: DB_PATH, file });
			return { written, path };
		},
	},
	{
		name: "get_task",
		description:
			"Состояние задачи, хронология событий (тип и время), связи и артефакты. Задание, отчёт и payload событий — только с full: true.",
		inputSchema: {
			type: "object",
			properties: {
				task_id: { type: "string" },
				full: { type: "boolean", description: "true — задание, отчёт и payload событий целиком" },
			},
			required: ["task_id"],
		},
		handler: async ({ task_id, full = false }) => {
			const task = getTaskStmt.get(task_id);
			if (!task) throw new Error(`Задача ${task_id} не найдена`);
			const events = db
				.prepare("SELECT seq, type, payload, at FROM events WHERE task_id = ? ORDER BY seq")
				.all(task_id);
			const links = {
				outgoing: db
					.prepare("SELECT to_task, kind FROM task_links WHERE from_task = ?")
					.all(task_id),
				incoming: db
					.prepare("SELECT from_task, kind FROM task_links WHERE to_task = ?")
					.all(task_id),
			};
			const artifacts = db
				.prepare("SELECT id, kind, title, at FROM artifacts WHERE task_id = ?")
				.all(task_id);
			const intentTaskId = intentOfJournalTask(task_id);
			const intent = intentTaskId ? await summarizeIntent(intentTaskId) : null;
			const usage = summarizeUsage(task_id);
			const extra = { ...(intent ? { intent } : {}), ...(usage ? { usage } : {}) };
			if (full) return { task, events, links, artifacts, ...extra };
			return {
				task: compactTask(task),
				events: events.map(({ seq, type, at }) => ({ seq, type, at })),
				links,
				artifacts,
				...extra,
			};
		},
	},
	{
		name: "list_tasks",
		description: "Список задач журнала с фильтрами по статусу/проекту.",
		inputSchema: {
			type: "object",
			properties: {
				status: {
					type: "string",
					description: "DRAFT | DELEGATED | REPORTED | ACCEPTED | REWORK | FAILED | DROPPED",
				},
				project: { type: "string" },
				limit: { type: "number", description: "default 20" },
			},
		},
		handler: ({ status, project, limit = 20 }) => {
			const cond = [];
			const args = [];
			if (status) {
				cond.push("status = ?");
				args.push(status);
			}
			if (project) {
				cond.push("project = ?");
				args.push(project);
			}
			const where = cond.length ? `WHERE ${cond.join(" AND ")}` : "";
			return db
				.prepare(
					`SELECT task_id, project, title, status, outcome, executor, updated_at
					 FROM tasks ${where} ORDER BY updated_at DESC LIMIT ?`,
				)
				.all(...args, limit);
		},
	},
];

// ============ инструкция сервера и промпты (слеш-команды) ============

const PROTOCOL_INSTRUCTIONS = `Журнал задач для AI-агентов (event sourcing поверх SQLite).
Статусы: DRAFT → DELEGATED → REPORTED → ACCEPTED | REWORK (→ DELEGATED…) | FAILED; черновик можно закрыть отказом: DRAFT → DROPPED (drop_task, с причиной).
Семантика: REPORTED — заявка исполнителя «считаю, что готово»; ACCEPTED — подтверждено проверкой. Это разные факты: заявленное не выдаётся за сделанное.
Проекты регистрируются в реестре (register_project: имя-неймспейс + root_path + маппинг на пространство в облаке); задачи и артефакты принимаются только для зарегистрированных.
Артефакты (spec/plan/adr/decision/note/doc) версионируются: повторная запись с тем же title = новая версия.
Продолжение закрытой задачи — новая задача + link_tasks kind=continues; найденная по ходу работа — новая задача + discovered_from. Rework-цикл живёт только внутри незакрытой задачи.
Статусы меняются только через события журнала (инструменты), не через базу.
Намерения облака: inbox → take → draft_task с intent_task_id. Человек может отменить, закрыть или забрать намерение и поменять критерии — сервер откажет в акте и скажет почему; intent_status показывает состояние, release_intent отпускает взятое. Фича из локального флоу: publish_intent { project, slug, title, text, acceptance_criteria } создаёт или обновляет в облаке фичу с намерением (ключ project+slug), дальше take.
Карта системы пространства (C4 и домен): system_map { project, element?, level?, query? } — уровень, элемент со связями или поиск; только чтение, собирается в облаке на странице «Система».
Архитектор: architecture_review { project, slug | text } — разбор фичи для раздела «## Архитектура» спеки (затронутые элементы карты, действующие ADR, конфликты, риски) по опубликованной фиче или по черновику брифа; architecture_check { task_id } — действующие ADR затронутых элементов для приёмки (с маркерами «Искать в диффе»). Нет карты или AI выключен — ответ-строка «Архитектура: <причина>», работа продолжается без блока.
Сдать принятую фичу до выпуска: handoff_feature { project, slug | feature } — тот же переход, что кнопка «Сдать фичу»; выпуск — отдельно record_release.
Выпуск на прод — record_release (событие Released, не привязано к задаче) с notes — название и фраза «что нового» на каждый пункт; после sync облако рассылает уведомление.
${formatAgentPhrases()}`;

// Инструкции собираются на каждом initialize: политика и предупреждения — по
// текущему состоянию файла и базы, а не по снимку старта.
function buildInstructions() {
	const file = readPolicy();
	const lines = [
		PROTOCOL_INSTRUCTIONS,
		`Правила работы задаёт политика проекта — get_policy { project }; краткая версия встроена в описания инструментов (сейчас: «${pickStartupPolicy(file).name}»).`,
	];
	if (HTTP)
		lines.push(
			"Общий сервер. Определяй проект через resolve_project с абсолютным path. Для приоритета текущего проекта в search_precedents передавай cwd. Для фильтрации указывай project.",
		);
	const cloudProjects = db
		.prepare("SELECT name, cloud_workspace_id FROM projects WHERE cloud_workspace_id IS NOT NULL")
		.all();
	const missing = cloudProjects.filter((p) => !file.workspaces[p.cloud_workspace_id]?.body);
	if (missing.length > 0) {
		lines.push(
			`Внимание: политика пространства не загружена для проектов ${missing.map((p) => `"${p.name}"`).join(", ")} — действуют нейтральные правила (проверь connect / sync).`,
		);
	}
	const noPolicyAtAll =
		!file.default &&
		Object.keys(file.projects).length === 0 &&
		Object.keys(file.workspaces).length === 0;
	if (noPolicyAtAll) {
		const { n } = db
			.prepare("SELECT count(*) AS n FROM artifacts WHERE title LIKE 'Project baseline: %'")
			.get();
		if (n > 0) {
			lines.push(
				"Внимание: политика не задана, а в журнале есть артефакты «Project baseline: …» — похоже, проекты велись по строгой дисциплине. Задай политику через set_policy или в настройках пространства.",
			);
		}
	}
	return lines.join("\n");
}

const PROMPTS = [
	{
		name: "passport",
		description:
			"Collect the project passport (stack, checks, rules, recent commits), show it, and after a yes save it to the journal",
		arguments: [
			{
				name: "project",
				description: "Project name (empty: resolve from the current directory)",
				required: false,
			},
		],
		build: ({ project = "" }) => `Build or refresh the project passport.

Project: "${project}" (if empty, resolve it from the current directory with resolve_project; register_project if it is missing).

Step 1: collect_passport { root_path: <project root> } - read-only, never opens .env or keys.
Step 2: show the owner the result: the stack, checks, rules and the last commit. Ask ONE question: send this passport to the journal? Do not write anything before the answer.
Step 3: after a yes: record_artifact { project, kind: "doc", title: "passport: ${project || "<project>"}", body: <the markdown from step 1> }. The same title again creates a new version of the same record, not a second one.
Step 4: say that the passport is saved and which commit it is based on (last_commit).`,
	},
	{
		name: "tasks",
		description: "Показать журнал делегирования: задачи, поиск, инциденты",
		arguments: [
			{
				name: "filter",
				description:
					"Пусто = последние задачи; статус / проект / task_id / 'incidents' / ключевые слова",
				required: false,
			},
		],
		build: ({ filter = "" }) => `Покажи журнал делегирования Actari (инструменты mcp__actari__*).

Фильтр: "${filter}"

Разбор фильтра: пусто — list_tasks (последние 20); статус (DRAFT/DELEGATED/REPORTED/ACCEPTED/REWORK/FAILED/DROPPED, регистр не важен) — list_tasks по статусу; имя проекта — list_tasks по проекту (комбинируются); "incidents" — search_precedents/база: последние грабли (description + lesson); значение с "/" — get_task: карточка + история событий; иные слова — search_precedents.

Вывод: компактная таблица task_id | статус | исполнитель | outcome | обновлено (для карточки — поля + хронология). Пусто — так и сказать, без лишнего текста.`,
	},
	{
		name: "bootstrap",
		description:
			"Собрать артефакт, который политика проекта требует до постановки задач (get_policy → enforce.draft_requires_artifact)",
		arguments: [
			{
				name: "project",
				description: "Имя проекта (пусто — определить по текущему каталогу)",
				required: false,
			},
		],
		build: ({
			project = "",
		}) => `Собери артефакт, который политика проекта требует до постановки задач.

Проект: "${project}" (если пусто — определи по текущему каталогу / git remote).

Шаг 0: проект должен быть в реестре — list_projects; нет — register_project (имя-неймспейс, root_path = корень проекта на диске).
Шаг 1: get_policy { project } → enforce.draft_requires_artifact. Пусто — политика артефакта не требует: доложи и остановись.
Шаг 2: list_artifacts { project, kind: "spec" } — есть артефакт с этим заголовком и он актуален → доложи и обнови только устаревшее (record_artifact с тем же title = новая версия).
Шаг 3: нет — собери фактами, не предположениями. Что именно должно быть внутри, подсказывает guidance.draft той же политики. Зафиксируй ОДНИМ артефактом: record_artifact kind=spec, title — точно как требует политика, body — markdown.`,
	},
];

// ============ фоновый опрос намерений (спека 2026-09-14 §9.4) ============
// Только по намерениям, которые эта машина уже видела (кэш): изменения
// кладутся в очередь уведомлений и приходят в ответе следующего инструмента.

let pollInFlight = false;

async function pollIntentChanges() {
	if (intentsUnsupported || pollInFlight) return;
	if (!db.prepare("SELECT 1 FROM intent_cache LIMIT 1").get()) return;
	pollInFlight = true;
	try {
		const pageSize = Number(readEnv("CHANGES_PAGE")) || CHANGES_PAGE;
		const polled = new Set();
		for (const target of usableTargets()) {
			const key = changeFeedKey(target);
			if (polled.has(key)) continue;
			polled.add(key);
			let stored = readIntentMeta(db, key);
			let position = stored
				? JSON.parse(stored)
				: {
						since:
							readIntentMeta(db, `changes_since:${changeCloudUrl(target.url)}`) ??
							new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
						cursor: null,
					};
			for (let page = 0; page < 10; page++) {
				const result = await fetchIntentChanges({ target, ...position, timeoutMs: INTENT_TIMEOUT });
				if (result.kind === "unsupported") {
					markIntentsUnsupported();
					return;
				}
				if (result.kind === "invalid_cursor") {
					// Например, облако сменило секрет. Перечитаем с исходной даты.
					if (readIntentMeta(db, key) === stored)
						writeIntentMeta(db, key, JSON.stringify({ since: position.since, cursor: null }));
					break;
				}
				if (result.kind !== "ok") break;
				const next = nextChangePosition(result, position.since, pageSize);
				const updated = JSON.stringify(next.position);
				if (!saveChangePage(db, { key, stored, updated, target, items: result.items })) break;
				if (!next.more) break;
				stored = updated;
				position = next.position;
			}
		}
	} finally {
		pollInFlight = false;
	}
}

setInterval(() => {
	pollIntentChanges().catch((err) => {
		console.error(`actari: опрос намерений не прошёл: ${err.message}`);
	});
}, INTENT_POLL).unref();

// ============ JSON-RPC: общие обработчики для stdio и HTTP ============

async function handle(msg) {
	const { id, method, params } = msg;
	const respond = (result) => ({ jsonrpc: "2.0", id, result });
	const respondError = (message, code = -32000) => ({
		jsonrpc: "2.0",
		id,
		error: { code, message },
	});
	try {
		if (method === "initialize") {
			return respond({
				protocolVersion: params?.protocolVersion ?? "2024-11-05",
				capabilities: { tools: {}, prompts: {} },
				serverInfo: { name: "actari", version: PACKAGE_VERSION },
				instructions: buildInstructions(),
			});
		} else if (method === "prompts/list") {
			return respond({
				prompts: PROMPTS.map(({ name, description, arguments: args }) => ({
					name,
					description,
					arguments: args,
				})),
			});
		} else if (method === "prompts/get") {
			const prompt = PROMPTS.find((p) => p.name === params?.name);
			if (!prompt) throw new Error(`Неизвестный промпт: ${params?.name}`);
			return respond({
				description: prompt.description,
				messages: [
					{
						role: "user",
						content: { type: "text", text: prompt.build(params?.arguments ?? {}) },
					},
				],
			});
		} else if (method === "ping") {
			return respond({});
		} else if (method === "tools/list") {
			return respond({
				tools: TOOLS.map(({ name, description, inputSchema }) => ({
					name,
					description,
					inputSchema,
				})),
			});
		} else if (method === "tools/call") {
			const tool = TOOLS.find((t) => t.name === params?.name);
			if (!tool) throw new Error(`Неизвестный инструмент: ${params?.name}`);
			const args = params?.arguments ?? {};
			// Проверка required/type по inputSchema ДО handler: невалидный вызов
			// не должен породить событие (инцидент 2026-09-01: report_text вместо
			// report записал ReportSubmitted с пустым payload — отчёт потерян).
			const check = checkToolArguments(tool.inputSchema, args);
			if (check.missing.length || check.wrongType.length) {
				return respond({
					content: contentWithNotices(
						`Ошибка: ${formatToolArgumentsError(tool.name, tool.inputSchema, check)}`,
					),
					isError: true,
				});
			}
			try {
				const result = await tool.handler(args);
				const text =
					typeof result === "string" || tool.name === "get_bug_test_round_image"
						? result
						: JSON.stringify(result, null, 2);
				const content = contentWithNotices(text);
				if (check.unknown.length)
					content.push({
						type: "text",
						text: formatUnknownHint(tool.inputSchema, check.unknown),
					});
				return respond({ content });
			} catch (err) {
				return respond({
					content: contentWithNotices(`Ошибка: ${err.message}`),
					isError: true,
				});
			}
		} else {
			return respondError(`Unsupported method: ${method}`, -32601);
		}
	} catch (err) {
		return respondError(err instanceof Error ? err.message : String(err));
	}
}

if (HTTP) {
	const { startHttp } = await import("./http.mjs");
	startHttp(handle, DB_PATH);
} else {
	let buffer = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk) => {
		buffer += chunk;
		while (true) {
			const nl = buffer.indexOf("\n");
			if (nl === -1) break;
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line) continue;
			try {
				const msg = JSON.parse(line);
				if (msg?.id == null) continue;
				handle(msg).then((reply) => process.stdout.write(`${JSON.stringify(reply)}\n`));
			} catch {
				console.error("actari: непарсимая строка входа");
			}
		}
	});
	process.stdin.on("end", () => process.exit(0));
}
