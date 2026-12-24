import { Fragment, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import {
    clearConnectionHistory,
    dayLabel,
    deleteHistoryEntry,
    describeSets,
    formatElapsed,
    formatTime,
    matchesSearch,
    useHistoryList,
    type HistoryEntry,
    type HistoryOutcome,
} from "../history";

// Every query run on a connection from this browser, whatever tab or database it was run in.
// The panel beside an editor shows that tab's own runs. This is the whole connection's.
//
// The list has no limit, so it is drawn a page at a time. The search and the filters go through
// all of it.
const PAGE = 200;

export function HistoryPage() {
    const { alias = "" } = useParams();
    const navigate = useNavigate();
    const entries = useHistoryList("connection", alias);
    const [search, setSearch] = useState("");
    const [db, setDb] = useState("");
    const [outcome, setOutcome] = useState<"" | HistoryOutcome>("");
    const [shown, setShown] = useState(PAGE);
    const [openId, setOpenId] = useState<number | null>(null);

    if (entries === null) {
        return <div className="state">Reading the history…</div>;
    }

    const databases = [...new Set(entries.map((e) => e.db))].sort((a, b) => a.localeCompare(b));
    const matching = entries.filter(
        (e) => (db === "" || e.db === db) && (outcome === "" || e.outcome === outcome) && matchesSearch(e, search),
    );
    const visible = matching.slice(0, shown);

    const openInQuery = (entry: HistoryEntry) =>
        navigate(`/app/${encodeURIComponent(alias)}/${encodeURIComponent(entry.db)}/query`, { state: { sql: entry.sql } });

    const clearAll = () => {
        if (window.confirm(`Delete all ${entries.length.toLocaleString()} queries in ${alias}'s history?`)) {
            void clearConnectionHistory(alias);
        }
    };

    return (
        <>
            <h1>Query history</h1>
            <p className="subtitle">
                Every query run on <span className="mono">{alias}</span> from this browser. Kept only here, not on the
                server.
            </p>

            <div className="hpage-filters">
                <input
                    type="search"
                    value={search}
                    placeholder="Search the SQL"
                    autoFocus
                    onChange={(e) => {
                        setSearch(e.target.value);
                        setShown(PAGE);
                    }}
                />
                <select value={db} onChange={(e) => setDb(e.target.value)} aria-label="Database">
                    <option value="">All databases</option>
                    {databases.map((name) => (
                        <option key={name} value={name}>
                            {name}
                        </option>
                    ))}
                </select>
                <select value={outcome} onChange={(e) => setOutcome(e.target.value as "" | HistoryOutcome)} aria-label="Outcome">
                    <option value="">Any outcome</option>
                    <option value="ok">Succeeded</option>
                    <option value="error">Failed</option>
                    <option value="cancelled">Cancelled</option>
                </select>
                <span className="muted">
                    {matching.length === entries.length
                        ? `${entries.length.toLocaleString()} queries`
                        : `${matching.length.toLocaleString()} of ${entries.length.toLocaleString()}`}
                </span>
                <button type="button" className="tool danger" disabled={entries.length === 0} onClick={clearAll}>
                    Clear history
                </button>
            </div>

            {entries.length === 0 ? (
                <div className="state">Nothing has been run on this connection yet.</div>
            ) : matching.length === 0 ? (
                <div className="state">No query matches.</div>
            ) : (
                <table className="hpage-table">
                    <colgroup>
                        <col style={{ width: 130 }} />
                        <col style={{ width: 150 }} />
                        <col style={{ width: 80 }} />
                        <col style={{ width: 220 }} />
                        <col />
                    </colgroup>
                    <thead>
                        <tr>
                            <th>When</th>
                            <th>Database</th>
                            <th>Took</th>
                            <th>Result sets</th>
                            <th>SQL</th>
                        </tr>
                    </thead>
                    <tbody>
                        {visible.map((entry) => {
                            const open = openId === entry.id;
                            return (
                                <Fragment key={entry.id}>
                                    <tr
                                        className={open ? "open" : undefined}
                                        onClick={() => setOpenId(open ? null : (entry.id ?? null))}
                                        onDoubleClick={() => openInQuery(entry)}
                                        title="Click to see it all, double-click to open it in a new query"
                                    >
                                        <td>
                                            {dayLabel(entry.ranAt)} {formatTime(entry.ranAt)}
                                        </td>
                                        <td className="mono">{entry.db}</td>
                                        <td>{formatElapsed(entry.elapsedMs)}</td>
                                        {entry.outcome === "error" && entry.sets.length === 0 ? (
                                            <td className="hpage-error">error</td>
                                        ) : (
                                            <td className={entry.outcome === "error" ? "hpage-error" : undefined}>
                                                {describeSets(entry)}
                                                {entry.outcome === "error" && " · error"}
                                            </td>
                                        )}
                                        <td className="hpage-sql">{entry.sql}</td>
                                    </tr>
                                    {open && (
                                        <tr className="hpage-detail">
                                            <td colSpan={5}>
                                                <HistoryDetail
                                                    entry={entry}
                                                    onOpen={() => openInQuery(entry)}
                                                    onDelete={() => entry.id !== undefined && void deleteHistoryEntry(entry.id)}
                                                />
                                            </td>
                                        </tr>
                                    )}
                                </Fragment>
                            );
                        })}
                    </tbody>
                </table>
            )}

            {matching.length > shown && (
                <div className="hpage-more">
                    <button type="button" className="tool" onClick={() => setShown(shown + PAGE)}>
                        Show {Math.min(PAGE, matching.length - shown).toLocaleString()} more
                    </button>
                </div>
            )}
        </>
    );
}

function HistoryDetail({ entry, onOpen, onDelete }: { entry: HistoryEntry; onOpen: () => void; onDelete: () => void }) {
    return (
        <div className="hpage-detail">
            <pre>{entry.sql}</pre>
            {entry.sets.length > 1 && (
                <ul className="hpage-sets">
                    {entry.sets.map((set, index) => (
                        <li key={index}>
                            Result set {index + 1}: {set.rows.toLocaleString()}
                            {set.capped ? "+" : ""} {set.rows === 1 ? "row" : "rows"}, {set.columns}{" "}
                            {set.columns === 1 ? "column" : "columns"}
                        </li>
                    ))}
                </ul>
            )}
            {entry.rowLimitReached && <p className="muted">Reading stopped at the batch's row limit, later result sets were not read.</p>}
            {entry.messageCount > 0 && (
                <p className="muted">
                    {entry.messageCount} {entry.messageCount === 1 ? "message" : "messages"} from the server.
                </p>
            )}
            {entry.error && <div className="error">{entry.error}</div>}
            <div className="qhistory-actions">
                <button type="button" className="tool primary" onClick={onOpen}>
                    Open in a new query
                </button>
                <button type="button" className="tool" onClick={onDelete}>
                    Delete
                </button>
            </div>
        </div>
    );
}
