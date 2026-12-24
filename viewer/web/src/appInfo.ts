// The application's name and its fixed places, shared by the layout, the tree and the pages.
export const HOME = "🏠";
export const APP_NAME = "SQL Browser";
export const SETTINGS_ROUTE = "/app/_settings";

// Every query run on a connection. "_history" sits where a database name would: no database is
// called that in practice, and the underscore matches the other fixed places.
export function historyRoute(alias: string): string {
    return `/app/${encodeURIComponent(alias)}/_history`;
}
