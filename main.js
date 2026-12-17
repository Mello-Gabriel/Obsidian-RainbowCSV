"use strict";

const {
	Plugin,
	TextFileView,
	PluginSettingTab,
	Setting,
	Notice,
	Menu,
} = require("obsidian");
const cmView = require("@codemirror/view");
const { EditorView, ViewPlugin, Decoration, keymap } = cmView;
const { EditorState, EditorSelection, RangeSetBuilder } = require("@codemirror/state");
const { history, defaultKeymap, historyKeymap } = require("@codemirror/commands");

const VIEW_TYPE_CSV = "csv-view";
const RAINBOW_COLORS_COUNT = 10;

const DELIMITER_OPTIONS = [
	{ value: "auto", label: "Auto" },
	{ value: ",", label: "Vírgula (,)" },
	{ value: ";", label: "Ponto e vírgula (;)" },
	{ value: "\t", label: "Tab (\\t)" },
	{ value: "|", label: "Pipe (|)" },
	{ value: "custom", label: "Personalizado" },
];

const DEFAULT_SETTINGS = {
	defaultDelimiter: "auto",
	customDelimiter: ":",
	commentPrefix: "#",
	hasHeader: true,
	stickyHeader: true,
	zebraStriping: false,
	autoLint: true,
	showLineNumbers: true,
	wordWrap: false,
	autoSave: false,
};

/* ============================================================================
 * CSV / DELIMITER UTILITIES (RFC-4180 aware)
 * ========================================================================== */

function getDelimiterShortName(delimiter) {
	if (delimiter === ",") return ",";
	if (delimiter === ";") return ";";
	if (delimiter === "\t") return "Tab";
	if (delimiter === "|") return "|";
	return delimiter;
}

function isCommentLine(line, commentPrefix) {
	if (!commentPrefix) return false;
	return line.trimStart().startsWith(commentPrefix);
}

function countDelimiterOutsideQuotes(line, delimiter) {
	let count = 0;
	let inQuotes = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === '"') {
			if (inQuotes && line[i + 1] === '"') {
				i++;
			} else {
				inQuotes = !inQuotes;
			}
		} else if (!inQuotes && ch === delimiter) {
			count++;
		}
	}
	return count;
}

function detectDelimiter(text, commentPrefix = "#") {
	if (!text) return ",";

	const lines = text
		.split(/\r?\n/)
		.filter((line) => {
			const trimmed = line.trim();
			return trimmed.length > 0 && !isCommentLine(trimmed, commentPrefix);
		})
		.slice(0, 20);

	if (lines.length === 0) return ",";

	const candidates = [",", ";", "\t", "|"];
	let bestDelimiter = ",";
	let bestScore = -1;

	for (const candidate of candidates) {
		const counts = lines.map((line) => countDelimiterOutsideQuotes(line, candidate));
		const total = counts.reduce((sum, n) => sum + n, 0);
		if (total === 0) continue;

		const nonZeroLines = counts.filter((n) => n > 0).length;
		const firstCount = counts[0];
		const allConsistent = firstCount > 0 && counts.every((n) => n === firstCount);

		const score =
			(allConsistent ? 1000 : 0) +
			(nonZeroLines / lines.length) * 100 +
			total;

		if (score > bestScore) {
			bestScore = score;
			bestDelimiter = candidate;
		}
	}

	return bestDelimiter;
}

/**
 * Splits a single CSV line into unquoted cell values.
 */
function parseCsvLine(line, delimiter) {
	const cells = [];
	let current = "";
	let inQuotes = false;

	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (inQuotes) {
			if (ch === '"') {
				if (line[i + 1] === '"') {
					current += '"';
					i++;
				} else {
					inQuotes = false;
				}
			} else {
				current += ch;
			}
		} else {
			if (ch === '"' && current.trim().length === 0) {
				inQuotes = true;
				current = "";
			} else if (ch === delimiter) {
				cells.push(current);
				current = "";
			} else {
				current += ch;
			}
		}
	}

	cells.push(current);
	return cells;
}

/**
 * Splits a single CSV line into raw tokens (preserving quotes) with start/end offsets.
 */
function splitRawTokens(line, delimiter) {
	const tokens = [];
	let start = 0;
	let inQuotes = false;

	for (let i = 0; i <= line.length; i++) {
		const isEnd = i === line.length;
		const ch = isEnd ? null : line[i];

		if (!isEnd && ch === '"') {
			if (inQuotes && line[i + 1] === '"') {
				i++;
			} else {
				inQuotes = !inQuotes;
			}
			continue;
		}

		if (isEnd || (!inQuotes && ch === delimiter)) {
			tokens.push({
				from: start,
				to: i,
				raw: line.slice(start, i),
			});
			start = i + 1;
		}
	}

	return tokens;
}

