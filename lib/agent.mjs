import { a as snapshotLabel, c as novelError, f as spoilerBoundaryOf, g as companionPreset, n as imageSkillToolName, p as assembleNovelPrompt, r as renderSkillImage, s as directoryRecovery, u as compareBookPoints, v as isChapterId, y as novelToolNames } from "./skill-image-runner-d4DihvBf.mjs";
import { ToolArgsError, defineTool } from "@deepseek-ai/dsh-tools";

//#region src/chapter-numbers.ts
const digits = "零一二三四五六七八九";
const aliases = {
	〇: "零",
	两: "二",
	兩: "二",
	壹: "一",
	贰: "二",
	貳: "二",
	叁: "三",
	叄: "三",
	參: "三",
	肆: "四",
	伍: "五",
	陆: "六",
	陸: "六",
	柒: "七",
	捌: "八",
	玖: "九",
	拾: "十",
	佰: "百",
	仟: "千",
	萬: "万",
	廿: "二十",
	卅: "三十",
	卌: "四十"
};
const units = {
	十: 10,
	百: 100,
	千: 1e3,
	万: 1e4
};
const roman = {
	i: 1,
	v: 5,
	x: 10,
	l: 50,
	c: 100,
	d: 500,
	m: 1e3
};
const cjk = digits + "十百千万" + Object.keys(aliases).join("");
const numerals = "0-9０-９" + cjk;
const spacing = "[ \\t　\\u200b-\\u200d\\u2060\\ufeff]";
const gap = spacing + "*";
const cnNumber = `[${numerals}](?:${gap}[${numerals}])*`;
const chapterUnit = "[章回节節篇话話讲講幕集折]";
const chapterWord = "(?:chapter|ch|episode|ep|part|section|act)";
const volumeWord = "(?:volume|vol|book|part)";
const enNumber = "(?:[0-9０-９]+|[ivxlcdm]+)(?![a-z0-9])";
const enGap = `\\.?${gap}`;
const preface = "(?:序章|楔子|前言|简介|引言|序言|总论|概论|后记|番外篇?|外传|prologue\\b|epilogue\\b|introduction\\b|foreword\\b|preface\\b|afterword\\b)";
const cnChapter = `第${gap}(${cnNumber})${gap}(${chapterUnit})`;
const enChapter = `${chapterWord}${enGap}(${enNumber})`;
const extraChapter = `番外(?:篇)?${gap}(?:第${gap})?(${cnNumber})`;
const chapterPrefix = new RegExp(`^(?:${cnChapter}|${enChapter}|${extraChapter})`, "i");
const chapterWithinVolume = new RegExp(`(?:${cnChapter}|\\b${enChapter}|${extraChapter})`, "i");
const volumePrefix = new RegExp(`^(?:第?${gap}(${cnNumber})${gap}[卷部本册冊]|[卷部册冊]${gap}(${cnNumber})|${volumeWord}${enGap}(${enNumber}))`, "i");
const minorUnit = /^[节節篇话話讲講幕集折]$/;
const namedPreface = new RegExp("^" + preface, "i");
const ordinal = /* @__PURE__ */ new RegExp(`^(\\d{1,4}|[${cjk}]+)(?:[ \\t]+|[.．、:：\\-][ \\t]*)(?=[^\\d\\s])`);
const partSuffix = /* @__PURE__ */ new RegExp(`[（(]${gap}(上|中|下|[续續]|[${numerals}]+)(?:${gap}[/／]${gap}[${numerals}]+)?${gap}[)）]$`);
const namedParts = {
	上: 1,
	中: 2,
	下: 3,
	续: 2,
	續: 2
};
const zeroWidth = /[\u200b-\u200d\u2060\ufeff]/g;
const prefix = `(?:[☆★◇◆●○、·•※#【】]|(?:最新章[节節]|正文|VIP(?:卷)?(?![a-z]))[:：]?|《[^》\\n]{1,80}》(?=.)|${spacing})+`;
const leading = new RegExp("^" + prefix, "i");
function originalNumber(value) {
	const text = value.normalize("NFKC").replace(/\s/g, "").replace(/[^\x00-\x7f]/g, (char) => aliases[char] ?? char);
	let number;
	if (/^\d+$/.test(text)) number = Number(text);
	else if (/^[ivxlcdm]+$/i.test(text)) {
		const letters = text.toLowerCase();
		number = 0;
		for (let i = 0; i < letters.length; i++) {
			const n = roman[letters[i]];
			number += n < (roman[letters[i + 1]] ?? 0) ? -n : n;
		}
	} else {
		if (!/^[零一二三四五六七八九十百千万]+$/.test(text)) return void 0;
		let total = 0, part = 0, digit = 0;
		for (const char of text) {
			const unit = units[char];
			if (unit === 1e4) {
				total += (part + digit || 1) * unit;
				part = digit = 0;
			} else if (unit) {
				part += (digit || 1) * unit;
				digit = 0;
			} else digit = digit * 10 + digits.indexOf(char);
		}
		number = total + part + digit;
	}
	return Number.isSafeInteger(number) && number > 0 ? number : void 0;
}
/** Normalizes display metadata only. Keep typography within the author's title. */
function cleanNovelTitle(value) {
	return value.replace(zeroWidth, "").replace(/\s+/g, " ").trim().replace(/【([0-9０-９]{1,4})】/g, "$1、").replace(leading, "").replace(/[【】]/g, "").replace(/[☆★◇◆●○※]+$/, "").trim();
}
function parseHeadingStructure(value) {
	const cleanTitle = cleanNovelTitle(value);
	const normalized = cleanTitle.normalize("NFKC");
	const volume = volumePrefix.exec(normalized);
	const partVolume = !!volume && /^part/i.test(volume[0]);
	const afterVolume = volume ? normalized.slice(volume[0].length) : "";
	const inner = volume && chapterWithinVolume.exec(afterVolume);
	const chapter = inner || (!volume || partVolume ? chapterPrefix.exec(normalized) : null);
	const volumeTitle = volume && (inner || !partVolume) ? inner ? normalized.slice(0, volume[0].length + inner.index).replace(/[\s·:：\-—]+$/, "") : cleanTitle : void 0;
	const rawChapter = chapter?.[1] ?? chapter?.[3] ?? chapter?.[4];
	const rawVolume = volume?.[1] ?? volume?.[2] ?? volume?.[3];
	const part = partSuffix.exec(normalized)?.[1];
	return {
		cleanTitle,
		volumeTitle,
		volumeNumber: rawVolume ? originalNumber(rawVolume) : void 0,
		chapterNumber: rawChapter ? originalNumber(rawChapter) : void 0,
		partIndex: part ? namedParts[part] ?? originalNumber(part) : void 0,
		chapterHeading: !!chapter || namedPreface.test(normalized),
		majorHeading: !!chapter && !minorUnit.test(chapter[2] ?? "") && !/^section/i.test(chapter[0])
	};
}
const chapterNumberOf = (title) => parseHeadingStructure(title).chapterNumber;
const prosePrefix = /* @__PURE__ */ new RegExp(`^第${gap}${cnNumber}${gap}[篇节節讲講话話]`);

