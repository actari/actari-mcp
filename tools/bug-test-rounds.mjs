const string = { type: "string" };
const id = { ...string, minLength: 1, maxLength: 256 };
const version = { type: "integer", minimum: 0 };
const mode = { ...string, enum: ["PLAN", "QUICK"] };
const metadata = { environment: string, build: string };
const submission = {
	submission_key: {
		...id,
		description: "Уникальный ключ операции. При сбое повторите прежнюю команду с тем же ключом.",
	},
};
const active = { round_id: id };
const blocks = {
	type: "array",
	maxItems: 200,
	description:
		"По порядку. Снимки PNG, JPEG, WebP в base64 без префикса, до 5 МиБ каждый и 10 МиБ суммарно. Ширина в пикселях.",
	items: {
		oneOf: [
			{
				type: "object",
				properties: { type: { const: "text" }, text: string },
				required: ["type", "text"],
				additionalProperties: false,
			},
			{
				type: "object",
				properties: {
					type: { const: "image" },
					base64: string,
					width: { type: "integer", minimum: 1, maximum: 9999 },
				},
				required: ["type", "base64"],
				additionalProperties: false,
			},
		],
	},
};

function validateBlocks(items) {
	let total = 0;
	for (const item of items) {
		if (item?.type === "text" && typeof item.text === "string" && Object.keys(item).length === 2)
			continue;
		if (
			item?.type === "image" &&
			typeof item.base64 === "string" &&
			item.base64 &&
			Object.keys(item).every((key) => ["type", "base64", "width"].includes(key)) &&
			(item.width === undefined ||
				(Number.isInteger(item.width) && item.width >= 1 && item.width <= 9999))
		) {
			const size = Buffer.byteLength(item.base64, "base64");
			total += size;
			if (size > 5 * 1024 * 1024 || total > 10 * 1024 * 1024)
				throw new Error("Допустимо до 5 МиБ на снимок и 10 МиБ суммарно");
			if (Buffer.from(item.base64, "base64").toString("base64") === item.base64) continue;
		}
		throw new Error("Допустимы только текст и содержимое снимка в base64 с необязательной шириной");
	}
}

function validate(properties, args) {
	for (const [key, value] of Object.entries(args)) {
		if (!Object.hasOwn(properties, key) || value === null)
			throw new Error("Проверьте параметры команды");
		const field = properties[key];
		if (
			(field.enum && !field.enum.includes(value)) ||
			(field.type === "integer" &&
				(!Number.isSafeInteger(value) ||
					value < field.minimum ||
					(field.maximum !== undefined && value > field.maximum))) ||
			(field.minLength &&
				(!value.trim() || (field.maxLength !== undefined && value.length > field.maxLength)))
		)
			throw new Error(`Неверное значение поля ${key}`);
	}
	if (args.blocks) validateBlocks(args.blocks);
}

function checkCard(body, input) {
	if (
		typeof body?.taskId !== "string" ||
		!body.taskId ||
		(input && (input.taskId.trim() !== body.taskId || body.version <= input.expectedVersion)) ||
		!Number.isSafeInteger(body.version) ||
		body.version < 0 ||
		!Array.isArray(body.history) ||
		!(body.deferred === null || typeof body.deferred?.reason === "string")
	)
		throw new Error(
			"Облако не подтвердило состояние недочёта. Проверьте версию сервера и вызовите get_bug.",
		);
	return body;
}

function checkDecision(input) {
	if (/^[a-z][a-z0-9]{1,5}-\d{1,9}$/i.test(input.taskId.trim()))
		throw new Error("Укажите taskId из get_bug для записи по id.");
	const day = input.reviewOn;
	if (day !== undefined) {
		const date = new Date(day);
		if (
			!/^\d{4}-\d{2}-\d{2}$/.test(day) ||
			day.startsWith("0000") ||
			!Number.isFinite(date.getTime()) ||
			date.toISOString().slice(0, 10) !== day
		)
			throw new Error("Укажите существующую дату review_on в формате ГГГГ-ММ-ДД");
	}
}

