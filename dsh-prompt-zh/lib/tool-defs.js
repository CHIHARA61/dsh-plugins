/**
 * DSH 0.2.2 起，工具 schema 由 tool provider 拥有：`SystemPrompt.assemble()` 在跑完
 * `system-prompt/assemble` 瀑布之后，会拿 provider 收集到的 `tools` 覆盖瀑布的返回值。
 * 于是「在装配钩子里改工具说明」这条老路在 0.2.2 上不再生效（报告里 tools 为空）。
 *
 * 这里换一条路：直接改工具注册定义本身。`ToolRuntime` 每次投影 schema 时都读
 * `definition.description` 与 `definition.parameters`，所以原地改写这两个字段，
 * 下一次装配就会带上中文。代价是绕开了 DSH「tool declarations stay provider-owned」
 * 的设计——因此这里只碰 `description` 字段（name/execute/output 一律不动），
 * 记下原文快照，插件卸载时逐条还原。
 *
 * 已知边界：
 *   - 只看得到全局视图（`ctx.tools.definitions()` 不传 scope）。agent preset 里
 *     用 `agent.ctx` 注册的 scoped 工具不在覆盖范围内。
 *   - 上游若冻结定义或换成只读结构，`refresh()` 会抛错，由入口捕获后降级成
 *     「只翻段落」，不会让宿主起不来。
 */
import { resolveEntry } from './translate.js';

/** 上一次写入的译文；`definition` 被工具服务持有，WeakMap 不会延长它的生命。 */
const snapshots = new WeakMap();
/** 见过哪些定义——WeakMap 不可遍历，卸载时要靠这张表还原。 */
const seen = [];

/** 记录一条覆盖率条目。 */
function makeNote(path, original, result, text) {
	return {
		path,
		status: result.status,
		en: original,
		zh: result.status === 'translated' ? text : undefined
	};
}

/**
 * 递归翻译 JSON Schema 里的 `description`（原地改 `node`）。
 * 与 `lib/translate.js` 的同名逻辑保持同一套路径规则：`properties.x.description`。
 */
function translateSchema(node, entry, path, notes) {
	if (node === null || typeof node !== 'object') return;
	if (Array.isArray(node)) {
		node.forEach((child, index) => translateSchema(child, entry, `${path}[${index}]`, notes));
		return;
	}
	for (const [key, value] of Object.entries(node)) {
		const childPath = path.length > 0 ? `${path}.${key}` : key;
		if (key === 'description' && typeof value === 'string') {
			const described = resolveEntry(entry !== undefined ? entry[childPath] : undefined, value);
			if (described.status === 'translated') node[key] = described.text;
			notes.push(makeNote(childPath, value, described, described.text));
			continue;
		}
		translateSchema(value, entry, childPath, notes);
	}
}

/**
 * 建一个工具定义翻译器。
 * @param tools - `ctx.tools` 服务；`undefined` 时整体不工作。
 * @param loader - 词表加载器（与段落翻译共用，改词表不用重启）。
 * @param logger - 可选日志器。
 */
export function createToolDefinitionTranslator(tools, loader, logger) {
	let translatedCount = 0;

	/**
	 * 同步一轮：把当前可见的工具定义翻成中文，并返回覆盖率记录。
	 * 幂等——每次都从原文快照重新计算，外部改了定义就重新取快照。
	 * @returns `{ name, description?, parameters }` 数组，形状与 `translateAssembly` 的 tools 一致。
	 */
	function refresh() {
		const notes = [];
		if (tools === undefined || typeof tools.definitions !== 'function') return notes;
		let definitions;
		try {
			definitions = tools.definitions();
		} catch {
			return notes;
		}
		if (!Array.isArray(definitions)) return notes;
		const dict = loader.current(logger);
		translatedCount = 0;
		for (const definition of definitions) {
			if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') continue;
			const entry = dict?.tools?.[definition.name];
			const record = { name: definition.name, description: undefined, parameters: [] };

			// —— description ————————————————————————————————————————————————
			if (typeof definition.description === 'string' && definition.description.length > 0) {
				let snapshot = snapshots.get(definition);
				// 外部改过（新工具、上游换措辞）：当前值就是新的原文。
				if (snapshot === undefined || definition.description !== snapshot.applied) {
					snapshot = { description: definition.description, applied: definition.description, parameters: undefined, appliedParameters: undefined, notes: undefined };
					snapshots.set(definition, snapshot);
					seen.push(definition);
				}
				const result = resolveEntry(entry?.description, snapshot.description);
				const text = result.status === 'translated' ? result.text : snapshot.description;
				if (definition.description !== text) definition.description = text;
				snapshot.applied = text;
				if (result.status === 'translated') translatedCount += 1;
				record.description = makeNote(`${definition.name}.description`, snapshot.description, result, text);
			}

			// —— parameters ——————————————————————————————————————————————————
			if (definition.parameters !== null && typeof definition.parameters === 'object') {
				let snapshot = snapshots.get(definition);
				if (snapshot === undefined) {
					snapshot = { description: undefined, applied: undefined, parameters: undefined, appliedParameters: undefined, notes: undefined };
					snapshots.set(definition, snapshot);
					seen.push(definition);
				}
				let current;
				try {
					current = JSON.stringify(definition.parameters);
				} catch {
					current = undefined;
				}
				const fresh = snapshot.parameters === undefined || current !== snapshot.appliedParameters;
				if (fresh) {
					// 当前 schema 就是原文；克隆一份做译文，原文留给还原与基线。
					snapshot.parameters = JSON.parse(JSON.stringify(definition.parameters));
				}
				const clone = JSON.parse(JSON.stringify(snapshot.parameters));
				translateSchema(clone, entry?.parameters, '', record.parameters);
				const cloneJson = JSON.stringify(clone);
				// 译文没变就不换对象：别的消费者可能拿着旧 parameters 的引用。
				if (cloneJson !== current) definition.parameters = clone;
				snapshot.appliedParameters = cloneJson;
				snapshot.notes = record;
			}
			notes.push(record);
		}
		if (translatedCount > 0 && logger !== undefined && typeof logger.info === 'function') {
			logger.info(`[prompt-zh] 工具说明已就地换成中文：${translatedCount} 个定义（DSH 0.2.2+ 的工具 schema 由 tool provider 拥有）`);
		}
		return notes;
	}

	/** 卸载时还原每一份见过的定义。 */
	function dispose() {
		for (const definition of seen.splice(0, seen.length)) {
			const snapshot = snapshots.get(definition);
			if (snapshot === undefined) continue;
			if (typeof snapshot.description === 'string') definition.description = snapshot.description;
			if (snapshot.parameters !== undefined) definition.parameters = snapshot.parameters;
			snapshots.delete(definition);
		}
	}

	return { refresh, dispose };
}
