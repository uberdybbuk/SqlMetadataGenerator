import { Fragment, useState } from "react";
import { Link } from "react-router-dom";

import { historyRoute } from "./appInfo";
import { dayLabel, describeSets, formatElapsed, formatTime, matchesSearch, useHistoryList, type HistoryEntry } from "./history";
import { Icon } from "./Icon";

// Beside the editor: what was run in THIS tab, newest first. The whole connection's history is
// its own tab (HistoryPage), one click away from the panel's head.
//
// A click opens an entry and shows its whole SQL. Double-click, or "Use", puts it in the editor.
// It is not put there on the first click: that would replace the text being written by mistake.
export function HistoryPanel({ tabId, alias, onUse, onClose }: {
    tabId: string | null;
    alias: string;
    onUse: (sql: string) => void;
    onClose: () => void;
}) {
    const entries = useHistoryList("tab", tabId);
    const [search, setSearch] = useState("");
    const [openId, setOpenId] = useState<number | null>(null);
    const shown = (entries ?? []).filter((entry) => matchesSearch(entry, search));

    return (
        <aside className="qhistory" aria-label="Query history of this tab">
            <div className="qhistory-head">
                <input
                    type="search"
                    value={search}
                    placeholder="Search this tab's history"
                    onChange={(e) => setSearch(e.target.value)}
                />
                <button type="button" className="qhistory-close" title="Hide the history" onClick={onClose}>
                    <Icon name="x" size={13} />
                </button>
            </div>
            <div className="qhistory-list">
                {entries === null ? null : shown.length === 0 ? (
                    <div className="qhistory-empty">
                        {entries.length === 0 ? "Nothing run in this tab yet." : "No query matches."}
                    </div>
                ) : (
                    shown.map((entry, index) => {
                        const day = dayLabel(entry.ranAt);
                        const newDay = index === 0 || dayLabel(shown[index - 1].ranAt) !== day;
                        return (
                            <Fragment key={entry.id}>
                                {newDay && <div className="qhistory-day">{day}</div>}
                                <HistoryItem
                                    entry={entry}
                                    open={openId === entry.id}
                                    onToggle={() => setOpenId(openId === entry.id ? null : (entry.id ?? null))}
                                    onUse={() => onUse(entry.sql)}
                                />
                            </Fragment>
                        );
                    })
                )}
            </div>
            <div className="qhistory-foot">
                <Link to={historyRoute(alias)}>
                    <Icon name="history" size={13} /> All of {alias}'s history
                </Link>
            </div>
        </aside>
    );
}

function HistoryItem({ entry, open, onToggle, onUse }: {
    entry: HistoryEntry;
    open: boolean;
    onToggle: () => void;
    onUse: () => void;
}) {
    const sets = describeSets(entry);
    return (
        <div
            className={open ? "qhistory-item open" : "qhistory-item"}
            onClick={onToggle}
            onDoubleClick={(e) => {
                e.preventDefault();
                onUse();
            }}
            title={open ? undefined : "Click to see it all, double-click to put it in the editor"}
        >
            <div className="qhistory-meta">
                <span>{formatTime(entry.ranAt)}</span>
                <span className="qhistory-db">{entry.db}</span>
                <span>{formatElapsed(entry.elapsedMs)}</span>
            </div>
            {/* The same element open or closed: a click that swapped it for another one would
                reset the browser's click count, and the double-click would never arrive. */}
            <div className={open ? "qhistory-sql full" : "qhistory-sql"}>{entry.sql}</div>
            {sets && <div className={entry.outcome === "cancelled" ? "qhistory-sets muted" : "qhistory-sets"}>{sets}</div>}
            {entry.error && <div className="qhistory-error">{entry.error}</div>}
            {open && (
                <div className="qhistory-actions">
                    <button
                        type="button"
                        className="tool"
                        onClick={(e) => {
                            e.stopPropagation();
                            onUse();
                        }}
                    >
                        Use in the editor
                    </button>
                </div>
            )}
        </div>
    );
}