export function bugTestRoundTools(target, request) {
	const read = ({ target, task_id, image_id }) => {
		const params = new URLSearchParams({ taskId: task_id });
		if (image_id) params.set("imageId", image_id);
		return request(target, `/api/mcp/read/bug-test-rounds?${params}`, undefined, Boolean(image_id));
	};
	function tool(name, description, fields, required, handler, selector = { task_id: id }) {
		const properties = { target, ...selector, ...fields };
		return {
			name,
			description,
			inputSchema: {
				type: "object",
				properties,
				required: [...Object.keys(selector), ...required],
				additionalProperties: false,
			},
			handler(args) {
				validate(properties, args);
				return handler(args);
			},
		};
	}
	function write(name, description, fields, required, action) {
		return tool(
			name,
			`${description} Нужен WRITE.`,
			{ ...submission, ...fields },
			["submission_key", ...required],
			async ({ target, ...fields }) => {
				// Только поля объявленной схемы. Канал и автор определяются в облаке.
				const input = Object.fromEntries(
					Object.entries(fields).map(([key, value]) => [
						key.replace(/_([a-z])/g, (_, c) => c.toUpperCase()),
						value,
					]),
				);
				input.action = typeof action === "string" ? action : action(input);
				if (action === "defer" || action === "resume") {
					checkDecision(input);
					return checkCard(await request(target, "/api/mcp/bug-deferral", input), input);
				}
				return request(target, "/api/mcp/bug-test-rounds", input);
			},
		);
	}
	return [
		tool(
			"get_bug",
			"Прочитать недочёт по id или ключу (ACT-12). Для записи используйте полученные taskId и version. В ответе есть статус, блокировка, отсрочка и история решений.",
			{},
			[],
			async ({ target, task_id }) =>
				checkCard(
					await request(
						target,
						`/api/mcp/read/bug-deferral?${new URLSearchParams({ taskId: task_id })}`,
					),
				),
		),
		tool(
			"list_deferred_bugs",
			"Найти отложенные недочёты пространства по slug. До 50 по убыванию номера. Для продолжения передайте nextBefore в before.",
			{ before: { type: "integer", minimum: 1, maximum: 999999999 } },
			[],
			async ({ target, workspace, before }) => {
				const params = new URLSearchParams({ workspace });
				if (before !== undefined) params.set("before", String(before));
				const result = await request(target, `/api/mcp/read/deferred-bugs?${params}`);
				if (
					!Array.isArray(result?.items) ||
					!(result.nextBefore === null || Number.isSafeInteger(result.nextBefore))
				)
					throw new Error("Облако не вернуло список. Проверьте версию сервера.");
				return result;
			},
			{ workspace: id },
		),
		write(
			"defer_bug",
			"Отложить недочёт с причиной. Передайте taskId и version из get_bug в task_id и expected_version. Необязательный день review_on (ГГГГ-ММ-ДД) не возобновляет работу автоматически.",
			{
				expected_version: version,
				reason: { ...string, minLength: 1 },
				review_on: { ...string, format: "date" },
			},
			["expected_version", "reason"],
			"defer",
		),
		write(
			"resume_bug",
			"Возобновить отложенный недочёт на прежнем этапе. Передайте taskId и version из get_bug в task_id и expected_version.",
			{ expected_version: version },
			["expected_version"],
			"resume",
		),
		tool(
			"get_bug_test_rounds",
			"Прочитать историю недочёта, проверки, версии, авторов и комментарии. Сначала новые раунды. Для оригинала используйте get_bug_test_round_image.",
			{},
			[],
			read,
		),
		tool(
			"get_bug_test_round_image",
			"Открыть оригинал снимка из истории недочёта.",
			{ image_id: id },
			["image_id"],
			read,
		),
		tool(
			"continue_bug_test_round",
			"Продолжить открытый раунд любого автора. Возвращает актуальную историю с кейсами и версиями, не создаёт запись.",
			{ round_id: id },
			["round_id"],
			async (args) => {
				const history = await read(args);
				const current = history.rounds[0];
				if (!current || current.id !== args.round_id || current.closedAt)
					throw new Error("CONFLICT — раунд недоступен для продолжения. Обновите историю.");
				return history;
			},
		),
		write(
			"transition_bug",
			"Взять недочёт в работу (work), передать на проверку (handoff) или заново открыть закрытый (reopen).",
			{ action: { ...string, enum: ["work", "handoff", "reopen"] } },
			["action"],
			(input) => input.action,
		),
		write(
			"start_bug_test_round",
			"Начать проверку по плану (PLAN) или без плана (QUICK). Для повтора заблокированной проверки передайте round_id завершённого раунда.",
			{ round_id: id, mode, ...metadata },
			["mode"],
			(input) => (input.roundId ? "retry" : "start"),
		),
		write(
			"update_bug_test_round",
			"Изменить окружение и сборку либо отдельно режим проверки. При CONFIRM запросите подтверждение перед confirm=true.",
			{ ...active, version, ...metadata, mode, confirm: { type: "boolean" } },
			["round_id", "version"],
			(input) => {
				const hasMetadata = input.environment !== undefined || input.build !== undefined;
				if (input.mode && !hasMetadata) return "mode";
				if (!input.mode && hasMetadata && input.confirm === undefined) return "metadata";
				throw new Error("Укажите окружение и/или сборку либо отдельно формат проверки");
			},
		),
		write(
			"mark_bug_test_case",
			"Отметить кейс раунда или единственную проверку QUICK. Передайте case_version из cases[].version. Для провала и блокировки добавьте текстовую причину.",
			{
				...active,
				case_id: id,
				case_version: version,
				status: { ...string, enum: ["PASSED", "FAILED", "BLOCKED", "UNCHECKED"] },
				blocks,
			},
			["round_id", "case_id", "case_version", "status"],
			"mark",
		),
		write(
			"comment_bug_test_round",
			"Добавить комментарий к раунду или к проверке по case_id.",
			{ ...active, case_id: id, blocks },
			["round_id", "blocks"],
			"comment",
		),
		write(
			"finish_bug_test_round",
			"Завершить раунд с актуальной version. Облако вычислит итог и обновит статус того же недочёта.",
			{ ...active, version },
			["round_id", "version"],
			"finish",
		),
	];
}
