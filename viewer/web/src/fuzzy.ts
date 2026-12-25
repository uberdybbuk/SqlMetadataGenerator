// Fuzzy matching, as VS Code's quick open does it: the query's letters have to appear in the text
// in order, not next to each other. "custord" finds COR.CustomerOrder, "co.cu" finds it too, and
// "col" finds CustomerOrderLine and customer_order_line by their word starts.
//
// Every way the letters can be placed is scored, and the best one wins (after fzy). A letter
// right after the previous one, at the start of the text or at the start of a word earns a
// bonus. Skipped letters cost a little. So "ord" ranks COR.Orders above COR.CustomerRecord.

export interface FuzzyMatch {
    score: number;
    // Where each letter of the query landed in the text, for highlighting.
    positions: number[];
}

const CONSECUTIVE = 1.0;
const BONUS_START = 0.9;
const BONUS_AFTER_SEPARATOR = 0.8;
const BONUS_CAPITAL = 0.7;
const BONUS_DIGIT_EDGE = 0.3;
const GAP_LEADING = -0.005;
const GAP_INNER = -0.01;
const GAP_TRAILING = -0.005;
// The text and the query are the same, case aside: always first.
const EXACT = 1000;

const SEPARATORS = new Set([".", "_", "-", " ", "$", "#", "@", "/", "\\"]);

function isUpper(c: string): boolean {
    return c !== c.toLowerCase() && c === c.toUpperCase();
}

function isDigit(c: string): boolean {
    return c >= "0" && c <= "9";
}

// How good a place each letter of the text is for a query letter to land on.
function bonuses(text: string): Float64Array {
    const result = new Float64Array(text.length);
    for (let j = 0; j < text.length; j++) {
        if (j === 0) {
            result[j] = BONUS_START;
            continue;
        }
        const prev = text[j - 1];
        const c = text[j];
        if (SEPARATORS.has(prev)) {
            result[j] = BONUS_AFTER_SEPARATOR;
        } else if (isUpper(c) && !isUpper(prev)) {
            result[j] = BONUS_CAPITAL;
        } else if (isDigit(c) !== isDigit(prev)) {
            result[j] = BONUS_DIGIT_EDGE;
        }
    }
    return result;
}

// The query without its spaces, lower case: what match() expects. Spaces are dropped as VS Code
// does, so "cor cust" is the same as "corcust".
export function normalizeQuery(query: string): string {
    return query.replace(/\s+/g, "").toLowerCase();
}

// Null when the text does not hold the query's letters in order. The query has to come through
// normalizeQuery() first: it is called once per keystroke, this once per object.
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
    const n = query.length;
    const m = text.length;
    if (n === 0 || n > m) {
        return null;
    }
    const lower = text.toLowerCase();

    // Most texts do not match at all: find that out cheaply, before the table below.
    for (let i = 0, j = 0; i < n; i++, j++) {
        j = lower.indexOf(query[i], j);
        if (j < 0) {
            return null;
        }
    }

    if (lower === query) {
        return { score: EXACT, positions: Array.from({ length: n }, (_, i) => i) };
    }

    // d[i][j]: the best score with query letter i on text letter j.
    // b[i][j]: the best score with query letters 0..i placed anywhere in text letters 0..j.
    const bonus = bonuses(text);
    const d = new Float64Array(n * m).fill(-Infinity);
    const b = new Float64Array(n * m).fill(-Infinity);
    for (let i = 0; i < n; i++) {
        const gap = i === n - 1 ? GAP_TRAILING : GAP_INNER;
        let best = -Infinity;
        for (let j = 0; j < m; j++) {
            if (lower[j] === query[i]) {
                let score = -Infinity;
                if (i === 0) {
                    score = j * GAP_LEADING + bonus[j];
                } else if (j > 0) {
                    const prev = (i - 1) * m + j - 1;
                    score = Math.max(b[prev] + bonus[j], d[prev] + CONSECUTIVE);
                }
                d[i * m + j] = score;
                best = Math.max(score, best + gap);
            } else {
                best = best + gap;
            }
            b[i * m + j] = best;
        }
    }

    // Walk back from the end to find where the best score put each letter.
    const positions = new Array<number>(n);
    let mustMatch = false;
    let j = m - 1;
    for (let i = n - 1; i >= 0; i--) {
        for (; j >= 0; j--) {
            const at = i * m + j;
            if (d[at] !== -Infinity && (mustMatch || d[at] === b[at])) {
                mustMatch = i > 0 && j > 0 && b[at] === d[(i - 1) * m + j - 1] + CONSECUTIVE;
                positions[i] = j;
                j--;
                break;
            }
        }
    }
    return { score: b[n * m - 1], positions };
}
