using SqlMetadataGenerator.Exploration;
using SqlMetadataGenerator.Model;

namespace SqlMetadataGenerator.Providers;

// What the web asks of a server, whichever engine is behind it.
public interface IServerExplorer
{
    Task<ServerInfo> ReadServerInfoAsync(CancellationToken ct = default);
    Task<List<DatabaseInfo>> ReadDatabasesAsync(CancellationToken ct = default);
}

// What the web asks of one database. Every method here answers from catalog views without
// scanning user data — the one promise that has to hold on both engines.
public interface IDataExplorer
{
    Task<List<TableStats>> ReadTableStatsAsync(CancellationToken ct = default);
    Task<Dictionary<string, int>> ReadObjectCountsAsync(CancellationToken ct = default);
    Task<List<ObjectSummary>> ReadObjectsAsync(string kind, CancellationToken ct = default);
    Task<List<TreeEntry>> ReadObjectNamesAsync(CancellationToken ct = default);
    Task<TableFacts?> ReadTableFactsAsync(string schema, string name, CancellationToken ct = default);
    Task<QueryBatchResult> RunBatchAsync(
        string sql, int maxRowsPerSet = 1000, int maxTotalRows = 5000, int timeoutSeconds = 30,
        CancellationToken ct = default);
    Task<ObjectDetail?> ReadModuleDefinitionAsync(string schema, string name, CancellationToken ct = default);
    Task<TableShape?> ReadTableShapeAsync(string schema, string name, CancellationToken ct = default);
    Task<PreviewResult> PreviewAsync(TableShape shape, int top, string? where, int timeoutSeconds = 30, CancellationToken ct = default);
    Task<long> CountAsync(string schema, string table, string? where, int timeoutSeconds = 30, CancellationToken ct = default);

    // The text of the preview query, which the editor shows before the rows arrive. It differs
    // per engine (TOP versus LIMIT), so it belongs here rather than on a static.
    string BuildPreviewSql(TableShape shape, int top, string? where);
}

public static class DataExplorerExtensions
{
    // For a statement the tool composed itself (the pivot), which always answers with exactly one
    // result set. A failure partway through is thrown, as it was before batches existed: the
    // caller has no second set to show beside it.
    public static async Task<QueryResult> RunQueryAsync(
        this IDataExplorer explorer, string sql, int maxRows = 1000, int timeoutSeconds = 30,
        CancellationToken ct = default)
    {
        var batch = await explorer.RunBatchAsync(sql, maxRows, maxRows, timeoutSeconds, ct);
        if (batch.Error is not null)
        {
            throw new StatementFailedException(batch.Error);
        }

        var first = batch.ResultSets.FirstOrDefault();
        return new QueryResult
        {
            Columns = first?.Columns ?? [],
            Rows = first?.Rows ?? [],
            Sql = sql,
            ElapsedMs = batch.ElapsedMs,
            Messages = batch.Messages,
            Capped = first?.Capped ?? false,
        };
    }
}

// The server's error, carried on after the reader had already caught it. A DbException, so the
// endpoints report it the way they report any other SQL error.
public sealed class StatementFailedException(string message) : System.Data.Common.DbException(message);

// The slice of the metadata reader the web needs. The generator's full reader stays SQL
// Server-only; this is what browsing and the diagram require.
//
// ReadInventoryAsync is deliberately NOT here. It feeds the scripting picker, and scripting is
// SQL Server only — a PostgreSQL inventory would fill a picker whose Generate button cannot
// work. The endpoint refuses up front instead.
public interface ICatalogReader
{
    Task<List<TableInfo>> ReadTablesAsync(IProgress<int>? progress = null, CancellationToken ct = default);
    Task<List<SchemaInfo>> ReadSchemasAsync(CancellationToken ct = default);
}
