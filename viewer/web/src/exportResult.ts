import type { QueryResult } from "./api";

// A query and everything it answered, in one file that can be sent to someone. A draft: the
// format is versioned so a later viewer can still open files written now, and nothing reads it
// back yet.
//
// What it carries is what the window showed: the server's already formatted values, NULL kept
// apart from an empty string, every result set with its column types, the messages and the
// error. Where it ran is the alias and the database name only. A connection string, and the
// password in it, never leaves the server.
export interface QueryExport {
    format: "db-viewer-query-result";
    version: 1;
    exportedAt: string;
    source: { server: string; database: string };
    query: { sql: string; ranAt: string | null; elapsedMs: number };
    resultSets: QueryResult["resultSets"];
    messages: string[];
    error: string | null;
    rowLimitReached: boolean;
}

export function buildQueryExport(alias: string, db: string, data: QueryResult, ranAt: number | null): QueryExport {
    return {
        format: "db-viewer-query-result",
        version: 1,
        exportedAt: new Date().toISOString(),
        source: { server: alias, database: db },
        query: { sql: data.sql, ranAt: ranAt === null ? null : new Date(ranAt).toISOString(), elapsedMs: data.elapsedMs },
        resultSets: data.resultSets,
        messages: data.messages,
        error: data.error,
        rowLimitReached: data.rowLimitReached,
    };
}

export function downloadQueryJson(alias: string, db: string, data: QueryResult, ranAt: number | null) {
    const text = JSON.stringify(buildQueryExport(alias, db, data, ranAt), null, 4);
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName(db, ranAt ?? Date.now());
    document.body.appendChild(link);
    link.click();
    link.remove();
    // The click has handed the blob to the download by now, so the URL can go.
    setTimeout(() => URL.revokeObjectURL(url), 0);
}

// <db>-query-20261225-143005.json, in local time: the name is for the person who saves it.
function fileName(db: string, at: number): string {
    const d = new Date(at);
    const two = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    const safe = db.replace(/[^\w.-]+/g, "_") || "query";
    return `${safe}-query-${stamp}.json`;
}