//#endregion
//#region src/reading-tool-policy.ts
const pipelineModule = "@deepseek-ai/dsh-tools/pipeline";
const schemaOf = ({ name: name$1, description, parameters }) => ({
	name: name$1,
	description,
	parameters
});
function installReadingToolPolicy(ctx, owned, selected = () => void 0) {
	const admitted = (tool, scope) => !!tool && (owned.has(tool) || selected(scope) === tool);
	ctx.tools.guard(({ name: name$1, agent }) => admitted(ctx.tools.get(name$1, agent), agent) ? void 0 : "小说陪读只提供当前书籍的阅读工具。");
	if (ctx.tools.setRoot) return installReadingRegistry(ctx, admitted);
	if (!ctx.tools.setExecutor) {
		ctx.tools.presentAs("native");
		ctx.on("system-prompt/assemble", async (_assembly, { scope }, next) => {
			const result = await next();
			const visible = result.tools.map(({ name: name$1 }) => ctx.tools.get(name$1, scope)).filter((def) => admitted(def, scope));
			return {
				...result,
				tools: visible.map(schemaOf)
			};
		});
		return;
	}
	ctx.systemPrompt?.tools?.(({ scope, toolSet }) => {
		const tool = selected(scope);
		return { schemas: tool && ctx.tools.get(tool.name, scope, toolSet) === tool ? [schemaOf(tool)] : [] };
	});
	return installNativeExecutor(ctx, owned, admitted);
}
async function installReadingRegistry(ctx, admitted) {
	const { NativeToolRegistry } = await import(pipelineModule);
	class ReadingRegistry extends NativeToolRegistry {
		get(name$1, scope) {
			const tool = super.get(name$1, scope);
			return admitted(tool, scope) ? tool : void 0;
		}
		getAll(scope) {
			return super.getAll(scope).filter((tool) => admitted(tool, scope));
		}
	}
	ctx.tools.setRoot(new ReadingRegistry());
}
async function installNativeExecutor(ctx, owned, admitted) {
	const { ToolExecutionPipeline, executeToolBatch } = await import(pipelineModule);
	const get = (name$1, scope, step) => {
		const definition = ctx.tools.executable(name$1, scope, step);
		return admitted(definition, scope) ? definition : void 0;
	};
	const pipeline = new ToolExecutionPipeline(ctx, { get });
	ctx.tools.setExecutor({
		describe(definitions) {
			return { schemas: definitions.filter((tool) => owned.has(tool)).map(schemaOf) };
		},
		execute: (batch) => executeToolBatch(batch, pipeline, () => 10)
	});
}