function serializeCsvCell(value, delimiter) {
	const str = value == null ? "" : String(value);
	const needsQuotes =
		str.includes(delimiter) ||
		str.includes('"') ||
		str.includes("\n") ||
		str.includes("\r");

	if (!needsQuotes) return str;
	return '"' + str.replace(/"/g, '""') + '"';
}

function extractHeaderCells(text, delimiter, commentPrefix) {
	if (!text) return [];
	const lines = text.split(/\r?\n/);
	for (const line of lines) {
		if (line.trim().length === 0) continue;
		if (isCommentLine(line, commentPrefix)) continue;
		return parseCsvLine(line, delimiter).map((c) => c.trim());
	}
	return [];
}

function findColumnAtOffset(lineText, offset, delimiter) {
	const tokens = splitRawTokens(lineText, delimiter);
	for (let i = 0; i < tokens.length; i++) {
		if (offset >= tokens[i].from && offset <= tokens[i].to) {
			return { colIndex: i, raw: tokens[i].raw };
		}
	}
	return { colIndex: Math.max(0, tokens.length - 1), raw: "" };
}

function extractColumnValues(text, colIndex, delimiter, commentPrefix, includeHeader, hasHeader) {
	if (!text) return [];
	const lines = text.split(/\r?\n/);
	const values = [];
	let skippedHeader = false;

	for (const line of lines) {
		if (line.trim().length === 0 || isCommentLine(line, commentPrefix)) continue;
		if (hasHeader && !includeHeader && !skippedHeader) {
			skippedHeader = true;
			continue;
		}
		const cells = parseCsvLine(line, delimiter);
		values.push(cells[colIndex] ?? "");
	}
	return values;
}

function extractMultipleColumns(text, colIndices, delimiter, commentPrefix, includeHeader, hasHeader) {
	if (!text || colIndices.length === 0) return { headers: [], rows: [] };
	const sortedCols = [...colIndices].sort((a, b) => a - b);
	const lines = text
		.split(/\r?\n/)
		.filter((l) => l.trim().length > 0 && !isCommentLine(l, commentPrefix));
	if (lines.length === 0) return { headers: [], rows: [] };

	const parsed = lines.map((l) => parseCsvLine(l, delimiter));
	const sourceHeaders = hasHeader
		? parsed[0]
		: parsed[0].map((_, idx) => `Col ${idx + 1}`);
	const dataRows = hasHeader ? parsed.slice(1) : parsed;

	const headers = sortedCols.map((idx) => sourceHeaders[idx] ?? `Col ${idx + 1}`);
	const rows = dataRows.map((row) => sortedCols.map((idx) => row[idx] ?? ""));

	if (!includeHeader && hasHeader) {
		return { headers: [], rows };
	}
	return { headers, rows };
}

function removeColumnFromCsvText(text, colIndex, delimiter, commentPrefix) {
	const lineBreak = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(/\r?\n/);

	return lines
		.map((line) => {
			if (line.trim().length === 0 || isCommentLine(line, commentPrefix)) {
				return line;
			}
			const tokens = splitRawTokens(line, delimiter);
			if (colIndex < 0 || colIndex >= tokens.length) return line;
			return tokens
				.filter((_, idx) => idx !== colIndex)
				.map((t) => t.raw)
				.join(delimiter);
		})
		.join(lineBreak);
}

function getColumnRangesInDoc(doc, colIndex, delimiter, commentPrefix, includeHeader, hasHeader) {
	const ranges = [];
	let skippedHeader = false;

	for (let lineNum = 1; lineNum <= doc.lines; lineNum++) {
		const line = doc.line(lineNum);
		const text = line.text;
		if (text.trim().length === 0 || isCommentLine(text, commentPrefix)) continue;
		if (hasHeader && !includeHeader && !skippedHeader) {
			skippedHeader = true;
			continue;
		}
		const tokens = splitRawTokens(text, delimiter);
		if (colIndex < tokens.length) {
			const tok = tokens[colIndex];
			ranges.push(EditorSelection.range(line.from + tok.from, line.from + tok.to));
		}
	}
	return ranges;
}

function mergeSelectionRanges(existingRanges, newRanges) {
	const all = [...existingRanges, ...newRanges]
		.map((r) => ({ from: Math.min(r.from, r.to), to: Math.max(r.from, r.to) }))
		.sort((a, b) => a.from - b.from || a.to - b.to);

	const merged = [];
	for (const r of all) {
		const prev = merged[merged.length - 1];
		if (prev && r.from <= prev.to) {
			if (r.to > prev.to) prev.to = r.to;
		} else {
			merged.push({ from: r.from, to: r.to });
		}
	}
	return merged.map((r) => EditorSelection.range(r.from, r.to));
}

/* ============================================================================
 * ALIGN, SHRINK, LINT, AND MARKDOWN EXPORT
 * ========================================================================== */

function alignCsvText(text, delimiter, commentPrefix) {
	const lineBreak = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(/\r?\n/);
	const parsed = lines.map((line) => {
		if (line.trim().length === 0 || isCommentLine(line, commentPrefix)) {
			return { rawLine: line, tokens: null };
		}
		const tokens = splitRawTokens(line, delimiter).map((t) => t.raw.trim());
		return { rawLine: line, tokens };
	});

	const colWidths = [];
	for (const row of parsed) {
		if (!row.tokens) continue;
		row.tokens.forEach((tok, idx) => {
			if (!colWidths[idx] || tok.length > colWidths[idx]) {
				colWidths[idx] = tok.length;
			}
		});
	}

	return parsed
		.map((row) => {
			if (!row.tokens) return row.rawLine;
			return row.tokens
				.map((tok, idx) => {
					if (idx === row.tokens.length - 1) return tok;
					const pad = Math.max(0, (colWidths[idx] || 0) - tok.length);
					return tok + " ".repeat(pad);
				})
				.join(delimiter + (delimiter === "\t" ? "" : " "));
		})
		.join(lineBreak);
}

function shrinkCsvText(text, delimiter, commentPrefix) {
	const lineBreak = text.includes("\r\n") ? "\r\n" : "\n";
	const lines = text.split(/\r?\n/);

	return lines
		.map((line) => {
			if (line.trim().length === 0 || isCommentLine(line, commentPrefix)) {
				return line;
			}
			return splitRawTokens(line, delimiter)
				.map((t) => t.raw.trim())
				.join(delimiter);
		})
		.join(lineBreak);
}

function lintCsvText(text, delimiter, commentPrefix) {
	const issues = [];
	if (!text) return { issues, expectedColumns: 0, totalDataRows: 0 };

	const lines = text.split(/\r?\n/);
	let expectedColumns = null;
	let totalDataRows = 0;

	for (let idx = 0; idx < lines.length; idx++) {
		const line = lines[idx];
		const lineNum = idx + 1;

		// Ignore trailing empty line or blank lines
		if (line.trim().length === 0) continue;
		if (isCommentLine(line, commentPrefix)) continue;

		totalDataRows++;

		// Check quote balance
		let inQuotes = false;
		let atFieldStart = true;
		let quoteError = null;

		for (let i = 0; i < line.length; i++) {
			const ch = line[i];
			if (inQuotes) {
				if (ch === '"') {
					if (line[i + 1] === '"') {
						i++;
					} else {
						inQuotes = false;
						// Next non-space char must be delimiter or end of line
						let j = i + 1;
						while (j < line.length && line[j] === " ") j++;
						if (j < line.length && line[j] !== delimiter) {
							quoteError = "Caractere inesperado após aspas de fechamento";
							break;
						}
					}
				}
			} else {
				if (ch === delimiter) {
					atFieldStart = true;
				} else if (ch === " " && atFieldStart) {
					// Leading space before quote is acceptable
				} else if (ch === '"') {
					if (atFieldStart) {
						inQuotes = true;
						atFieldStart = false;
					} else {
						quoteError = "Aspas duplas no meio de campo sem aspas";
						break;
					}
				} else {
					atFieldStart = false;
				}
			}
		}

		if (inQuotes && !quoteError) {
			quoteError = "Aspas duplas não fechadas";
		}

		if (quoteError) {
			issues.push({
				line: lineNum,
				severity: "error",
				message: quoteError,
			});
			continue;
		}

		const cells = parseCsvLine(line, delimiter);
		if (expectedColumns === null) {
			expectedColumns = cells.length;
		} else if (cells.length !== expectedColumns) {
			issues.push({
				line: lineNum,
				severity: "warning",
				message: `Esperado ${expectedColumns} coluna(s), encontrado ${cells.length}`,
			});
		}
	}

	return {
		issues,
		expectedColumns: expectedColumns || 0,
		totalDataRows,
	};
}

function rowsToMarkdownTable(headers, rows) {
	const escapeMd = (val) =>
		String(val == null ? "" : val)
			.replace(/\|/g, "\\|")
			.replace(/\r?\n/g, " ");

	const colCount = Math.max(
		headers.length,
		...rows.map((r) => r.length),
		1
	);

	const normalizedHeaders = [];
	for (let i = 0; i < colCount; i++) {
		normalizedHeaders.push(escapeMd(headers[i] || `Col ${i + 1}`));
	}

	const headerLine = `| ${normalizedHeaders.join(" | ")} |`;
	const sepLine = `| ${normalizedHeaders.map(() => "---").join(" | ")} |`;
	const bodyLines = rows.map((row) => {
		const cells = [];
		for (let i = 0; i < colCount; i++) {
			cells.push(escapeMd(row[i] ?? ""));
		}
		return `| ${cells.join(" | ")} |`;
	});

	return [headerLine, sepLine, ...bodyLines].join("\n");
}

/* ============================================================================
 * SAFE RBQL-STYLE SQL QUERY ENGINE (No eval / No Function)
 * Supports: SELECT [DISTINCT] <cols|*> [WHERE <expr>] [ORDER BY <col> [ASC|DESC]] [LIMIT <n>]
 * ========================================================================== */

function tokenizeWhere(expr) {
	const tokens = [];
	let i = 0;
	while (i < expr.length) {
		const ch = expr[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === "(" || ch === ")") {
			tokens.push({ type: ch, value: ch });
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			const quote = ch;
			i++;
			let str = "";
			while (i < expr.length && expr[i] !== quote) {
				if (expr[i] === "\\" && i + 1 < expr.length) {
					str += expr[i + 1];
					i += 2;
				} else {
					str += expr[i];
					i++;
				}
			}
			i++; // closing quote
			tokens.push({ type: "STRING", value: str });
			continue;
		}
		const twoChar = expr.slice(i, i + 2);
		if (["==", "!=", "<>", "<=", ">="].includes(twoChar)) {
			tokens.push({ type: "OP", value: twoChar });
			i += 2;
			continue;
		}
		if (["=", "<", ">"].includes(ch)) {
			tokens.push({ type: "OP", value: ch });
			i++;
			continue;
		}
		// Numbers (including negative)
		if (/[0-9]/.test(ch) || (ch === "-" && /[0-9]/.test(expr[i + 1] || ""))) {
			let num = ch;
			i++;
			while (i < expr.length && /[0-9.]/.test(expr[i])) {
				num += expr[i];
				i++;
			}
			tokens.push({ type: "NUMBER", value: Number(num) });
			continue;
		}
		// Backtick quoted identifier
		if (ch === "`") {
			i++;
			let ident = "";
			while (i < expr.length && expr[i] !== "`") {
				ident += expr[i];
				i++;
			}
			i++;
			tokens.push({ type: "IDENT", value: ident });
			continue;
		}
		// Identifiers / Keywords
		if (/[\p{L}_]/u.test(ch)) {
			let word = "";
			while (i < expr.length && /[\p{L}0-9_.-]/u.test(expr[i])) {
				word += expr[i];
				i++;
			}
			const upper = word.toUpperCase();
			if (["AND", "OR", "NOT"].includes(upper)) {
				tokens.push({ type: upper, value: upper });
			} else if (["CONTAINS", "LIKE", "STARTSWITH", "ENDSWITH"].includes(upper)) {
				tokens.push({ type: "OP", value: upper });
			} else {
				tokens.push({ type: "IDENT", value: word });
			}
			continue;
		}
		throw new Error(`Token inesperado na cláusula WHERE: "${ch}"`);
	}
	return tokens;
}

function resolveColumnIndex(name, headers) {
	const cleaned = name.trim().replace(/^["`]|["`]$/g, "");
	if (/^NR$/i.test(cleaned)) return { type: "NR" };

	const rbqlMatch = /^a(\d+)$/i.exec(cleaned);
	if (rbqlMatch) {
		const idx = parseInt(rbqlMatch[1], 10) - 1;
		return { type: "COL", index: idx };
	}

	const lower = cleaned.toLowerCase();
	const headerIdx = headers.findIndex((h) => h.trim().toLowerCase() === lower);
	if (headerIdx !== -1) {
		return { type: "COL", index: headerIdx };
	}

	return null;
}

function getValueFromRow(ref, row, rowNumber) {
	if (ref.type === "NR") return rowNumber;
	return row[ref.index] ?? "";
}

function compareValues(left, op, right) {
	const lStr = String(left ?? "").trim();
	const rStr = String(right ?? "").trim();

	if (op === "CONTAINS") {
		return lStr.toLowerCase().includes(rStr.toLowerCase());
	}
	if (op === "STARTSWITH") {
		return lStr.toLowerCase().startsWith(rStr.toLowerCase());
	}
	if (op === "ENDSWITH") {
		return lStr.toLowerCase().endsWith(rStr.toLowerCase());
	}
	if (op === "LIKE") {
		const escaped = rStr
			.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
			.replace(/%/g, ".*")
			.replace(/_/g, ".");
		return new RegExp(`^${escaped}$`, "i").test(lStr);
	}

	const lNum = lStr !== "" ? Number(lStr.replace(",", ".")) : NaN;
	const rNum = typeof right === "number" ? right : (rStr !== "" ? Number(rStr.replace(",", ".")) : NaN);
	const bothNumeric = Number.isFinite(lNum) && Number.isFinite(rNum);

	if (bothNumeric) {
		switch (op) {
			case "=":
			case "==":
				return lNum === rNum;
			case "!=":
			case "<>":
				return lNum !== rNum;
			case "<":
				return lNum < rNum;
			case "<=":
				return lNum <= rNum;
			case ">":
				return lNum > rNum;
			case ">=":
				return lNum >= rNum;
		}
	}

	const lLow = lStr.toLowerCase();
	const rLow = rStr.toLowerCase();
	switch (op) {
		case "=":
		case "==":
			return lLow === rLow;
		case "!=":
		case "<>":
			return lLow !== rLow;
		case "<":
			return lLow < rLow;
		case "<=":
			return lLow <= rLow;
		case ">":
			return lLow > rLow;
		case ">=":
			return lLow >= rLow;
		default:
			throw new Error(`Operador não suportado: ${op}`);
	}
}

function compileWherePredicate(whereClause, headers) {
	const tokens = tokenizeWhere(whereClause);
	let pos = 0;

	function peek() {
		return tokens[pos];
	}

	function consume() {
		return tokens[pos++];
	}

	function parseOr() {
		let left = parseAnd();
		while (peek() && peek().type === "OR") {
			consume();
			const right = parseAnd();
			const prev = left;
			left = (row, nr) => prev(row, nr) || right(row, nr);
		}
		return left;
	}

	function parseAnd() {
		let left = parseNot();
		while (peek() && peek().type === "AND") {
			consume();
			const right = parseNot();
			const prev = left;
			left = (row, nr) => prev(row, nr) && right(row, nr);
		}
		return left;
	}

	function parseNot() {
		if (peek() && peek().type === "NOT") {
			consume();
			const inner = parseNot();
			return (row, nr) => !inner(row, nr);
		}
		return parsePrimary();
	}

	function evalOperand(tok) {
		if (!tok) throw new Error("Expressão WHERE incompleta");
		if (tok.type === "STRING" || tok.type === "NUMBER") {
			return () => tok.value;
		}
		if (tok.type === "IDENT") {
			if (tok.value.toUpperCase() === "NULL" || tok.value.toUpperCase() === "EMPTY") {
				return () => "";
			}
			const ref = resolveColumnIndex(tok.value, headers);
			if (ref) {
				return (row, nr) => getValueFromRow(ref, row, nr);
			}
			return () => tok.value;
		}
		throw new Error(`Operando inválido na cláusula WHERE: ${tok.value}`);
	}

	function parsePrimary() {
		if (peek() && peek().type === "(") {
			consume();
			const expr = parseOr();
			if (!peek() || peek().type !== ")") {
				throw new Error("Parêntese ')' esperado na cláusula WHERE");
			}
			consume();
			return expr;
		}

		const leftFn = evalOperand(consume());
		const opTok = consume();
		if (!opTok || opTok.type !== "OP") {
			throw new Error("Operador de comparação esperado na cláusula WHERE");
		}
		const rightFn = evalOperand(consume());
		return (row, nr) => compareValues(leftFn(row, nr), opTok.value, rightFn(row, nr));
	}

	const predicate = parseOr();
	if (pos < tokens.length) {
		throw new Error(`Trecho inesperado na cláusula WHERE: "${tokens[pos].value}"`);
	}
	return predicate;
}

function executeCsvQuery(queryStr, text, delimiter, commentPrefix, hasHeader) {
	const trimmed = queryStr.trim();
	if (!trimmed) {
		throw new Error("Digite uma consulta (ex.: SELECT * LIMIT 20)");
	}

	const regex =
		/^SELECT\s+(DISTINCT\s+)?(.+?)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER\s+BY\s+(.+?))?(?:\s+LIMIT\s+(\d+))?\s*;?$/i;
	const match = regex.exec(trimmed);
	if (!match) {
		throw new Error(
			"Sintaxe inválida. Use: SELECT [DISTINCT] <colunas|*> [WHERE <condição>] [ORDER BY <col> [ASC|DESC]] [LIMIT <n>]"
		);
	}

	const isDistinct = Boolean(match[1]);
	const selectPart = match[2].trim();
	const wherePart = match[3] ? match[3].trim() : null;
	const orderPart = match[4] ? match[4].trim() : null;
	const limitCount = match[5] ? parseInt(match[5], 10) : null;

	const rawLines = text
		.split(/\r?\n/)
		.filter((l) => l.trim().length > 0 && !isCommentLine(l, commentPrefix));

	if (rawLines.length === 0) {
		return { headers: [], rows: [] };
	}

	const allRows = rawLines.map((l) => parseCsvLine(l, delimiter));
	const sourceHeaders = hasHeader
		? allRows[0].map((h) => h.trim())
		: allRows[0].map((_, idx) => `a${idx + 1}`);
	const dataRows = hasHeader ? allRows.slice(1) : allRows;

	// Build entries with original 1-based row number
	let entries = dataRows.map((row, idx) => ({ row, nr: idx + 1 }));

	// WHERE
	if (wherePart) {
		const predicate = compileWherePredicate(wherePart, sourceHeaders);
		entries = entries.filter((entry) => predicate(entry.row, entry.nr));
	}

	// ORDER BY
	if (orderPart) {
		const orderMatch = /^(.+?)(?:\s+(ASC|DESC))?$/i.exec(orderPart);
		const colName = orderMatch[1].trim();
		const desc = orderMatch[2] && orderMatch[2].toUpperCase() === "DESC";
		const ref = resolveColumnIndex(colName, sourceHeaders);
		if (!ref) {
			throw new Error(`Coluna não encontrada no ORDER BY: "${colName}"`);
		}
		entries.sort((a, b) => {
			const va = getValueFromRow(ref, a.row, a.nr);
			const vb = getValueFromRow(ref, b.row, b.nr);
			const na = String(va).trim() !== "" ? Number(String(va).replace(",", ".")) : NaN;
			const nb = String(vb).trim() !== "" ? Number(String(vb).replace(",", ".")) : NaN;
			let cmp;
			if (Number.isFinite(na) && Number.isFinite(nb)) {
				cmp = na - nb;
			} else {
				cmp = String(va).localeCompare(String(vb), undefined, { numeric: true });
			}
			return desc ? -cmp : cmp;
		});
	}

	// SELECT projection
	let outHeaders = [];
	let projectors = [];

	if (selectPart === "*") {
		outHeaders = [...sourceHeaders];
		projectors = sourceHeaders.map((_, idx) => (row) => row[idx] ?? "");
	} else {
		const cols = selectPart.split(",").map((c) => c.trim()).filter(Boolean);
		for (const colExpr of cols) {
			const asMatch = /^(.+?)\s+AS\s+(.+)$/i.exec(colExpr);
			const rawCol = asMatch ? asMatch[1].trim() : colExpr;
			const alias = asMatch ? asMatch[2].trim().replace(/^["`]|["`]$/g, "") : null;

			const ref = resolveColumnIndex(rawCol, sourceHeaders);
			if (!ref) {
				throw new Error(`Coluna não encontrada no SELECT: "${rawCol}"`);
			}
			if (ref.type === "NR") {
				outHeaders.push(alias || "NR");
				projectors.push((_, nr) => String(nr));
			} else {
				outHeaders.push(alias || sourceHeaders[ref.index] || `a${ref.index + 1}`);
				projectors.push((row) => row[ref.index] ?? "");
			}
		}
	}

	let outRows = entries.map((entry) =>
		projectors.map((fn) => fn(entry.row, entry.nr))
	);

	// DISTINCT
	if (isDistinct) {
		const seen = new Set();
		outRows = outRows.filter((r) => {
			const key = JSON.stringify(r);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	}

	// LIMIT
	if (limitCount !== null) {
		outRows = outRows.slice(0, limitCount);
	}

	return { headers: outHeaders, rows: outRows };
}

/* ============================================================================
 * CODEMIRROR 6 EXTENSIONS (Multi-Cursor, Rainbow Highlighting, Zebra, Hover)
 * ========================================================================== */

function getWordRangeAt(doc, pos) {
	const line = doc.lineAt(pos);
	const text = line.text;
	const offset = pos - line.from;
	const wordChar = /[\p{L}\p{N}_]/u;

	let start = offset;
	while (start > 0 && wordChar.test(text[start - 1])) start--;
	let end = offset;
	while (end < text.length && wordChar.test(text[end])) end++;

	if (end > start) {
		return { from: line.from + start, to: line.from + end };
	}
	return null;
}

function addCursorVertical(view, direction) {
	const doc = view.state.doc;
	const currentRanges = view.state.selection.ranges;
	const added = [];

	for (const r of currentRanges) {
		const line = doc.lineAt(r.head);
		const colOffset = r.head - line.from;
		const targetLineNum = line.number + direction;
		if (targetLineNum >= 1 && targetLineNum <= doc.lines) {
			const targetLine = doc.line(targetLineNum);
			const targetPos = targetLine.from + Math.min(colOffset, targetLine.length);
			added.push(EditorSelection.cursor(targetPos));
		}
	}

	if (added.length === 0) return false;
	const merged = mergeSelectionRanges(currentRanges, added);
	const mainIdx = direction > 0 ? merged.length - 1 : 0;
	view.dispatch({
		selection: EditorSelection.create(merged, mainIdx),
		scrollIntoView: true,
	});
	return true;
}

function selectNextOccurrence(view) {
	const sel = view.state.selection;
	const doc = view.state.doc;
	const main = sel.main;

	if (main.empty) {
		const word = getWordRangeAt(doc, main.head);
		if (!word) return false;
		view.dispatch({
			selection: EditorSelection.single(word.from, word.to),
			scrollIntoView: true,
		});
		return true;
	}

	const needle = doc.sliceString(main.from, main.to);
	if (!needle) return false;

	const fullText = doc.toString();
	const isAlreadySelected = (from, to) =>
		sel.ranges.some((r) => r.from === from && r.to === to);

	let searchPos = main.to;
	let foundIdx = -1;
	while (searchPos <= fullText.length) {
		const idx = fullText.indexOf(needle, searchPos);
		if (idx === -1) break;
		if (!isAlreadySelected(idx, idx + needle.length)) {
			foundIdx = idx;
			break;
		}
		searchPos = idx + 1;
	}

	// Wrap around to start of document
	if (foundIdx === -1) {
		searchPos = 0;
		while (searchPos < main.from) {
			const idx = fullText.indexOf(needle, searchPos);
			if (idx === -1 || idx >= main.from) break;
			if (!isAlreadySelected(idx, idx + needle.length)) {
				foundIdx = idx;
				break;
			}
			searchPos = idx + 1;
		}
	}

	if (foundIdx === -1) return true;

	const newRange = EditorSelection.range(foundIdx, foundIdx + needle.length);
	const merged = mergeSelectionRanges(sel.ranges, [newRange]);
	const newMainIdx = Math.max(
		0,
		merged.findIndex((r) => r.from === foundIdx && r.to === foundIdx + needle.length)
	);

	view.dispatch({
		selection: EditorSelection.create(merged, newMainIdx),
		effects: EditorView.scrollIntoView(foundIdx),
	});
	return true;
}

function selectAllOccurrences(view) {
	const sel = view.state.selection;
	const doc = view.state.doc;
	const main = sel.main;

	let needle = "";
	if (main.empty) {
		const word = getWordRangeAt(doc, main.head);
		if (!word) return false;
		needle = doc.sliceString(word.from, word.to);
	} else {
		needle = doc.sliceString(main.from, main.to);
	}
	if (!needle) return false;

	const fullText = doc.toString();
	const ranges = [];
	let pos = 0;
	while (pos <= fullText.length) {
		const idx = fullText.indexOf(needle, pos);
		if (idx === -1) break;
		ranges.push(EditorSelection.range(idx, idx + needle.length));
		pos = idx + needle.length;
	}

	if (ranges.length === 0) return false;
	view.dispatch({
		selection: EditorSelection.create(ranges, 0),
	});
	return true;
}

function addCursorsAtLineEnds(view) {
	const doc = view.state.doc;
	const cursors = [];
	const seenLines = new Set();

	for (const r of view.state.selection.ranges) {
		const startLine = doc.lineAt(r.from).number;
		const endLine = doc.lineAt(r.to).number;
		for (let ln = startLine; ln <= endLine; ln++) {
			if (seenLines.has(ln)) continue;
			seenLines.add(ln);
			cursors.push(EditorSelection.cursor(doc.line(ln).to));
		}
	}

	if (cursors.length === 0) return false;
	view.dispatch({
		selection: EditorSelection.create(cursors, cursors.length - 1),
	});
	return true;
}

function collapseMultiCursor(view) {
	if (view.state.selection.ranges.length <= 1) return false;
	view.dispatch({
		selection: EditorSelection.cursor(view.state.selection.main.head),
	});
	return true;
}

const QUICK_TEXT_TRANSFORMS = [
	{
		title: "MAIÚSCULAS (UPPERCASE)",
		icon: "case-upper",
		fn: (s) => s.toUpperCase(),
	},
	{
		title: "minúsculas (lowercase)",
		icon: "case-lower",
		fn: (s) => s.toLowerCase(),
	},
	{
		title: "Título (Title Case)",
		icon: "case-sensitive",
		fn: (s) =>
			s
				.toLowerCase()
				.replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase()),
	},
	{
		title: "Frase (Sentence case)",
		icon: "type",
		fn: (s) =>
			s
				.toLowerCase()
				.replace(/(^\s*|[.!?\n]\s*)(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase()),
	},
	{
		separatorBefore: true,
		title: "Retirar acentuações",
		icon: "sparkles",
		fn: (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, ""),
	},
	{
		title: "Limpar (espaços duplos no meio)",
		icon: "eraser",
		fn: (s) => s.replace(/[ \t]{2,}/g, " "),
	},
	{
		title: "Trim (espaços nas laterais)",
		icon: "scissors",
		fn: (s) =>
			s
				.split(/\r?\n/)
				.map((line) => line.trim())
				.join("\n"),
	},
	{
		title: "Limpar + Trim",
		icon: "wand-2",
		fn: (s) =>
			s
				.split(/\r?\n/)
				.map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
				.join("\n"),
	},
];

function createBoxSelectionExtension() {
	return EditorView.domEventHandlers({
		mousedown(event, view) {
			if (event.button !== 0 || !event.altKey || !event.shiftKey) {
				return false;
			}

			const getPosFromCoords = (clientX, clientY) => {
				const rect = view.contentDOM.getBoundingClientRect();
				const clampedX = Math.max(rect.left + 1, Math.min(clientX, rect.right - 1));
				const clampedY = Math.max(rect.top + 1, Math.min(clientY, rect.bottom - 1));
				return view.posAtCoords({ x: clampedX, y: clampedY }, false);
			};

			const startPos = getPosFromCoords(event.clientX, event.clientY);
			if (startPos == null) return false;

			event.preventDefault();
			view.focus();

			const doc = view.state.doc;
			const startLineInfo = doc.lineAt(startPos);
			const startLineNum = startLineInfo.number;
			const startCol = startPos - startLineInfo.from;

			const applyBox = (clientX, clientY) => {
				const curPos = getPosFromCoords(clientX, clientY);
				if (curPos == null) return;

				const currentDoc = view.state.doc;
				const endLineInfo = currentDoc.lineAt(curPos);
				const endLineNum = endLineInfo.number;
				const endCol = curPos - endLineInfo.from;

				const minLine = Math.min(startLineNum, endLineNum);
				const maxLine = Math.max(startLineNum, endLineNum);
				const ranges = [];

				for (let ln = minLine; ln <= maxLine; ln++) {
					const line = currentDoc.line(ln);
					const anchor = line.from + Math.min(startCol, line.length);
					const head = line.from + Math.min(endCol, line.length);
					ranges.push(EditorSelection.range(anchor, head));
				}

				if (ranges.length > 0) {
					const mainIdx = endLineNum >= startLineNum ? ranges.length - 1 : 0;
					view.dispatch({
						selection: EditorSelection.create(ranges, mainIdx),
					});
				}
			};

			applyBox(event.clientX, event.clientY);

			const onMouseMove = (moveEvent) => {
				moveEvent.preventDefault();
				applyBox(moveEvent.clientX, moveEvent.clientY);
			};

			const onMouseUp = () => {
				window.removeEventListener("mousemove", onMouseMove, true);
				window.removeEventListener("mouseup", onMouseUp, true);
			};

			window.addEventListener("mousemove", onMouseMove, true);
			window.addEventListener("mouseup", onMouseUp, true);
			return true;
		},
	});
}

function createRainbowCsvExtension(delimiter, commentPrefix, zebraStriping) {
	return ViewPlugin.fromClass(
		class {
			constructor(view) {
				this.decorations = this.buildDecorations(view);
			}

			update(update) {
				if (update.docChanged || update.viewportChanged) {
					this.decorations = this.buildDecorations(update.view);
				}
			}

			buildDecorations(view) {
				const builder = new RangeSetBuilder();
				const doc = view.state.doc;
				let lastLineNum = -1;

				for (const { from, to } of view.visibleRanges) {
					const startLine = doc.lineAt(from).number;
					const endLine = doc.lineAt(to).number;

					for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
						if (lineNum <= lastLineNum) continue;
						lastLineNum = lineNum;

						const line = doc.line(lineNum);
						const text = line.text;

						if (zebraStriping && lineNum % 2 === 0) {
							builder.add(
								line.from,
								line.from,
								Decoration.line({ class: "csv-zebra-line" })
							);
						}

						if (isCommentLine(text, commentPrefix)) {
							if (text.length > 0) {
								builder.add(
									line.from,
									line.to,
									Decoration.mark({ class: "csv-comment-line" })
								);
							}
							continue;
						}

						const tokens = splitRawTokens(text, delimiter);
						for (let colIndex = 0; colIndex < tokens.length; colIndex++) {
							const tok = tokens[colIndex];
							if (tok.to > tok.from) {
								builder.add(
									line.from + tok.from,
									line.from + tok.to,
									Decoration.mark({
										class: `csv-color-${colIndex % RAINBOW_COLORS_COUNT}`,
									})
								);
							}
						}
					}
				}

				return builder.finish();
			}
		},
		{
			decorations: (plugin) => plugin.decorations,
		}
	);
}

function createCsvHoverTooltip(delimiter, commentPrefix, hasHeader) {
	if (typeof cmView.hoverTooltip !== "function") {
		return [];
	}

	return cmView.hoverTooltip((view, pos) => {
		const doc = view.state.doc;
		const line = doc.lineAt(pos);
		if (line.text.trim().length === 0 || isCommentLine(line.text, commentPrefix)) {
			return null;
		}

		const offsetInLine = pos - line.from;
		const { colIndex } = findColumnAtOffset(line.text, offsetInLine, delimiter);
		const headers = hasHeader
			? extractHeaderCells(doc.toString(), delimiter, commentPrefix)
			: [];
		const headerName = headers[colIndex] || `Coluna ${colIndex + 1}`;

		return {
			pos,
			above: true,
			create() {
				const dom = document.createElement("div");
				dom.className = "csv-hover-tooltip";

				const colBadge = document.createElement("span");
				colBadge.className = `csv-hover-col csv-color-${colIndex % RAINBOW_COLORS_COUNT}`;
				colBadge.textContent = `a${colIndex + 1} (#${colIndex + 1})`;

				const headerEl = document.createElement("span");
				headerEl.className = "csv-hover-header";
				headerEl.textContent = headerName;

				const rowEl = document.createElement("span");
				rowEl.className = "csv-hover-row";
				rowEl.textContent = `Linha ${line.number}`;

				dom.appendChild(colBadge);
				dom.appendChild(headerEl);
				dom.appendChild(rowEl);

				return { dom };
			},
		};
	});
}

/* ============================================================================
 * OBSIDIAN CSV VIEW
 * ========================================================================== */

class CsvView extends TextFileView {
	constructor(leaf, plugin) {
		super(leaf);
		this.plugin = plugin;
		this.currentMode = "source";
		this.isTableEditMode = false;
		this.delimiterSetting = plugin.settings.defaultDelimiter || "auto";
		this.showLintPanel = false;
		this.showQueryPanel = false;
		this.lastQueryText = "SELECT * LIMIT 50";
		this.lastQueryResult = null;
		this.lastQueryError = null;
		this.editor = null;
		this.statusBarEl = null;
		this.statusSaveEl = null;
		this.saveBtnEl = null;
		this.lintBadgeEl = null;
		this.stickyHeaderEl = null;
		this.selectedColumns = new Set();
		this.savedData = "";
		this.isDirty = false;

		this.addAction("table", "Alternar visualização (Source / Table)", () => {
			this.currentMode = this.currentMode === "source" ? "table" : "source";
			this.renderCurrentMode();
		});

		this.registerDomEvent(this.contentEl, "keydown", (e) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
				e.preventDefault();
				this.saveDocument(true);
			}
		});
	}

	getViewType() {
		return VIEW_TYPE_CSV;
	}

	getDisplayText() {
		return this.file ? this.file.name : "RainbowCSV";
	}

	getViewData() {
		return this.data;
	}

	setViewData(data, clear) {
		this.data = data;
		this.savedData = data;
		this.isDirty = false;
		if (clear) {
			if (this.file && this.file.extension === "tsv") {
				this.delimiterSetting = "\t";
			} else {
				this.delimiterSetting = this.plugin.settings.defaultDelimiter || "auto";
			}
			this.lastQueryResult = null;
			this.lastQueryError = null;
			this.selectedColumns.clear();
		}
		this.renderCurrentMode();
	}

	async save(clear) {
		await super.save(clear);
		this.savedData = this.data;
		this.isDirty = false;
		this.updateSaveUI();
	}

	async saveDocument(showNotice = true) {
		if (!this.file) return;
		await this.save();
		if (showNotice) {
			new Notice("Arquivo salvo!");
		}
	}

	handleDataChanged() {
		this.isDirty = this.data !== this.savedData;
		this.updateSaveUI();
		if (this.plugin.settings.autoSave) {
			this.requestSave();
		}
	}

	updateSaveUI() {
		if (this.saveBtnEl) {
			if (this.isDirty) {
				this.saveBtnEl.setText("Salvar *");
				this.saveBtnEl.addClass("mod-cta");
				this.saveBtnEl.removeClass("csv-save-clean");
				this.saveBtnEl.disabled = false;
			} else {
				this.saveBtnEl.setText("Salvo");
				this.saveBtnEl.removeClass("mod-cta");
				this.saveBtnEl.addClass("csv-save-clean");
				this.saveBtnEl.disabled = true;
			}
		}

		if (this.statusSaveEl) {
			if (this.isDirty) {
				this.statusSaveEl.setText("● Não salvo");
				this.statusSaveEl.className = "csv-status-unsaved";
			} else {
				this.statusSaveEl.setText(
					this.plugin.settings.autoSave ? "Auto-save" : "Salvo"
				);
				this.statusSaveEl.className = "csv-status-saved";
			}
		}
	}

	getActiveDelimiter() {
		if (this.delimiterSetting === "custom") {
			return this.plugin.settings.customDelimiter || ",";
		}
		if (this.delimiterSetting === "auto") {
			return detectDelimiter(this.data, this.plugin.settings.commentPrefix);
		}
		return this.delimiterSetting;
	}

	applyTextTransform(newText) {
		if (newText === this.data) return;
		if (this.currentMode === "source" && this.editor) {
			// Dispatch via CodeMirror so Ctrl+Z cleanly undoes Align/Shrink
			this.editor.dispatch({
				changes: {
					from: 0,
					to: this.editor.state.doc.length,
					insert: newText,
				},
			});
		} else {
			this.data = newText;
			this.handleDataChanged();
			this.renderCurrentMode();
		}
	}

	jumpToLine(lineNumber) {
		if (this.currentMode !== "source") {
			this.currentMode = "source";
			this.renderCurrentMode();
		}
		if (!this.editor) return;
		const doc = this.editor.state.doc;
		const safeLine = Math.max(1, Math.min(lineNumber, doc.lines));
		const lineInfo = doc.line(safeLine);
		this.editor.dispatch({
			selection: { anchor: lineInfo.from },
			effects: EditorView.scrollIntoView(lineInfo.from, { y: "center" }),
		});
		this.editor.focus();
	}

	updateStickyHeaderSelectionUI() {
		if (!this.stickyHeaderEl) return;
		const chips = this.stickyHeaderEl.querySelectorAll(".csv-sticky-chip");
		chips.forEach((chip, idx) => {
			if (this.selectedColumns.has(idx)) {
				chip.addClass("csv-sticky-chip-selected");
			} else {
				chip.removeClass("csv-sticky-chip-selected");
			}
		});
	}

	selectColumnInEditor(colIndex, { includeHeader = false, addToSelection = false } = {}) {
		if (this.currentMode !== "source" || !this.editor) return;
		const activeDelimiter = this.getActiveDelimiter();
		const commentPrefix = this.plugin.settings.commentPrefix;
		const hasHeader = this.plugin.settings.hasHeader;

		const ranges = getColumnRangesInDoc(
			this.editor.state.doc,
			colIndex,
			activeDelimiter,
			commentPrefix,
			includeHeader,
			hasHeader
		);
		if (ranges.length === 0) {
			new Notice("Nenhum valor encontrado nesta coluna.");
			return;
		}

		let finalRanges = ranges;
		if (addToSelection) {
			const currentRanges = this.editor.state.selection.ranges;
			const hasMeaningfulExisting =
				this.selectedColumns.size > 0 ||
				currentRanges.length > 1 ||
				(currentRanges.length === 1 && !currentRanges[0].empty);
			if (hasMeaningfulExisting) {
				finalRanges = mergeSelectionRanges(currentRanges, ranges);
			}
			this.selectedColumns.add(colIndex);
		} else {
			this.selectedColumns.clear();
			this.selectedColumns.add(colIndex);
		}

		this.editor.dispatch({
			selection: EditorSelection.create(finalRanges, 0),
		});
		this.editor.focus();
		this.updateStickyHeaderSelectionUI();
	}

	transformEditorSelection(transformFn) {
		if (this.currentMode !== "source" || !this.editor) return;
		const state = this.editor.state;
		const transaction = state.changeByRange((range) => {
			if (range.empty) return { range };
			const selected = state.doc.sliceString(range.from, range.to);
			const transformed = transformFn(selected);
			if (transformed === selected) return { range };
			return {
				changes: { from: range.from, to: range.to, insert: transformed },
				range: EditorSelection.range(
					range.from,
					range.from + transformed.length
				),
			};
		});
		this.editor.dispatch(transaction);
		this.editor.focus();
	}

	addQuickTextTransformsToMenu(menu) {
		const populate = (targetMenu) => {
			for (const tr of QUICK_TEXT_TRANSFORMS) {
				if (tr.separatorBefore) {
					targetMenu.addSeparator();
				}
				targetMenu.addItem((item) => {
					item.setTitle(tr.title)
						.setIcon(tr.icon)
						.onClick(() => {
							this.transformEditorSelection(tr.fn);
						});
				});
			}
		};

		let addedAsSubmenu = false;
		menu.addItem((item) => {
			item.setTitle("Edições rápidas (seleção)").setIcon("wand-2");
			if (typeof item.setSubmenu === "function") {
				const submenu = item.setSubmenu();
				populate(submenu);
				addedAsSubmenu = true;
			} else {
				item.setDisabled(true);
			}
		});

		if (!addedAsSubmenu) {
			populate(menu);
		}
	}

	showColumnContextMenu(event, colIndex, { fromTable = false } = {}) {
		const activeDelimiter = this.getActiveDelimiter();
		const commentPrefix = this.plugin.settings.commentPrefix;
		const hasHeader = this.plugin.settings.hasHeader;
		const headers = hasHeader
			? extractHeaderCells(this.data, activeDelimiter, commentPrefix)
			: [];
		const headerName = headers[colIndex] || `Coluna ${colIndex + 1}`;

		const menu = new Menu();

		const hasEditorSelection =
			!fromTable &&
			this.editor &&
			this.editor.state.selection.ranges.some((r) => !r.empty);

		if (hasEditorSelection) {
			this.addQuickTextTransformsToMenu(menu);
			menu.addSeparator();
		}

		menu.addItem((item) => {
			item.setTitle(`Coluna a${colIndex + 1}: ${headerName}`)
				.setDisabled(true);
		});

		menu.addSeparator();

		if (!fromTable) {
			menu.addItem((item) => {
				item.setTitle(
					hasHeader ? "Selecionar coluna (somente dados)" : "Selecionar coluna"
				)
					.setIcon("columns")
					.onClick(() => {
						this.selectColumnInEditor(colIndex, {
							includeHeader: false,
							addToSelection: false,
						});
					});
			});

			if (hasHeader) {
				menu.addItem((item) => {
					item.setTitle("Selecionar coluna (com cabeçalho)")
						.setIcon("table-columns")
						.onClick(() => {
							this.selectColumnInEditor(colIndex, {
								includeHeader: true,
								addToSelection: false,
							});
						});
				});
			}

			menu.addItem((item) => {
				item.setTitle("Adicionar coluna à seleção")
					.setIcon("plus")
					.onClick(() => {
						this.selectColumnInEditor(colIndex, {
							includeHeader: false,
							addToSelection: true,
						});
					});
			});
		} else {
			menu.addItem((item) => {
				item.setTitle("Selecionar esta coluna")
					.setIcon("columns")
					.onClick(() => {
						this.selectedColumns.clear();
						this.selectedColumns.add(colIndex);
						this.renderCurrentMode();
					});
			});

			const isSelected = this.selectedColumns.has(colIndex);
			menu.addItem((item) => {
				item.setTitle(
					isSelected
						? "Remover coluna da seleção"
						: "Adicionar coluna à seleção"
				)
					.setIcon(isSelected ? "minus" : "plus")
					.onClick(() => {
						if (isSelected) {
							this.selectedColumns.delete(colIndex);
						} else {
							this.selectedColumns.add(colIndex);
						}
						this.renderCurrentMode();
					});
			});

			if (this.selectedColumns.size > 0) {
				menu.addItem((item) => {
					item.setTitle("Limpar seleção de colunas")
						.setIcon("x")
						.onClick(() => {
							this.selectedColumns.clear();
							this.renderCurrentMode();
						});
				});
			}
		}

		menu.addSeparator();

		const hasMultiSelected =
			this.selectedColumns.size > 1 && this.selectedColumns.has(colIndex);

		if (hasHeader) {
			menu.addItem((item) => {
				item.setTitle("Copiar coluna (somente dados)")
					.setIcon("copy")
					.onClick(async () => {
						const vals = extractColumnValues(
							this.data,
							colIndex,
							activeDelimiter,
							commentPrefix,
							false,
							hasHeader
						);
						await navigator.clipboard.writeText(vals.join("\n"));
						new Notice(`Coluna a${colIndex + 1} copiada (${vals.length} linhas).`);
					});
			});
		}

		menu.addItem((item) => {
			item.setTitle(
				hasHeader ? "Copiar coluna (com cabeçalho)" : "Copiar coluna"
			)
				.setIcon("copy")
				.onClick(async () => {
					const vals = extractColumnValues(
						this.data,
						colIndex,
						activeDelimiter,
						commentPrefix,
						true,
						hasHeader
					);
					await navigator.clipboard.writeText(vals.join("\n"));
					new Notice(`Coluna a${colIndex + 1} copiada (${vals.length} linhas).`);
				});
		});

		if (hasMultiSelected) {
			const colsList = [...this.selectedColumns].sort((a, b) => a - b);
			menu.addItem((item) => {
				item.setTitle(`Copiar ${colsList.length} colunas selecionadas (CSV)`)
					.setIcon("clipboard-copy")
					.onClick(async () => {
						const { headers: outH, rows: outR } = extractMultipleColumns(
							this.data,
							colsList,
							activeDelimiter,
							commentPrefix,
							true,
							hasHeader
						);
						const outLines = (hasHeader ? [outH, ...outR] : outR).map((r) =>
							r
								.map((c) => serializeCsvCell(c, activeDelimiter))
								.join(activeDelimiter)
						);
						await navigator.clipboard.writeText(outLines.join("\n"));
						new Notice(`${colsList.length} colunas copiadas como CSV!`);
					});
			});

			menu.addItem((item) => {
				item.setTitle(`Copiar ${colsList.length} colunas selecionadas (Markdown)`)
					.setIcon("table")
					.onClick(async () => {
						const { headers: outH, rows: outR } = extractMultipleColumns(
							this.data,
							colsList,
							activeDelimiter,
							commentPrefix,
							true,
							hasHeader
						);
						await navigator.clipboard.writeText(rowsToMarkdownTable(outH, outR));
						new Notice(`${colsList.length} colunas copiadas como Markdown!`);
					});
			});
		} else {
			menu.addItem((item) => {
				item.setTitle("Copiar coluna como Markdown")
					.setIcon("table")
					.onClick(async () => {
						const { headers: outH, rows: outR } = extractMultipleColumns(
							this.data,
							[colIndex],
							activeDelimiter,
							commentPrefix,
							true,
							hasHeader
						);
						await navigator.clipboard.writeText(rowsToMarkdownTable(outH, outR));
						new Notice(`Coluna a${colIndex + 1} copiada como Markdown!`);
					});
			});
		}

		menu.addSeparator();

		menu.addItem((item) => {
			const targetCols = hasMultiSelected
				? [...this.selectedColumns].sort((a, b) => a - b)
				: [colIndex];
			const colsSql = targetCols.map((i) => `a${i + 1}`).join(", ");
			item.setTitle(
				targetCols.length > 1
					? `Consultar ${targetCols.length} colunas no Query`
					: "Consultar coluna no Query"
			)
				.setIcon("search")
				.onClick(() => {
					this.lastQueryText = `SELECT ${colsSql}`;
					this.showQueryPanel = true;
					try {
						this.lastQueryResult = executeCsvQuery(
							this.lastQueryText,
							this.data,
							activeDelimiter,
							commentPrefix,
							hasHeader
						);
						this.lastQueryError = null;
					} catch (err) {
						this.lastQueryResult = null;
						this.lastQueryError = err.message || String(err);
					}
					this.renderCurrentMode();
				});
		});

		menu.addItem((item) => {
			item.setTitle("Excluir coluna")
				.setIcon("trash")
				.onClick(() => {
					const updated = removeColumnFromCsvText(
						this.data,
						colIndex,
						activeDelimiter,
						commentPrefix
					);
					this.selectedColumns.clear();
					this.applyTextTransform(updated);
					new Notice(`Coluna a${colIndex + 1} removida (Ctrl+Z para desfazer).`);
				});
		});

		menu.showAtMouseEvent(event);
	}

	renderToolbar() {
		const toolbar = this.contentEl.createDiv({ cls: "csv-toolbar" });
		const activeDelimiter = this.getActiveDelimiter();
		const commentPrefix = this.plugin.settings.commentPrefix;

		// Left group: Delimiter selector + Mode switcher
		const leftGroup = toolbar.createDiv({ cls: "csv-toolbar-group" });

		leftGroup.createEl("label", {
			text: "Separador:",
			cls: "csv-toolbar-label",
		});

		const select = leftGroup.createEl("select", {
			cls: "dropdown csv-delimiter-select",
		});

		const detected = detectDelimiter(this.data, commentPrefix);
		for (const item of DELIMITER_OPTIONS) {
			let label = item.label;
			if (item.value === "auto") {
				label = `Auto (${getDelimiterShortName(detected)})`;
			} else if (item.value === "custom") {
				label = `Custom (${this.plugin.settings.customDelimiter || ","})`;
			}
			const option = select.createEl("option", {
				value: item.value,
				text: label,
			});
			if (item.value === this.delimiterSetting) {
				option.selected = true;
			}
		}

		select.onchange = () => {
			this.delimiterSetting = select.value;
			this.renderCurrentMode();
		};

		const modeBtn = leftGroup.createEl("button", {
			text: this.currentMode === "source" ? "Tabela" : "Código",
			cls: "csv-toolbar-btn",
		});
		modeBtn.onclick = () => {
			this.currentMode = this.currentMode === "source" ? "table" : "source";
			this.renderCurrentMode();
		};

		this.saveBtnEl = leftGroup.createEl("button", {
			text: this.isDirty ? "Salvar *" : "Salvo",
			cls: `csv-toolbar-btn ${this.isDirty ? "mod-cta" : "csv-save-clean"}`,
			attr: { title: "Salvar alterações no arquivo (Ctrl+S)" },
		});
		this.saveBtnEl.disabled = !this.isDirty;
		this.saveBtnEl.onclick = async () => {
			await this.saveDocument(true);
		};

		const autoSaveBtn = leftGroup.createEl("button", {
			text: this.plugin.settings.autoSave ? "Auto-save: ON" : "Auto-save: OFF",
			cls: `csv-toolbar-btn ${
				this.plugin.settings.autoSave ? "csv-autosave-on" : ""
			}`,
			attr: {
				title: "Alternar entre salvamento automático e salvamento manual",
			},
		});
		autoSaveBtn.onclick = async () => {
			this.plugin.settings.autoSave = !this.plugin.settings.autoSave;
			await this.plugin.saveSettings();
			if (this.plugin.settings.autoSave && this.isDirty) {
				await this.saveDocument(false);
				new Notice("Auto-save ativado e alterações salvas.");
			} else {
				new Notice(
					this.plugin.settings.autoSave
						? "Auto-save ativado."
						: "Auto-save desativado (salve manualmente com Salvar ou Ctrl+S)."
				);
			}
			this.renderCurrentMode();
		};

		// Right group: Rainbow CSV tools (Align, Shrink, Lint, Query, Export MD, Edit)
		const rightGroup = toolbar.createDiv({ cls: "csv-toolbar-group" });

		const alignBtn = rightGroup.createEl("button", {
			text: "Align",
			cls: "csv-toolbar-btn",
			attr: { title: "Alinhar colunas com espaços (desfazível com Ctrl+Z)" },
		});
		alignBtn.onclick = () => {
			const aligned = alignCsvText(this.data, activeDelimiter, commentPrefix);
			this.applyTextTransform(aligned);
			new Notice("Colunas alinhadas.");
		};

		const shrinkBtn = rightGroup.createEl("button", {
			text: "Shrink",
			cls: "csv-toolbar-btn",
			attr: { title: "Remover espaços extras das colunas (desfazível com Ctrl+Z)" },
		});
		shrinkBtn.onclick = () => {
			const shrunk = shrinkCsvText(this.data, activeDelimiter, commentPrefix);
			this.applyTextTransform(shrunk);
			new Notice("Espaços extras removidos.");
		};

		// CSVLint badge button
		const lintResult = this.plugin.settings.autoLint
			? lintCsvText(this.data, activeDelimiter, commentPrefix)
			: null;
		const issueCount = lintResult ? lintResult.issues.length : 0;
		const lintLabel = !lintResult
			? "CSVLint"
			: issueCount === 0
			? "Lint: OK"
			: `Lint: ${issueCount}`;

		this.lintBadgeEl = rightGroup.createEl("button", {
			text: lintLabel,
			cls: `csv-toolbar-btn ${
				!lintResult
					? ""
					: issueCount === 0
					? "csv-lint-ok"
					: "csv-lint-warn"
			}`,
			attr: { title: "Verificar consistência de colunas e aspas (CSVLint)" },
		});
		this.lintBadgeEl.onclick = () => {
			this.showLintPanel = !this.showLintPanel;
			this.renderCurrentMode();
		};

		// RBQL / SQL Query toggle
		const queryBtn = rightGroup.createEl("button", {
			text: "Query",
			cls: `csv-toolbar-btn ${this.showQueryPanel ? "mod-cta" : ""}`,
			attr: { title: "Consultar CSV com linguagem SQL/RBQL" },
		});
		queryBtn.onclick = () => {
			this.showQueryPanel = !this.showQueryPanel;
			this.renderCurrentMode();
		};

		// Copy as Markdown
		const copyMdBtn = rightGroup.createEl("button", {
			text: "Copiar MD",
			cls: "csv-toolbar-btn",
			attr: { title: "Copiar CSV como tabela Markdown para a área de transferência" },
		});
		copyMdBtn.onclick = async () => {
			const lines = this.data
				.split(/\r?\n/)
				.filter((l) => l.trim().length > 0 && !isCommentLine(l, commentPrefix));
			const parsed = lines.map((l) => parseCsvLine(l, activeDelimiter));
			if (parsed.length === 0) {
				new Notice("Arquivo CSV vazio.");
				return;
			}
			const headers = this.plugin.settings.hasHeader
				? parsed[0]
				: parsed[0].map((_, idx) => `Col ${idx + 1}`);
			const body = this.plugin.settings.hasHeader ? parsed.slice(1) : parsed;
			const md = rowsToMarkdownTable(headers, body);
			await navigator.clipboard.writeText(md);
			new Notice("Tabela Markdown copiada!");
		};

		if (this.currentMode === "table") {
			const toggleEditBtn = rightGroup.createEl("button", {
				text: this.isTableEditMode ? "Modo leitura" : "Editar células",
				cls: "mod-cta",
			});
			toggleEditBtn.onclick = () => {
				this.isTableEditMode = !this.isTableEditMode;
				this.renderCurrentMode();
			};
		}
	}

	renderLintPanel() {
		if (!this.showLintPanel) return;

		const activeDelimiter = this.getActiveDelimiter();
		const commentPrefix = this.plugin.settings.commentPrefix;
		const { issues, expectedColumns, totalDataRows } = lintCsvText(
			this.data,
			activeDelimiter,
			commentPrefix
		);

		const panel = this.contentEl.createDiv({ cls: "csv-panel csv-lint-panel" });
		const header = panel.createDiv({ cls: "csv-panel-header" });
		header.createEl("strong", {
			text: `CSVLint — ${totalDataRows} linha(s), ${expectedColumns} coluna(s) esperadas`,
		});

		const closeBtn = header.createEl("button", {
			text: "Fechar",
			cls: "csv-panel-close",
		});
		closeBtn.onclick = () => {
			this.showLintPanel = false;
			this.renderCurrentMode();
		};

		if (issues.length === 0) {
			panel.createDiv({
				text: "Nenhum problema encontrado! Todas as linhas têm o mesmo número de colunas e aspas válidas.",
				cls: "csv-lint-empty",
			});
			return;
		}

		const list = panel.createDiv({ cls: "csv-lint-list" });
		for (const issue of issues.slice(0, 100)) {
			const item = list.createDiv({
				cls: `csv-lint-item csv-lint-${issue.severity}`,
			});
			item.createEl("span", {
				text: `Linha ${issue.line}:`,
				cls: "csv-lint-line",
			});
			item.createEl("span", { text: issue.message });
			item.onclick = () => this.jumpToLine(issue.line);
		}
		if (issues.length > 100) {
			list.createDiv({
				text: `... e mais ${issues.length - 100} ocorrência(s).`,
				cls: "csv-lint-more",
			});
		}
	}

	renderQueryPanel() {
		if (!this.showQueryPanel) return;

		const activeDelimiter = this.getActiveDelimiter();
		const commentPrefix = this.plugin.settings.commentPrefix;
		const hasHeader = this.plugin.settings.hasHeader;

		const panel = this.contentEl.createDiv({ cls: "csv-panel csv-query-panel" });
		const header = panel.createDiv({ cls: "csv-panel-header" });
		header.createEl("strong", { text: "Consulta SQL / RBQL" });

		const hint = header.createEl("span", {
			text: "Use a1, a2... ou nomes das colunas • WHERE, ORDER BY, LIMIT, DISTINCT",
			cls: "csv-query-hint",
		});
		void hint;

		const closeBtn = header.createEl("button", {
			text: "Fechar",
			cls: "csv-panel-close",
		});
		closeBtn.onclick = () => {
			this.showQueryPanel = false;
			this.renderCurrentMode();
		};

		const inputRow = panel.createDiv({ cls: "csv-query-input-row" });
		const input = inputRow.createEl("input", {
			type: "text",
			value: this.lastQueryText,
			placeholder: "Ex.: SELECT a1, a2 WHERE a3 > 100 ORDER BY a3 DESC LIMIT 20",
			cls: "csv-query-input",
		});

		const runQuery = () => {
			this.lastQueryText = input.value;
			try {
				this.lastQueryResult = executeCsvQuery(
					this.lastQueryText,
					this.data,
					activeDelimiter,
					commentPrefix,
					hasHeader
				);
				this.lastQueryError = null;
			} catch (err) {
				this.lastQueryResult = null;
				this.lastQueryError = err.message || String(err);
			}
			this.renderCurrentMode();
		};

		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				runQuery();
			}
		});

		const runBtn = inputRow.createEl("button", {
			text: "Executar",
			cls: "mod-cta",
		});
		runBtn.onclick = runQuery;

		if (this.lastQueryError) {
			panel.createDiv({
				text: `Erro: ${this.lastQueryError}`,
				cls: "csv-query-error",
			});
			return;
		}

		if (this.lastQueryResult) {
			const { headers, rows } = this.lastQueryResult;
			const resultBar = panel.createDiv({ cls: "csv-query-result-bar" });
			resultBar.createEl("span", {
				text: `${rows.length} linha(s) retornada(s)`,
				cls: "csv-toolbar-label",
			});

			const actions = resultBar.createDiv({ cls: "csv-toolbar-group" });

			const copyMdBtn = actions.createEl("button", {
				text: "Copiar MD",
				cls: "csv-toolbar-btn",
			});
			copyMdBtn.onclick = async () => {
				await navigator.clipboard.writeText(rowsToMarkdownTable(headers, rows));
				new Notice("Resultado copiado como tabela Markdown!");
			};

			const copyCsvBtn = actions.createEl("button", {
				text: "Copiar CSV",
				cls: "csv-toolbar-btn",
			});
			copyCsvBtn.onclick = async () => {
				const allOut = [headers, ...rows]
					.map((r) =>
						r.map((c) => serializeCsvCell(c, activeDelimiter)).join(activeDelimiter)
					)
					.join("\n");
				await navigator.clipboard.writeText(allOut);
				new Notice("Resultado copiado como CSV!");
			};

			const saveBtn = actions.createEl("button", {
				text: "Salvar novo CSV",
				cls: "csv-toolbar-btn",
			});
			saveBtn.onclick = async () => {
				const allOut = [headers, ...rows]
					.map((r) =>
						r.map((c) => serializeCsvCell(c, activeDelimiter)).join(activeDelimiter)
					)
					.join("\n");
				const baseName = this.file ? this.file.basename : "query";
				const parentPath =
					this.file && this.file.parent && this.file.parent.path !== "/"
						? `${this.file.parent.path}/`
						: "";
				const stamp = new Date()
					.toISOString()
					.replace(/[:.]/g, "-")
					.slice(0, 19);
				const targetPath = `${parentPath}${baseName}-query-${stamp}.csv`;
				const created = await this.app.vault.create(targetPath, allOut);
				new Notice(`Salvo em ${created.path}`);
			};

			const previewWrap = panel.createDiv({ cls: "csv-query-preview" });
			const table = previewWrap.createEl("table", { cls: "csv-table" });
			const thead = table.createEl("thead");
			const headTr = thead.createEl("tr");
			headers.forEach((h, idx) => {
				const th = headTr.createEl("th", {
					cls: `csv-color-${idx % RAINBOW_COLORS_COUNT}`,
				});
				th.setText(h);
			});

			const tbody = table.createEl("tbody");
			rows.slice(0, 200).forEach((r) => {
				const tr = tbody.createEl("tr");
				r.forEach((val) => {
					const td = tr.createEl("td");
					td.setText(val);
				});
			});

			if (rows.length > 200) {
				previewWrap.createDiv({
					text: `Mostrando as primeiras 200 de ${rows.length} linhas. Use "Salvar novo CSV" para exportar todas.`,
					cls: "csv-lint-more",
				});
			}
		}
	}

	renderStickyHeader() {
		if (
			this.currentMode !== "source" ||
			!this.plugin.settings.stickyHeader ||
			!this.plugin.settings.hasHeader
		) {
			this.stickyHeaderEl = null;
			return;
		}

		const activeDelimiter = this.getActiveDelimiter();
		const headers = extractHeaderCells(
			this.data,
			activeDelimiter,
			this.plugin.settings.commentPrefix
		);
		if (headers.length === 0) return;

		this.stickyHeaderEl = this.contentEl.createDiv({
			cls: "csv-sticky-header",
		});

		headers.forEach((name, idx) => {
			const chip = this.stickyHeaderEl.createSpan({
				cls: `csv-sticky-chip csv-color-${idx % RAINBOW_COLORS_COUNT}${
					this.selectedColumns.has(idx) ? " csv-sticky-chip-selected" : ""
				}`,
				attr: {
					title: "Clique para selecionar coluna • Ctrl+Clique para adicionar • Botão direito para opções",
				},
			});
			chip.setText(`a${idx + 1}: ${name || "(vazio)"}`);
			chip.onclick = (e) => {
				this.selectColumnInEditor(idx, {
					includeHeader: false,
					addToSelection: e.ctrlKey || e.metaKey,
				});
			};
			chip.addEventListener("contextmenu", (e) => {
				e.preventDefault();
				this.showColumnContextMenu(e, idx, { fromTable: false });
			});
		});
	}

	updateStatusBar(lineNum, colIndex, headerName, selectionCount = 1) {
		if (!this.statusBarEl) return;
		const totalLines = this.data ? this.data.split(/\r?\n/).length : 0;
		const activeDelimiter = this.getActiveDelimiter();
		const delimName = getDelimiterShortName(activeDelimiter);
		const colLabel =
			colIndex != null
				? `Col #${colIndex + 1} (a${colIndex + 1}): ${headerName || "—"}`
				: "";

		this.statusBarEl.empty();
		this.statusSaveEl = this.statusBarEl.createSpan({
			text: this.isDirty
				? "● Não salvo"
				: this.plugin.settings.autoSave
				? "Auto-save"
				: "Salvo",
			cls: this.isDirty ? "csv-status-unsaved" : "csv-status-saved",
		});
		this.statusBarEl.createSpan({ text: `Separador: ${delimName}` });
		this.statusBarEl.createSpan({ text: `Linhas: ${totalLines}` });
		if (lineNum != null) {
			this.statusBarEl.createSpan({ text: `Ln ${lineNum}` });
		}
		if (colLabel) {
			this.statusBarEl.createSpan({
				text: colLabel,
				cls: `csv-status-col csv-color-${colIndex % RAINBOW_COLORS_COUNT}`,
			});
		}
		if (selectionCount > 1) {
			this.statusBarEl.createSpan({
				text: `${selectionCount} cursores`,
				cls: "csv-status-selection",
			});
		} else if (this.currentMode === "table" && this.selectedColumns.size > 0) {
			const colsStr = [...this.selectedColumns]
				.sort((a, b) => a - b)
				.map((i) => `a${i + 1}`)
				.join(", ");
			this.statusBarEl.createSpan({
				text: `Selecionadas: ${colsStr}`,
				cls: "csv-status-selection",
			});
		}
	}

	renderCurrentMode() {
		this.contentEl.empty();
		this.contentEl.addClass("rainbowcsv-view");

		if (this.editor) {
			this.editor.destroy();
			this.editor = null;
		}

		this.renderToolbar();
		this.renderLintPanel();
		this.renderQueryPanel();
		this.renderStickyHeader();

		if (this.currentMode === "source") {
			this.renderSourceMode();
		} else {
			this.renderTableMode();
		}

		this.statusBarEl = this.contentEl.createDiv({ cls: "csv-status-bar" });
		this.updateStatusBar(1, 0, extractHeaderCells(this.data, this.getActiveDelimiter(), this.plugin.settings.commentPrefix)[0]);
	}

	renderSourceMode() {
		const activeDelimiter = this.getActiveDelimiter();
		const commentPrefix = this.plugin.settings.commentPrefix;
		const hasHeader = this.plugin.settings.hasHeader;
		const zebraStriping = this.plugin.settings.zebraStriping;
		const showLineNumbers = this.plugin.settings.showLineNumbers !== false;
		const wordWrap = Boolean(this.plugin.settings.wordWrap);

		const editorContainer = this.contentEl.createDiv({
			cls: "csv-editor-container",
		});

		const extensions = [
			EditorState.allowMultipleSelections.of(true),
			history(),
			keymap.of([
				{
					key: "Mod-s",
					run: () => {
						this.saveDocument(true);
						return true;
					},
				},
				{
					key: "Mod-Alt-ArrowUp",
					run: (view) => addCursorVertical(view, -1),
				},
				{
					key: "Mod-Alt-ArrowDown",
					run: (view) => addCursorVertical(view, 1),
				},
				{
					key: "Mod-d",
					run: selectNextOccurrence,
				},
				{
					key: "Mod-Shift-l",
					run: selectAllOccurrences,
				},
				{
					key: "Shift-Alt-i",
					run: addCursorsAtLineEnds,
				},
				{
					key: "Escape",
					run: collapseMultiCursor,
				},
				...defaultKeymap,
				...historyKeymap,
			]),
			createRainbowCsvExtension(activeDelimiter, commentPrefix, zebraStriping),
			createCsvHoverTooltip(activeDelimiter, commentPrefix, hasHeader),
		];

		if (typeof cmView.drawSelection === "function") {
			extensions.push(cmView.drawSelection());
		}

		if (EditorView.clickAddsSelectionRange) {
			extensions.push(
				EditorView.clickAddsSelectionRange.of(
					(event) => event.altKey && !event.shiftKey
				)
			);
		}

		extensions.push(createBoxSelectionExtension());

		if (typeof cmView.crosshairCursor === "function") {
			extensions.push(cmView.crosshairCursor({ key: "Alt" }));
		}

		if (showLineNumbers && typeof cmView.lineNumbers === "function") {
			extensions.push(cmView.lineNumbers());
			if (typeof cmView.highlightActiveLineGutter === "function") {
				extensions.push(cmView.highlightActiveLineGutter());
			}
		}

		if (wordWrap) {
			extensions.push(EditorView.lineWrapping);
		}

		extensions.push(
			EditorView.domEventHandlers({
				mousedown: (event, view) => {
					if (event.button === 2) {
						const ranges = view.state.selection.ranges;
						const hasActiveSelection =
							ranges.length > 1 || ranges.some((r) => !r.empty);
						if (hasActiveSelection) {
							event.preventDefault();
							return true;
						}
					}
					return false;
				},
				contextmenu: (event, view) => {
					const ranges = view.state.selection.ranges;
					const hasActiveSelection =
						ranges.length > 1 || ranges.some((r) => !r.empty);
					const pos = view.posAtCoords(
						{ x: event.clientX, y: event.clientY },
						false
					);
					if (pos == null && !hasActiveSelection) return false;

					const targetPos = pos != null ? pos : view.state.selection.main.head;
					const line = view.state.doc.lineAt(targetPos);
					if (
						!hasActiveSelection &&
						(line.text.trim().length === 0 ||
							isCommentLine(line.text, commentPrefix))
					) {
						return false;
					}
					const offset = targetPos - line.from;
					const { colIndex } = findColumnAtOffset(
						line.text,
						offset,
						activeDelimiter
					);
					event.preventDefault();
					this.showColumnContextMenu(event, colIndex, { fromTable: false });
					return true;
				},
			}),
			EditorView.updateListener.of((update) => {
				if (update.docChanged) {
					this.data = update.state.doc.toString();
					this.handleDataChanged();
				}
				if (update.selectionSet || update.docChanged) {
					const ranges = update.state.selection.ranges;
					if (ranges.length === 1 && ranges[0].empty && this.selectedColumns.size > 0) {
						this.selectedColumns.clear();
						this.updateStickyHeaderSelectionUI();
					}
					const head = update.state.selection.main.head;
					const line = update.state.doc.lineAt(head);
					const offset = head - line.from;
					const { colIndex } = findColumnAtOffset(
						line.text,
						offset,
						activeDelimiter
					);
					const headers = hasHeader
						? extractHeaderCells(this.data, activeDelimiter, commentPrefix)
						: [];
					this.updateStatusBar(
						line.number,
						colIndex,
						headers[colIndex],
						ranges.length
					);
				}
			})
		);

		this.editor = new EditorView({
			state: EditorState.create({
				doc: this.data,
				extensions,
			}),
			parent: editorContainer,
		});
	}

	renderTableMode() {
		const activeDelimiter = this.getActiveDelimiter();
		const lineBreak = this.data.includes("\r\n") ? "\r\n" : "\n";
		const hasHeader = this.plugin.settings.hasHeader;
		const zebraStriping = this.plugin.settings.zebraStriping;
		const showLineNumbers = this.plugin.settings.showLineNumbers !== false;
		const wordWrap = Boolean(this.plugin.settings.wordWrap);

		const tableContainer = this.contentEl.createDiv({
			cls: "csv-table-container",
		});
		const tableClasses = ["csv-table"];
		if (zebraStriping) tableClasses.push("csv-table-zebra");
		if (!wordWrap) tableClasses.push("csv-table-nowrap");

		const table = tableContainer.createEl("table", {
			cls: tableClasses.join(" "),
		});

		const rawLines = this.data.split(/\r?\n/);
		const parsedRows = rawLines.map((line) => parseCsvLine(line, activeDelimiter));

		const saveRows = () => {
			this.data = parsedRows
				.map((row) =>
					row
						.map((cell) => serializeCsvCell(cell, activeDelimiter))
						.join(activeDelimiter)
				)
				.join(lineBreak);
			this.handleDataChanged();
		};

		const renderRow = (parentEl, cells, rowIndex, isHeaderRow) => {
			const tr = parentEl.createEl("tr");

			if (showLineNumbers) {
				const numCell = tr.createEl(isHeaderRow ? "th" : "td", {
					cls: "csv-line-num-cell",
				});
				numCell.setText(isHeaderRow ? "#" : String(rowIndex + 1));
			}

			cells.forEach((cellValue, colIndex) => {
				const cellTag = isHeaderRow ? "th" : "td";
				const cellClasses = [];
				if (isHeaderRow) {
					cellClasses.push(`csv-color-${colIndex % RAINBOW_COLORS_COUNT}`);
					cellClasses.push("csv-table-col-header");
				}
				if (this.selectedColumns.has(colIndex)) {
					cellClasses.push("csv-col-selected");
				}

				const cellEl = tr.createEl(cellTag, {
					cls: cellClasses.join(" "),
					attr: isHeaderRow
						? {
								title: "Clique para selecionar coluna • Ctrl+Clique para adicionar • Botão direito para opções",
						  }
						: undefined,
				});

				if (isHeaderRow && !this.isTableEditMode) {
					cellEl.onclick = (e) => {
						if (e.ctrlKey || e.metaKey) {
							if (this.selectedColumns.has(colIndex)) {
								this.selectedColumns.delete(colIndex);
							} else {
								this.selectedColumns.add(colIndex);
							}
						} else if (
							this.selectedColumns.size === 1 &&
							this.selectedColumns.has(colIndex)
						) {
							this.selectedColumns.clear();
						} else {
							this.selectedColumns.clear();
							this.selectedColumns.add(colIndex);
						}
						this.renderCurrentMode();
					};
				}

				cellEl.addEventListener("contextmenu", (e) => {
					e.preventDefault();
					this.showColumnContextMenu(e, colIndex, { fromTable: true });
				});

				if (this.isTableEditMode) {
					const input = cellEl.createEl("input", {
						type: "text",
						value: cellValue,
						cls: "csv-cell-input",
					});
					input.onchange = (event) => {
						parsedRows[rowIndex][colIndex] = event.target.value;
						saveRows();
					};
				} else {
					cellEl.setText(cellValue);
				}
			});

			if (this.isTableEditMode) {
				const actionCell = tr.createEl(isHeaderRow ? "th" : "td", {
					cls: "csv-row-action-cell",
				});
				if (!isHeaderRow) {
					const delBtn = actionCell.createEl("button", {
						text: "×",
						cls: "csv-row-delete-btn",
						attr: { title: "Remover linha" },
					});
					delBtn.onclick = () => {
						parsedRows.splice(rowIndex, 1);
						saveRows();
						this.renderCurrentMode();
					};
				}
			}
		};

		if (hasHeader && parsedRows.length > 0) {
			const thead = table.createEl("thead", {
				cls: this.plugin.settings.stickyHeader ? "csv-table-sticky-head" : "",
			});
			renderRow(thead, parsedRows[0], 0, true);
		}

		const tbody = table.createEl("tbody");
		const startIdx = hasHeader ? 1 : 0;
		for (let i = startIdx; i < parsedRows.length; i++) {
			renderRow(tbody, parsedRows[i], i, false);
		}

		if (this.isTableEditMode) {
			const addRowBar = tableContainer.createDiv({ cls: "csv-add-row-bar" });
			const addRowBtn = addRowBar.createEl("button", {
				text: "+ Adicionar linha",
				cls: "csv-toolbar-btn",
			});
			addRowBtn.onclick = () => {
				const colCount = parsedRows[0] ? parsedRows[0].length : 1;
				parsedRows.push(new Array(colCount).fill(""));
				saveRows();
				this.renderCurrentMode();
			};
		}
	}

	clear() {
		this.data = "";
		this.contentEl.empty();
		if (this.editor) {
			this.editor.destroy();
			this.editor = null;
		}
	}

	async onClose() {
		if (this.editor) {
			this.editor.destroy();
			this.editor = null;
		}
	}
}

