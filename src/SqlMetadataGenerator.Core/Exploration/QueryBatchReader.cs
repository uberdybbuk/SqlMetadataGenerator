using System.Data.Common;

namespace SqlMetadataGenerator.Exploration;

// Reads every result set of a batch the user typed, for both engines.
//
// Two limits keep a careless batch from taking the tool down with it. A set stops at maxRowsPerSet
// and the reader moves on to the next one. The whole batch stops at maxTotalRows: ten copies of
// SELECT * FROM a big table would otherwise put ten times the per-set cap into memory.
internal static class QueryBatchReader
{
    public sealed record Outcome(List<QueryResultSet> ResultSets, string? Error, bool RowLimitReached);

    // describe turns the reader's current result into columns. It differs per engine: SQL Server
    // reports the fractional-second scale, PostgreSQL has nothing to add to the type name.
    public static async Task<Outcome> ReadAsync(
        DbDataReader reader,
        Func<DbDataReader, List<QueryColumn>> describe,
        int maxRowsPerSet,
        int maxTotalRows,
        CancellationToken ct)
    {
        var sets = new List<QueryResultSet>();
        int total = 0;
        // The set being read. Held outside the loop so that a statement failing halfway through
        // its rows still shows what arrived before the error.
        List<QueryColumn>? columns = null;
        List<object?[]>? rows = null;

        try
        {
            do
            {
                // A statement that returns no rows at all (SET, DECLARE) has no columns either.
                // It is not a result set and gets no grid.
                if (reader.FieldCount == 0)
                {
                    continue;
                }

                columns = describe(reader);
                rows = [];
                bool capped = false;
                bool limitReached = false;

                while (await reader.ReadAsync(ct))
                {
                    if (total >= maxTotalRows)
                    {
                        capped = true;
                        limitReached = true;
                        break;
                    }
                    if (rows.Count >= maxRowsPerSet)
                    {
                        capped = true;
                        break;
                    }

                    var values = new object?[reader.FieldCount];
                    for (int i = 0; i < reader.FieldCount; i++)
                    {
                        values[i] = DataExplorer.FormatValue(reader.IsDBNull(i) ? null : reader.GetValue(i));
                    }
                    rows.Add(values);
                    total++;
                }

                sets.Add(new QueryResultSet { Columns = columns, Rows = rows, Capped = capped });
                columns = null;
                rows = null;

                if (limitReached)
                {
                    return new Outcome(sets, null, true);
                }
            }
            while (await reader.NextResultAsync(ct));
        }
        // A later statement failed. What came before it stays on screen with the error under it.
        // Before any row has arrived there is nothing to keep, and the caller reports the error as
        // a failed query, the same as before batches were allowed.
        catch (DbException ex) when (sets.Count > 0 || rows is { Count: > 0 })
        {
            if (columns is not null && rows is not null)
            {
                sets.Add(new QueryResultSet { Columns = columns, Rows = rows, Capped = false });
            }
            return new Outcome(sets, ex.Message, false);
        }

        return new Outcome(sets, null, false);
    }
}