//#endregion
//#region src/agent.ts
const name = "novel-reader-agent";
const inject = [
	"novelReader",
	"tools",
	"systemPrompt"
];
const positive = (value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const keysOnly = (args, keys) => Object.keys(args).every((key) => keys.includes(key));
const nonnegative = (value) => Number.isSafeInteger(value) && Number(value) >= 0;
const strings = (value) => typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
const chapterNumber = (value) => positive(value) ? value : typeof value === "string" ? originalNumber(value) ?? chapterNumberOf(value) : void 0;
const stringList = { oneOf: [{ type: "string" }, {
	type: "array",
	items: { type: "string" }
}] };
const numberOrTitle = { oneOf: [{ type: "integer" }, { type: "string" }] };
function parseChapters(args) {
	const { chapter_ids, start, end, volume, relative, relative_range, title_query, progress, max_chars } = args;
	if (max_chars !== void 0 && !positive(max_chars)) return;
	const cap = max_chars === void 0 ? {} : { max_chars };
	if (chapter_ids !== void 0 && keysOnly(args, ["chapter_ids", "max_chars"])) {
		const ids = strings(chapter_ids);
		if (ids.length && ids.every(isChapterId)) return {
			kind: "ids",
			chapter_ids: [...new Set(ids)],
			...cap
		};
	}
	if (start !== void 0 && keysOnly(args, [
		"start",
		"end",
		"volume",
		"max_chars"
	])) {
		const first = chapterNumber(start), last = end === void 0 ? first : chapterNumber(end);
		if (first && last && last >= first && (volume === void 0 || typeof volume === "string" && volume.trim())) return {
			kind: "numbers",
			start: first,
			end: last,
			...typeof volume === "string" ? { volume: volume.trim() } : {},
			...cap
		};
	}
	if (Number.isSafeInteger(relative) && keysOnly(args, ["relative", "max_chars"])) return {
		kind: "relative",
		from: Number(relative),
		to: Number(relative),
		...cap
	};
	if (Array.isArray(relative_range) && relative_range.length === 2 && relative_range.every(Number.isSafeInteger) && relative_range[0] <= relative_range[1] && keysOnly(args, ["relative_range", "max_chars"])) return {
		kind: "relative",
		from: relative_range[0],
		to: relative_range[1],
		...cap
	};
	if (typeof title_query === "string" && title_query.trim() && keysOnly(args, ["title_query", "max_chars"])) return {
		kind: "title",
		title_query: title_query.trim(),
		...cap
	};
	if (typeof progress === "number" && progress >= 0 && progress <= 1 && keysOnly(args, ["progress", "max_chars"])) return {
		kind: "progress",
		progress,
		...cap
	};
}
function modelResult(result) {
	const { stopReason, nextCursor, chapters, candidates, source, sync,...rest } = result;
	return JSON.parse(JSON.stringify({
		...rest,
		status: result.error && result.status !== "ambiguous" && result.status !== "not_found" ? "error" : result.status,
		...sync ? { sync: {
			state: sync.state,
			has_gaps: sync.has_gaps
		} } : {},
		...chapters ? { chapters: chapters.map(({ range: _range,...chapter }) => chapter) } : {},
		...candidates ? { candidates: candidates.map((chapter) => ({
			...chapter,
			read_call: {
				tool: "read_chapters",
				arguments: { chapter_ids: chapter.chapter_id }
			}
		})) } : {},
		...stopReason ? { stop_reason: stopReason } : {},
		...nextCursor ? { next_cursor: nextCursor } : {},
		...source ? { source } : {}
	}));
}
function apply(ctx) {
	const bridge = ctx.novelReader;
	const owned = /* @__PURE__ */ new Set();
	const scriptTool = defineTool({
		name: imageSkillToolName,
		description: "调用已绑定的生图脚本，返回图片附件。",
		parameters: { prompt: {
			type: "string",
			required: true,
			description: "传给脚本的输入文本。"
		} },
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					attachmentId: {
						type: "string",
						required: true
					},
					mediaType: {
						type: "string",
						required: true
					},
					bytes: {
						type: "integer",
						required: true
					},
					width: {
						type: "integer",
						required: true
					},
					height: {
						type: "integer",
						required: true
					},
					name: { type: "string" }
				}
			},
			render: (_args, value) => [{
				type: "text",
				text: "已生成图片。"
			}, {
				type: "image",
				attachment: value
			}]
		},
		async execute(args, { agent, signal }) {
			const id = agent?.session.id;
			const script = id && bridge.skill?.(id)?.script;
			const attachments = ctx.get?.("attachments");
			if (!id || !script || !bridge.book(id) || !attachments) throw new Error("当前书籍未绑定可执行的生图技能。");
			if (!keysOnly(args, ["prompt"]) || typeof args["prompt"] !== "string") throw new Error("只接受文字画面描述。");
			const result = await renderSkillImage(script, args["prompt"], signal);
			signal.throwIfAborted();
			if (bridge.skill?.(id)?.script?.id !== script.id) throw new Error("技能已停用或切换。");
			const { attachmentId, mediaType, bytes, width, height, name: name$1 } = await attachments.saveImage(result);
			return {
				attachmentId,
				mediaType,
				bytes,
				width,
				height,
				...name$1 ? { name: name$1 } : {}
			};
		}
	});
	ctx.tools.register(scriptTool);
	const restrictions = /* @__PURE__ */ new Map();
	const selectedTool = (agent) => {
		const skill = bridge.skill?.(agent.session.id);
		if (skill?.script && ctx.get?.("attachments")) return scriptTool;
		const tool = skill?.tool;
		return tool && ctx.tools.get(tool.name) === tool ? tool : void 0;
	};
	const isolate = (agent) => {
		const tool = selectedTool(agent);
		const old = restrictions.get(agent);
		if (old && old.tool === tool) return;
		const dispose = agent.ctx.tools.restrict({ allow: [...novelToolNames, ...tool ? [tool.name] : []] });
		old?.dispose();
		restrictions.set(agent, {
			tool,
			dispose
		});
	};
	const release = (agent) => {
		restrictions.get(agent)?.dispose();
		restrictions.delete(agent);
	};
	ctx.on("agent/created", ({ agent }) => isolate(agent));
	ctx.effect(() => bridge.onSkillChange?.((session) => {
		for (const agent of restrictions.keys()) if (agent.session.id === session) isolate(agent);
	}) ?? (() => {}));
	ctx.on("agent/disposed", ({ agent }) => release(agent));
	ctx.on("agent-preset/selected", (sessionId, preset) => {
		if (preset !== companionPreset) {
			for (const agent of restrictions.keys()) if (agent.session.id === sessionId) release(agent);
		}
	});
	ctx.effect(() => () => {
		for (const agent of restrictions.keys()) release(agent);
	});
	ctx.systemPrompt.suppressRuntimeContext();
	ctx.systemPrompt.context({
		name: "subagent:identity",
		order: 100,
		required: false,
		interpolate: false,
		text: () => ""
	});
	ctx.systemPrompt.section({
		name: "novel-reader-persona",
		order: 100,
		complete: true,
		interpolate: false,
		text: ({ agent }) => assembleNovelPrompt(agent ? bridge.persona(agent.session.id) : void 0)
	});
	ctx.systemPrompt.context({
		name: "novel-reader-selected-skill",
		order: 110,
		required: true,
		interpolate: false,
		text: ({ agent }) => agent ? bridge.skill?.(agent.session.id)?.content ?? "" : ""
	});
	ctx.on("agent/pre-step", async ({ agent, turn }, next) => {
		isolate(agent);
		const decision = await next();
		if (decision.kind !== "enter") return decision;
		const session = agent.session;
		const user = decision.messages.find(({ source }) => source?.kind === "user" || source?.kind === "retry");
		if (!user) return decision;
		const rpcId = user.source?.rpcId;
		bridge.confirmSkill?.(session.id, rpcId, turn);
		if (!(rpcId ? bridge.admit(session.id, rpcId, turn, user.source?.kind === "retry") : void 0)) bridge.finish(session.id);
		return decision;
	});
	ctx.on("session/event", (session, event) => {
		if (event.type === "turn/end") {
			bridge.endSkillTurn?.(session.id, event.data.turn);
			bridge.finish(session.id, event.data.turn);
		}
	});
	ctx.systemPrompt.context({
		name: "novel-reader-position",
		order: 100,
		required: true,
		interpolate: false,
		text({ agent }) {
			if (!agent) return "";
			const session = agent.session.id;
			const active = bridge.active(session);
			if (!active || !bridge.book(session)) return "本轮阅读定位暂不可用，可以正常继续交流。请根据用户的问题、提供的原文和已有上下文回答。";
			const snapshot = active.snapshot;
			const current = snapshot.reading ?? snapshot;
			return snapshotLabel + JSON.stringify({
				title: snapshot.title,
				book_structure: snapshot.bookStructure ?? null,
				progress: snapshot.progress ?? null,
				readable_chapters: (active.protectedReading ? snapshot.readableChapters : snapshot.totalChapters ?? snapshot.readableChapters) ?? null,
				current: {
					chapter_id: current.chapter_id,
					title: current.chapter,
					chapter_number: snapshot.reading?.chapter_number,
					volume: snapshot.reading?.volume_title,
					previous_id: snapshot.previous_id,
					next_id: active.protectedReading ? snapshot.next_id : snapshot.unrestrictedNextId ?? snapshot.next_id,
					paragraphs: [current.firstParagraph, current.lastParagraph]
				},
				is_looking_back: snapshot.isLookingBack ?? compareBookPoints(current.end, spoilerBoundaryOf(snapshot)) < 0,
				spoiler_protection: active.protectedReading,
				sync: bridge.syncInfo(session),
				...snapshot.selection ? { selection: snapshot.selection.text } : {}
			});
		}
	});
	const output = {
		schema: { type: "json" },
		render(_args, value) {
			if (!value || typeof value !== "object" || Array.isArray(value)) return [];
			const { source: _source,...result } = value;
			return [{
				type: "text",
				text: JSON.stringify(result)
			}];
		},
		presentationMeta(_args, value) {
			const result = value;
			return result?.source ? { novelReader: result.source } : null;
		}
	};
	const register = (name$1, description, parameters, parse, guidance) => {
		const failure = (args, fields) => {
			const values = args && typeof args === "object" && !Array.isArray(args) ? args : void 0;
			const cursor = typeof values?.["cursor"] === "string" ? values["cursor"] : void 0;
			const unexpected = values ? Object.keys(values).filter((key) => !(key in parameters)) : [];
			let reason = !values ? "参数必须是对象。" : unexpected.length ? "不接受这些参数：" + unexpected.join("、") + "。" : fields?.length ? fields.join("；") : "参数值不符合工具要求。";
			if (values && !unexpected.length) {
				if (name$1 === "read_chapters" && positive(values["start"]) && positive(values["end"]) && values["end"] < values["start"]) reason = "结束章号 end=" + values["end"] + " 小于起始章号 start=" + values["start"] + "。";
				else if (name$1 === "novel_chapters" && Array.isArray(values["chapter_numbers"])) reason = "chapter_numbers 必须是非空的原书正整数章号列表；不能包含 0、负数或字符串。";
				else if (name$1 === "continue_reading") reason = "cursor 必须是非空字符串，且必须原样复制工具返回值。";
			}
			return modelResult(novelError("INVALID_ARGUMENTS", name$1 + "：" + reason, guidance, {
				fields,
				next_call: cursor && values && Object.keys(values).length === 1 && name$1 !== "continue_reading" ? {
					tool: "continue_reading",
					arguments: { cursor }
				} : name$1 === "read_current" || name$1 === "sync_reading" ? {
					tool: name$1,
					arguments: {}
				} : directoryRecovery
			}));
		};
		const tool = defineTool({
			name: name$1,
			description,
			parameters,
			output,
			async execute(args, { agent, signal, callId }) {
				const query = parse(args);
				if (!query) return failure(args, Object.keys(args));
				if (!agent) return modelResult(novelError("SESSION_UNAVAILABLE", "本工具没有绑定小说会话。", "请从当前书籍的 AI 面板创建或打开会话。"));
				return modelResult(await bridge.query(agent.session.id, query, signal, callId));
			}
		});
		const execute = tool.execute;
		const definition = {
			...tool,
			async execute(args, exec) {
				try {
					return await execute(args, exec);
				} catch (error) {
					if (error instanceof ToolArgsError) return failure(args, error.violations);
					if (exec.signal.aborted) return modelResult(novelError("READ_CANCELED", "本次读取已取消，没有确认同步成功。", "需要继续时重新发起读取。"));
					const reference = crypto.randomUUID();
					console.error("[novel-tools]", reference, error);
					return modelResult(novelError("INTERNAL_TOOL_ERROR", "工具执行遇到内部异常，错误编号：" + reference, "请重新打开本书后重试；如仍失败，请提供错误编号。不要通过猜测参数重试。"));
				}
			}
		};
		ctx.tools.register(definition);
		owned.add(definition);
	};
	register("read_current", "读取当前选区或可见页，可按字数扩读前后文。默认补前约三段、后约两段。", {
		before_chars: {
			type: "integer",
			description: "向前扩读字数，默认 1000，最多 6000。"
		},
		after_chars: {
			type: "integer",
			description: "向后扩读字数，默认 500，最多 4000。"
		}
	}, ({ before_chars, after_chars,...rest }) => !Object.keys(rest).length && (before_chars === void 0 || nonnegative(before_chars)) && (after_chars === void 0 || nonnegative(after_chars)) ? {
		kind: "near",
		before: 3,
		after: 2,
		...before_chars !== void 0 ? { before_chars: Math.min(6e3, before_chars) } : {},
		...after_chars !== void 0 ? { after_chars: Math.min(4e3, after_chars) } : {}
	} : void 0, "可直接调用 read_current({})，或用 before_chars、after_chars 指定非负整数。");
	register("sync_reading", "需要跟进用户新读内容时，获取本会话尚未同步的阅读正文。不接受参数，调用 sync_reading({})。起点、实际浏览区间和本轮目标由插件确定；跳读不等于读完中间章节。首次只取当前片段。讨论回翻位置时使用 read_current。", {}, (args) => keysOnly(args, []) ? { kind: "sync" } : void 0, "sync_reading 不接受位置或章号参数，直接调用 sync_reading({})。只在需要跟进新读内容时调用。");
	register("read_chapters", "用一种方式查正文：章节 ID、原书章号、相对当前章、标题关键词或全书进度。重号优先当前卷。", {
		chapter_ids: {
			...stringList,
			description: "快照或目录中的一个或多个 chapter_id，可不连续。"
		},
		start: {
			...numberOrTitle,
			description: "起始章号，接受 12、“12”或“第十二章”。"
		},
		end: {
			...numberOrTitle,
			description: "可选结束章号，含该章。"
		},
		volume: {
			type: "string",
			description: "按章号查询时可指定卷名。"
		},
		relative: {
			type: "integer",
			description: "上一章用 -1，当前整章用 0，下一章用 1。"
		},
		relative_range: {
			type: "array",
			items: { type: "integer" },
			description: "两个相对偏移，含首尾，例如 [-2,-1]。"
		},
		title_query: {
			type: "string",
			description: "标题、原标题、别名或卷名关键词。"
		},
		progress: {
			type: "number",
			description: "0 到 1 的全书进度，取附近约 4000 字。"
		},
		max_chars: {
			type: "integer",
			description: "本次希望取得的最多正文字数。"
		}
	}, parseChapters, "请选择一种定位方式。章号范围需满足 end ≥ start，相对范围需含两个有序整数，max_chars 为正整数。");
	register("search_book", "按关键词或别名检索可读原文，依书中顺序返回片段。命满即停，total_matches 只计停止前确认的命中。检索不消耗正文额度。", {
		query: {
			...stringList,
			required: true,
			description: "关键词或同义词列表，命中任意一个即可。"
		},
		scope: {
			type: "string",
			enum: [
				"all",
				"current_chapter",
				"before_current"
			],
			description: "默认 all，可限定当前章或当前页之前。"
		},
		max_matches: {
			type: "integer",
			description: "默认 8，最多 20。"
		},
		context_chars: {
			type: "integer",
			description: "每侧上下文默认 120 字，最多 300 字。"
		}
	}, ({ query, scope, max_matches, context_chars,...rest }) => {
		const terms = strings(query);
		if (Object.keys(rest).length || !terms.length || !terms.every((term) => typeof term === "string" && term.trim()) || max_matches !== void 0 && !positive(max_matches) || context_chars !== void 0 && !nonnegative(context_chars) || scope !== void 0 && scope !== "all" && scope !== "current_chapter" && scope !== "before_current") return;
		return {
			kind: "search",
			query: terms.map((term) => term.trim()),
			scope: scope ?? "all",
			max_matches: Math.min(20, max_matches ?? 8),
			context_chars: Math.min(300, context_chars ?? 120)
		};
	}, "query 需要非空关键词或列表，max_matches 为正整数，context_chars 为非负整数。");
	register("novel_chapters", "查询可读目录或分卷概览，每批最多 80 条。可按标题、别名、卷名、章号筛选。around=current 取当前章前后各 25 章。", {
		mode: {
			type: "string",
			enum: ["chapters", "volumes"]
		},
		around: {
			type: "string",
			enum: ["current"]
		},
		query: {
			type: "string",
			description: "可选标题关键词。"
		},
		chapter_numbers: {
			type: "array",
			items: { type: "integer" },
			description: "可选原书章号列表，例如 [12,15,18]。"
		},
		volume: {
			type: "string",
			description: "可选原书卷名。"
		}
	}, (args) => keysOnly(args, [
		"query",
		"chapter_numbers",
		"volume",
		"mode",
		"around"
	]) && (args["query"] === void 0 || typeof args["query"] === "string") && (args["volume"] === void 0 || typeof args["volume"] === "string") && (args["chapter_numbers"] === void 0 || Array.isArray(args["chapter_numbers"]) && args["chapter_numbers"].length > 0 && args["chapter_numbers"].every(positive)) ? {
		kind: "contents",
		...args["mode"] ? { mode: args["mode"] } : {},
		...args["around"] ? { around: "current" } : {},
		...args["query"] ? { query: args["query"].trim() } : {},
		...args["volume"] ? { volume: args["volume"].trim() } : {},
		...args["chapter_numbers"] ? { chapter_numbers: args["chapter_numbers"] } : {}
	} : void 0, "query 和 volume 使用字符串；chapter_numbers 使用原书正整数章号列表。目录续页使用 continue_reading，不能在这里传 cursor。");
	register("continue_reading", "继续尚未完成的正文读取或目录翻页，起点、结束位置、筛选条件和权限由原任务固定。把上一批结果的 next_cursor 原样传入 cursor，不传章号、不自行生成游标。next_call.when 为 now 时可本轮继续，为 next_turn 时必须等下一轮，不能绕过共享正文额度。", { cursor: {
		type: "string",
		required: true,
		description: "上次结果中的 next_cursor，原样复制。"
	} }, (args) => keysOnly(args, ["cursor"]) && typeof args["cursor"] === "string" && !!args["cursor"].trim() && args["cursor"].length <= 160 ? { cursor: args["cursor"] } : void 0, "只传一个非空 cursor 字符串，原样复制上次返回值。没有游标时重新调用原来的读取工具，不要自行拼接。");
	return installReadingToolPolicy(ctx, owned, (scope) => scope && restrictions.get(scope)?.tool);
}

//#endregion
export { apply, inject, name };