/* ============================================================================
 * SETTINGS TAB
 * ========================================================================== */

class RainbowCsvSettingTab extends PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "RainbowCSV" });

		new Setting(containerEl)
			.setName("Separador padrão de colunas")
			.setDesc(
				"Separador usado ao abrir arquivos .csv (arquivos .tsv sempre abrem com Tab). No modo Auto, detecta entre vírgula, ponto e vírgula, Tab e pipe."
			)
			.addDropdown((dropdown) => {
				for (const item of DELIMITER_OPTIONS) {
					dropdown.addOption(item.value, item.label);
				}
				dropdown.setValue(this.plugin.settings.defaultDelimiter);
				dropdown.onChange(async (value) => {
					this.plugin.settings.defaultDelimiter = value;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("Separador personalizado")
			.setDesc("Caractere usado quando 'Personalizado' estiver selecionado (ex.: :, ~).")
			.addText((text) => {
				text
					.setPlaceholder(":")
					.setValue(this.plugin.settings.customDelimiter)
					.onChange(async (value) => {
						this.plugin.settings.customDelimiter = value ? value[0] : ",";
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Prefixo de comentário")
			.setDesc("Linhas iniciadas por este prefixo são ignoradas no CSVLint, cabeçalho e consultas (deixe vazio para desativar).")
			.addText((text) => {
				text
					.setPlaceholder("#")
					.setValue(this.plugin.settings.commentPrefix)
					.onChange(async (value) => {
						this.plugin.settings.commentPrefix = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Primeira linha é cabeçalho")
			.setDesc("Usa a primeira linha de dados como nomes das colunas nos tooltips, Sticky Header, Tabela e consultas SQL/RBQL.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.hasHeader)
					.onChange(async (value) => {
						this.plugin.settings.hasHeader = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Sticky Header (cabeçalho fixo)")
			.setDesc("Mantém os nomes das colunas sempre visíveis no topo durante a rolagem.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.stickyHeader)
					.onChange(async (value) => {
						this.plugin.settings.stickyHeader = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Linhas alternadas (Zebra Striping)")
			.setDesc("Destaca levemente linhas pares para facilitar a leitura horizontal.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.zebraStriping)
					.onChange(async (value) => {
						this.plugin.settings.zebraStriping = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Executar CSVLint automaticamente")
			.setDesc("Mostra automaticamente a contagem de inconsistências no botão Lint da barra superior.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.autoLint)
					.onChange(async (value) => {
						this.plugin.settings.autoLint = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Mostrar números de linha")
			.setDesc("Exibe a numeração das linhas no modo Código e a coluna '#' no modo Tabela.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.showLineNumbers)
					.onChange(async (value) => {
						this.plugin.settings.showLineNumbers = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Quebra de linha automática (Word Wrap)")
			.setDesc("Desativado por padrão para permitir rolagem horizontal sem quebrar linhas quando a tela diminui.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.wordWrap)
					.onChange(async (value) => {
						this.plugin.settings.wordWrap = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Salvamento automático (Auto-save)")
			.setDesc("Quando ativado, salva automaticamente após cada edição. Quando desativado, salva apenas ao clicar em 'Salvar' ou pressionar Ctrl+S.")
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.autoSave)
					.onChange(async (value) => {
						this.plugin.settings.autoSave = value;
						await this.plugin.saveSettings();
					});
			});
	}
}

/* ============================================================================
 * PLUGIN ENTRY POINT
 * ========================================================================== */

class RainbowCsvPlugin extends Plugin {
	async onload() {
		await this.loadSettings();

		this.registerView(VIEW_TYPE_CSV, (leaf) => new CsvView(leaf, this));
		this.registerExtensions(["csv", "tsv"], VIEW_TYPE_CSV);
		this.addSettingTab(new RainbowCsvSettingTab(this.app, this));
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

module.exports = RainbowCsvPlugin;
module.exports.VIEW_TYPE_CSV = VIEW_TYPE_CSV;
module.exports.default = RainbowCsvPlugin;
