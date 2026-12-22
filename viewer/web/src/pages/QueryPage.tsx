import { useLocation, useParams, useSearchParams } from "react-router-dom";

import { api } from "../api";
import { useApi } from "../useApi";
import { useQueryRunner } from "../useQueryRunner";
import { QueryWindow } from "../QueryWindow";
import { ResultGrid, type ResultColumn } from "../ResultGrid";
import { shareLinkFor } from "../share";

// A query on its own, not hanging off a table.
//
// This is where a shared link lands (?q=<id>), and it is also the page to open when the question
// is not about one table — which until now meant picking an unrelated table just to reach an
// editor.
export function QueryPage() {
    const { alias = "", db = "" } = useParams();
    const [params] = useSearchParams();
    const sharedId = params.get("q");
    // A statement handed over by another screen — the pivot's "Open in query editor". It travels in
    // the navigation state, not the URL: a statement does not belong in a link.
    const handed = (useLocation().state as { sql?: string } | null)?.sql;

    // Only fetched when the URL names one. A share that has been deleted reports the server's
    // own message rather than opening an empty editor as though nothing was asked for.
    const shared = useApi(() => api.sharedQuery(sharedId ?? ""), [sharedId], sharedId !== null);
    const runner = useQueryRunner(alias, db);

    const columns: ResultColumn[] = (runner.data?.columns ?? []).map((column) => ({
        name: column.name,
        typeName: column.typeName,
        scale: column.scale,
        truncated: false,
    }));

    const result = runner.error ? (
        <div className="error">{runner.error}</div>
    ) : runner.loading ? (
        <div className="result">
            <div className="state">Running query…</div>
        </div>
    ) : runner.data ? (
        <ResultGrid
            columns={columns}
            rows={runner.data.rows}
            elapsedMs={runner.data.elapsedMs}
            messages={runner.data.messages}
            limitNote={runner.data.capped ? "stopped at 1000 rows" : undefined}
        />
    ) : (
        <div className="result">
            <div className="state">
                {runner.cancelledAfterMs !== null
                    ? `Cancelled after ${(runner.cancelledAfterMs / 1000).toFixed(1)} s.`
                    : shared.loading
                      ? "Opening the shared query…"
                      : "Write a query and press Execute (Alt+X, F5)."}
            </div>
        </div>
    );

    return (
        <>
            {/* No heading: the tab and the breadcrumb already say "Query 1" on which database and
                server. Only a shared query's title is news, so only that is shown. */}
            {shared.data?.title && <p className="subtitle">{shared.data.title}</p>}

            {shared.error && <div className="error">{shared.error}</div>}

            <QueryWindow
                sql={shared.data?.sql ?? handed ?? ""}
                result={result}
                onExecute={(text) => runner.run(text)}
                onCancel={() => runner.cancel()}
                running={runner.loading}
                onShare={shareLinkFor(alias, db)}
                autoFocus
            />
        </>
    );
}
