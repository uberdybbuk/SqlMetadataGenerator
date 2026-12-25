using System.Data.Common;
using System.Globalization;
using Microsoft.Data.SqlClient;
using SqlMetadataGenerator.Connections;
using SqlMetadataGenerator.Diagram;
using SqlMetadataGenerator.Exploration;
using SqlMetadataGenerator.Model;
using SqlMetadataGenerator.Pivot;
using SqlMetadataGenerator.Providers;
using SqlMetadataGenerator.Scripting;

namespace SqlMetadataGenerator.Web.Endpoints;

// The API routes mirror the UI routes exactly:
//   app/<alias>/<db>/tables/<schema>/<name>
//   /api/servers/<alias>/databases/<db>/tables/<schema>/<name>
// One mental model; you never have to hunt for the address-bar path in the API.
internal static class ExplorerEndpoints
{
    // The row limit of the sample preview query shown on the table detail page.
    private const int DefaultPreviewTop = 20;

    // How many rows a free-form query returns before the reader stops. A browser grid is not a
    // place to put a million rows, and the connection should not be held open while they arrive.
    private const int DefaultMaxRows = 1000;

    // How many rows a whole batch returns, across all its result sets. Without it, ten copies of
    // SELECT * FROM a big table would hold ten times the per-set limit in memory.
    private const int MaxBatchRows = 5000;

    public static void MapExplorerEndpoints(this WebApplication app)
    {
        var api = app.MapGroup("/api");

        api.MapGet("/health", () => Results.Ok(new { status = "ok" }));

        // The connection list itself lives in ConnectionEndpoints, with the screen that edits it.

        // Server dashboard: version plus every database, over a single connection.
        api.MapGet("/servers/{alias}", (string alias, ConnectionRegistry registry, CancellationToken ct) =>
            WithServer(alias, registry, async explorer =>
            {
                var infoTask = explorer.ReadServerInfoAsync(ct);
                var dbTask = explorer.ReadDatabasesAsync(ct);
                await Task.WhenAll(infoTask, dbTask);
                return Results.Ok(new { server = await infoTask, databases = await dbTask });
            }));

        api.MapGet("/servers/{alias}/databases", (string alias, ConnectionRegistry registry, CancellationToken ct) =>
            WithServer(alias, registry, async explorer => Results.Ok(await explorer.ReadDatabasesAsync(ct))));

        // Database dashboard: object counters plus schemas.
        api.MapGet("/servers/{alias}/databases/{db}", (string alias, string db, ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                var countsTask = scope.Explorer.ReadObjectCountsAsync(ct);
                var schemasTask = scope.Catalog.ReadSchemasAsync(ct);
                await Task.WhenAll(countsTask, schemasTask);
                return Results.Ok(new { database = db, counts = await countsTask, schemas = await schemasTask });
            }));

        // One object kind, listed. The dashboard badges link here, so the counter and the list
        // read the same catalog query — a badge saying "9 synonyms" opens exactly nine rows.
        api.MapGet("/servers/{alias}/databases/{db}/objects/{kind}",
            (string alias, string db, string kind, ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                if (!DataExplorer.IsKnownKind(kind))
                {
                    return BadRequest($"Unknown object kind: {kind}");
                }

                return Results.Ok(await scope.Explorer.ReadObjectsAsync(kind, ct));
            }));

        // One object's DDL. Modules (view, procedure, function, trigger) come back as the server's
        // own CREATE text; synonyms, sequences and table types are stored as parts rather than as a
        // statement, so the same Scripting layer the generator uses composes one — the response says
        // which of the two you are looking at.
        api.MapGet("/servers/{alias}/databases/{db}/objects/{kind}/{schema}/{name}",
            (string alias, string db, string kind, string schema, string name,
             ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                if (!DataExplorer.IsKnownKind(kind))
                {
                    return BadRequest($"Unknown object kind: {kind}");
                }

                if (kind.Equals("tables", StringComparison.OrdinalIgnoreCase))
                {
                    return BadRequest("Tables have their own page; use the table endpoints.");
                }

                var detail = await ReadObjectDetailAsync(scope, kind, schema, name, ct);
                return detail is null
                    ? NotFound($"Not found: {schema}.{name}")
                    : Results.Ok(detail);
            }));

        // The object tree's inventory: every object's kind, schema and name in one round trip.
        // The tree expands, groups and filters on the client from this alone.
        api.MapGet("/servers/{alias}/databases/{db}/names", (string alias, string db, ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope => Results.Ok(await scope.Explorer.ReadObjectNamesAsync(ct))));

        // The statistics behind the treemap and the table grid.
        api.MapGet("/servers/{alias}/databases/{db}/tables", (string alias, string db, ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope => Results.Ok(await scope.Explorer.ReadTableStatsAsync(ct))));

        // Everything the detail tab shows: columns, indexes, creation and owner. The data tab does
        // NOT WAIT on this — the preview carries its own column metadata; this endpoint is called
        // only when the detail tab is opened. The two queries run at the same time, so the tab
        // costs one round trip's worth of latency rather than two.
        api.MapGet("/servers/{alias}/databases/{db}/tables/{schema}/{name}",
            (string alias, string db, string schema, string name, ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                var shapeTask = scope.Explorer.ReadTableShapeAsync(schema, name, ct);
                var factsTask = scope.Explorer.ReadTableFactsAsync(schema, name, ct);
                await Task.WhenAll(shapeTask, factsTask);

                var shape = await shapeTask;
                if (shape is null)
                {
                    return NotFound($"Table not found: {schema}.{name}");
                }

                var facts = await factsTask;
                return Results.Ok(new
                {
                    shape.Schema,
                    shape.Name,
                    shape.Columns,
                    Indexes = facts?.Indexes ?? [],
                    CreateDate = facts?.CreateDate,
                    ModifyDate = facts?.ModifyDate,
                    Owner = facts?.Owner,
                    // The columns an INSERT for this table can name, already quoted the way the
                    // scripter quotes them. The scripting panel shows this list as the statement
                    // it is about to run, so it comes from the SAME rule the scripter applies
                    // rather than being re-derived in the browser.
                    InsertableColumns = shape.Columns
                        .Where(c => DataScripter.IsInsertable(c.TypeName, c.IsComputed))
                        .OrderBy(c => c.ColumnId)
                        .Select(c => SqlIdentifier.Quote(c.Name))
                        .ToList(),
                });
            }));

        // The query text on its own, without the rows. The preview endpoint knows the text as soon
        // as the catalog answers, but only ships it once the data has been read as well — so on a
        // large table the editor sat empty for as long as the scan took, which reads as the
        // application being stuck rather than as loading. This endpoint costs one catalog round
        // trip and runs alongside the preview.
        api.MapGet("/servers/{alias}/databases/{db}/tables/{schema}/{name}/sql",
            (string alias, string db, string schema, string name, ConnectionRegistry registry,
             CancellationToken ct, int top = DefaultPreviewTop, string? where = null) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                if (where is not null && !WhereClauseGuard.TryValidate(where, out string? guardError))
                {
                    return BadRequest(guardError!);
                }

                var shape = await scope.Explorer.ReadTableShapeAsync(schema, name, ct);
                if (shape is null)
                {
                    return NotFound($"Table not found: {schema}.{name}");
                }

                int capped = Math.Clamp(top, 1, 500);
                return Results.Ok(new { Sql = scope.Explorer.BuildPreviewSql(shape, capped, where) });
            }));

        // The CREATE script for one table, produced by the same Scripting layer the generator uses
        // — what you read here is what would land in the .sql file, columns, indexes, check
        // constraints and foreign keys included.
        //
        // The read is whole-database: MetadataReader assembles a TableInfo from seven catalog
        // queries that span every table, and one table cannot be carved out of them without a
        // second, near-duplicate read path that would then be free to drift from the generator's.
        // The tab is only fetched when it is opened, so the cost lands on a deliberate click.
        api.MapGet("/servers/{alias}/databases/{db}/tables/{schema}/{name}/script",
            (string alias, string db, string schema, string name, ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                if (RequireSqlServer(scope) is { } unsupported)
                {
                    return unsupported;
                }

                // This one table only. Reading the whole database's tables to show one of them
                // made the tab as slow on a large database as scripting all of it.
                var reader = new MetadataReader(scope.ConnectionString);
                var collationTask = reader.ReadDatabaseCollationAsync(ct);
                var tablesTask = reader.ReadTablesAsync([new ObjectName(schema, name)], null, null, ct);
                await Task.WhenAll(collationTask, tablesTask);

                var table = (await tablesTask).FirstOrDefault(t =>
                    string.Equals(t.Name.Schema, schema, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(t.Name.Name, name, StringComparison.OrdinalIgnoreCase));
                if (table is null)
                {
                    return NotFound($"Table not found: {schema}.{name}");
                }

                var fmt = new ScriptFormat { DatabaseCollation = await collationTask };
                return Results.Ok(new { Sql = TableScripter.Script(table, fmt) });
            }));

        // The TOP N preview. It can be filtered with an optional where; because that lives in the
        // URL, a filtered preview can be bookmarked too.
        api.MapGet("/servers/{alias}/databases/{db}/tables/{schema}/{name}/preview",
            (string alias, string db, string schema, string name, ConnectionRegistry registry,
             CancellationToken ct, int top = 20, string? where = null) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                if (where is not null && !WhereClauseGuard.TryValidate(where, out string? guardError))
                {
                    return BadRequest(guardError!);
                }

                var shape = await scope.Explorer.ReadTableShapeAsync(schema, name, ct);
                if (shape is null)
                {
                    return NotFound($"Table not found: {schema}.{name}");
                }

                int capped = Math.Clamp(top, 1, 500);
                return Results.Ok(await scope.Explorer.PreviewAsync(shape, capped, where, ct: ct));
            }));

        // A batch the user typed. POST because a query does not belong in a URL, and because
        // running one is not something a link should be able to do on its own.
        //
        // Two things stand between the text and the server: QueryGuard, which only lets SELECTs
        // through, and the login itself, which is the protection that actually matters. Every
        // result set the batch produces comes back, in order.
        // A syntax error comes back as 400 with the server's own message — the person writing the
        // query needs to read it.
        api.MapPost("/servers/{alias}/databases/{db}/query",
            (string alias, string db, QueryRequest body, ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                if (!QueryGuard.TryValidate(body.Sql, out string? guardError))
                {
                    return BadRequest(guardError!);
                }

                int rows = Math.Clamp(body.MaxRows ?? DefaultMaxRows, 1, MaxBatchRows);
                return Results.Ok(await scope.Explorer.RunBatchAsync(body.Sql!, rows, MaxBatchRows, ct: ct));
            }));

        // "Validate & Count": tests the WHERE syntactically and returns the number of matching rows.
        api.MapGet("/servers/{alias}/databases/{db}/tables/{schema}/{name}/count",
            (string alias, string db, string schema, string name, ConnectionRegistry registry,
             CancellationToken ct, string? where = null) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                if (where is not null && !WhereClauseGuard.TryValidate(where, out string? guardError))
                {
                    return BadRequest(guardError!);
                }

                var shape = await scope.Explorer.ReadTableShapeAsync(schema, name, ct);
                if (shape is null)
                {
                    return NotFound($"Table not found: {schema}.{name}");
                }

                long count = await scope.Explorer.CountAsync(shape.Schema, shape.Name, where, ct: ct);
                return Results.Ok(new { rows = count, where });
            }));

        // The pivot: a GROUP BY composed from a spec, run by the DATABASE.
        //
        // POST because the spec is a structure, not an address, and because the browser must not
        // be able to put an aggregate over a whole table behind a plain link.
        //
        // Nothing in the spec is pasted into SQL as text. Every column named is looked up in the
        // table's own shape and only its catalog name is quoted; the aggregates and date periods
        // are closed sets; the WHERE goes through the same guard the preview uses. The generated
        // statement comes back with the rows, so the screen can show exactly what it ran.
        api.MapPost("/servers/{alias}/databases/{db}/tables/{schema}/{name}/pivot",
            (string alias, string db, string schema, string name, PivotRequest body,
             ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                if (body.Where is not null && !WhereClauseGuard.TryValidate(body.Where, out string? guardError))
                {
                    return BadRequest(guardError!);
                }

                var shape = await scope.Explorer.ReadTableShapeAsync(schema, name, ct);
                if (shape is null)
                {
                    return NotFound($"Table not found: {schema}.{name}");
                }

                PivotQuery.Built built;
                try
                {
                    built = PivotQuery.Build(scope.Provider, shape, body.ToSpec());
                }
                catch (InvalidOperationException ex)
                {
                    // A spec the screen should not have been able to build: say which part of it
                    // was wrong rather than letting the database answer with its own syntax error.
                    return BadRequest(ex.Message);
                }

                // A dry run answers with the statement alone. The screen shows the SQL while the
                // spec is still being put together, and composing it costs nothing — running it
                // is the expensive part, and that stays behind the Run button.
                if (body.DryRun == true)
                {
                    return Results.Ok(new { built.Sql });
                }

                var result = await scope.Explorer.RunQueryAsync(built.Sql, built.Limit, ct: ct);
                return Results.Ok(new
                {
                    built.Sql,
                    built.RowFieldCount,
                    built.ColumnFieldCount,
                    built.MeasureCount,
                    result.Columns,
                    result.Rows,
                    result.ElapsedMs,
                    result.Capped,
                });
            }));

        // The relationship graph: every table, and the links inferred between them from COLUMN
        // NAMES. Foreign keys are not used — see RelationshipInference for why (the schema this
        // was built against declares 51 primary keys across 233 tables and almost no foreign
        // keys, so a constraint-driven diagram would be empty).
        //
        // The WHOLE graph is returned in one call, every candidate tagged with its confidence.
        // The picker's "loose matching" and "dangling" toggles are then filtering on the client,
        // which costs nothing — and seeding from one table and expanding outward never waits on
        // the server at all.
        api.MapGet("/servers/{alias}/databases/{db}/graph",
            (string alias, string db, ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                var tables = await scope.Catalog.ReadTablesAsync(null, ct);
                var graph = RelationshipInference.Infer(tables);

                return Results.Ok(new
                {
                    Tables = tables.Select(t => new
                    {
                        t.Name.Schema,
                        t.Name.Name,
                        Columns = t.Columns.OrderBy(c => c.ColumnId).Select(c => new
                        {
                            c.Name,
                            c.TypeName,
                            c.IsNullable,
                            IsPrimaryKey = t.PrimaryKey is not null
                                && t.PrimaryKey.Columns.Any(k =>
                                    k.Column.Equals(c.Name, StringComparison.OrdinalIgnoreCase)),
                        }),
                    }),
                    Links = graph.Links.Select(l => new
                    {
                        FromSchema = l.From.Schema,
                        FromName = l.From.Name,
                        l.FromColumn,
                        ToSchema = l.To.Schema,
                        ToName = l.To.Name,
                        l.ToColumn,
                        Confidence = l.Confidence.ToString().ToLowerInvariant(),
                        l.Rule,
                        Self = l.SelfReference,
                    }),
                    Dangling = graph.Dangling.Select(d => new
                    {
                        d.Table.Schema,
                        d.Table.Name,
                        d.Column,
                        Why = d.Why.ToString().ToLowerInvariant(),
                    }),
                });
            }));

        // The scripting picker's inventory: the name of every object the generator can script.
        // One round trip, names only — the tree is drawn before anything is read in full.
        api.MapGet("/servers/{alias}/databases/{db}/scriptable",
            (string alias, string db, ConnectionRegistry registry, CancellationToken ct) =>
            WithDatabase(alias, db, registry, async scope =>
            {
                if (RequireSqlServer(scope) is { } unsupported)
                {
                    return unsupported;
                }

                var reader = new MetadataReader(scope.ConnectionString);
                return Results.Ok(new
                {
                    Kinds = ScriptBundle.Kinds.Select(k => new { Kind = k, Title = ScriptBundle.Title(k) }),
                    Objects = await reader.ReadInventoryAsync(ct),
                });
            }));

        // Starts a script job and answers with its id at once. The job runs on, and the page asks
        // where it is through /script-jobs/{id} until it is done.
        //
        // POST because the selection is a list, not an address: seventeen schema-qualified names do
        // not belong in a URL, and generating a script is not something a link should do on its own.
        //
        // Output "script" writes ONE .sql, sections in dependency order. Output "files" writes the
        // generator's folder layout, packed (7-Zip at -mx=9 when the host has it, a zip otherwise).
        api.MapPost("/servers/{alias}/databases/{db}/script-jobs",
            (string alias, string db, ScriptRequest body, ConnectionRegistry registry, ScriptJobs jobs, ILoggerFactory loggers) =>
            WithDatabase(alias, db, registry, scope =>
            {
                if (RequireSqlServer(scope) is { } unsupported)
                {
                    return Task.FromResult(unsupported);
                }

                if (!TryReadSelection(body, out var wanted, out string? error)
                    || !TryReadData(body, out var data, out error))
                {
                    return Task.FromResult(BadRequest(error!));
                }

                bool asFiles = string.Equals(body.Output, "files", StringComparison.OrdinalIgnoreCase);
                var keep = TimeSpan.FromMinutes(Math.Clamp(body.KeepMinutes ?? 10, 1, MaxKeepMinutes));
                string connectionString = scope.ConnectionString;
                // The address, not the alias: the header is read by people who do not have this
                // connection list.
                string server = registry.Find(alias)?.Server ?? alias;
                bool dataOnly = wanted.Count == 0 && data.Count > 0;
                var timings = ScriptTimings(loggers, alias, db);

                var job = jobs.Start(keep, async (job, ct) =>
                {
                    // Shown from the start, though they come last: the person sees the whole job.
                    string last = asFiles ? "packing" : "output";
                    job.Progress.AddLast(last, asFiles ? "Packing files" : "Writing the script");

                    // The first thing the job does, and on a remote server not instant: opening the
                    // connection and reading the server's properties. Shown, so the panel that opens
                    // with the click has something running from the first moment.
                    job.Progress.Add("connect", "Connecting");
                    job.Progress.Start("connect");
                    var reader = new MetadataReader(connectionString, timings);
                    var source = await reader.ReadScriptSourceAsync(ct);
                    job.Progress.Finish("connect");
                    var format = body.ToScriptFormat(source.Collation);
                    var bundle = await ScriptBundle.BuildAsync(reader, wanted, data, connectionString, format, job.Progress, ct);

                    job.Progress.Start(last);
                    string stamp = DateTime.Now.ToString("yyyyMMdd-HHmm");
                    string header = ScriptHeader.Write(server, source, bundle, format, dataOnly, DateTimeOffset.Now, job.Clock.Elapsed);
                    string basePath = jobs.PathFor(job);

                    if (asFiles)
                    {
                        var files = ScriptBundle.FilePaths(bundle.Items)
                            .Zip(bundle.Items, (path, item) => (Path: path, Content: item.Sql.TrimEnd() + "\n"))
                            .ToList();
                        // In a file of its own rather than on top of every script: the date changes
                        // with each run, and a folder compared in git would differ in every file.
                        files.Insert(0, ("_script-info.txt", header));
                        if (bundle.Missing.Count > 0)
                        {
                            files.Add(("_missing.txt",
                                "Asked for, but no longer in the catalog:\n\n" + string.Join("\n", bundle.Missing) + "\n"));
                        }

                        var clock = System.Diagnostics.Stopwatch.StartNew();
                        var package = await ScriptArchive.PackAsync(files, ct);
                        timings($"packing {files.Count} files into {package.Bytes.Length / 1024:N0} KB with {package.Method}", clock.Elapsed);

                        string archive = basePath + package.Extension;
                        await File.WriteAllBytesAsync(archive, package.Bytes, ct);
                        job.Progress.Finish(last, files.Count.ToString("N0", CultureInfo.InvariantCulture) + " files");
                        return new ScriptJobs.Output("files", archive, $"{db}-{stamp}{package.Extension}", package.ContentType,
                            package.Bytes.Length, null, bundle.Items.Count, bundle.Missing, bundle.CycleTables);
                    }

                    string sql = header + "\n" + ScriptBundle.ToSingleScript(bundle, format);
                    string path = basePath + ".sql";
                    // No byte order mark: SSMS and sqlcmd read UTF-8 without one, and a BOM in front
                    // of the first statement is one more thing for a diff to show.
                    await File.WriteAllTextAsync(path, sql, new System.Text.UTF8Encoding(false), ct);
                    long lines = sql.Length == 0 ? 0 : sql.Count(c => c == '\n') + (sql.EndsWith('\n') ? 0 : 1);
                    job.Progress.Finish(last, lines.ToString("N0", CultureInfo.InvariantCulture) + (lines == 1 ? " line" : " lines"));
                    return new ScriptJobs.Output("script", path, $"{db}-{stamp}.sql", "text/plain; charset=utf-8",
                        new FileInfo(path).Length, lines, bundle.Items.Count, bundle.Missing, bundle.CycleTables);
                });

                return Task.FromResult(Results.Ok(new { job.Id }));
            }));

        // Where a job is. Asking is also what keeps it alive: a job nobody asks about is cancelled.
        api.MapGet("/script-jobs/{id}", (string id, ScriptJobs jobs) =>
        {
            var job = jobs.Find(id);
            if (job is null)
            {
                return NotFound("This script job is no longer kept. Generate it again.");
            }

            var result = job.Result;
            return Results.Ok(new
            {
                job.Id,
                State = job.State.ToString().ToLowerInvariant(),
                Seconds = job.Clock.Elapsed.TotalSeconds,
                Phases = job.Progress.Snapshot().Select(p => new
                {
                    p.Key,
                    p.Title,
                    State = p.State.ToString().ToLowerInvariant(),
                    p.Done,
                    p.Total,
                    p.Unit,
                    p.Detail,
                    p.Seconds,
                    Steps = p.Steps.Select(x => new
                    {
                        x.Name,
                        State = x.State.ToString().ToLowerInvariant(),
                        x.Seconds,
                    }),
                }),
                job.Error,
                Result = result is null
                    ? null
                    : new
                    {
                        result.Kind,
                        result.FileName,
                        result.Bytes,
                        result.Lines,
                        result.Scripted,
                        // What was asked for and is no longer there. The panel's inventory can be
                        // minutes old, and a dropped object has to be said out loud.
                        result.Missing,
                        // Non-empty when the chosen tables reference each other in a cycle: the
                        // script brackets the load with NOCHECK/CHECK, and the panel says so.
                        result.CycleTables,
                    },
            });
        });

        // The finished output. With download=true it comes as an attachment under its file name,
        // which the browser saves by itself. Without, it is the script as text, for the editor.
        api.MapGet("/script-jobs/{id}/content", (string id, bool? download, ScriptJobs jobs) =>
        {
            var job = jobs.Find(id);
            if (job?.Result is not { } result || !File.Exists(result.Path))
            {
                return NotFound("This script is no longer kept. Generate it again.");
            }

            return download == true
                ? Results.File(result.Path, result.ContentType, result.FileName)
                : Results.File(result.Path, result.ContentType);
        });

        // Cancels a running job, or throws a finished one's output away.
        api.MapDelete("/script-jobs/{id}", (string id, ScriptJobs jobs) =>
            jobs.Remove(id) ? Results.NoContent() : NotFound("No such script job."));
    }

    // The selection as it arrives from the picker. Capped so a malformed or hostile body cannot
    // ask for an unbounded read; the cap is far above any real database's object count.
    private const int MaxSelectedObjects = 20000;

    // The longest a finished script is kept. The setting asks for minutes; a day of hundred
    // megabyte files in the temp folder is not what anyone meant.
    private const int MaxKeepMinutes = 120;

    // The row selections, with their WHERE clauses checked by the same guard the preview uses.
    // A WHERE is the one part of this request that becomes SQL text, so it never goes unchecked.
    private static bool TryReadData(
        ScriptRequest body, out List<DataScripter.Request> data, out string? error)
    {
        data = [];
        error = null;

        foreach (var d in body.Data ?? [])
        {
            if (string.IsNullOrWhiteSpace(d.Schema) || string.IsNullOrWhiteSpace(d.Name))
            {
                error = "A data entry is missing its schema or table name.";
                return false;
            }

            if (!string.IsNullOrWhiteSpace(d.Where) && !WhereClauseGuard.TryValidate(d.Where, out string? guard))
            {
                error = $"{d.Schema}.{d.Name}: {guard}";
                return false;
            }

            if (d.Top is <= 0)
            {
                error = $"{d.Schema}.{d.Name}: the row limit must be a positive number.";
                return false;
            }

            data.Add(new DataScripter.Request(d.Schema, d.Name, d.Where, d.Top));
        }

        return true;
    }

    private static bool TryReadSelection(
        ScriptRequest body, out List<ScriptableObject> wanted, out string? error)
    {
        wanted = [];
        error = null;

        if ((body.Objects is null || body.Objects.Count == 0)
            && (body.Data is null || body.Data.Count == 0))
        {
            error = "Nothing was selected.";
            return false;
        }

        if (body.Objects is null)
        {
            return true;
        }

        if (body.Objects.Count > MaxSelectedObjects)
        {
            error = $"At most {MaxSelectedObjects} objects can be scripted at once.";
            return false;
        }

        var kinds = new HashSet<string>(ScriptBundle.Kinds, StringComparer.OrdinalIgnoreCase);
        foreach (var o in body.Objects)
        {
            if (string.IsNullOrWhiteSpace(o.Kind) || string.IsNullOrWhiteSpace(o.Name))
            {
                error = "An entry is missing its kind or name.";
                return false;
            }

            // The kind decides which reader runs, so it is checked against the closed list rather
            // than trusted. Nothing from the request reaches any SQL text either way.
            if (!kinds.Contains(o.Kind))
            {
                error = $"Unknown object kind: '{o.Kind}'.";
                return false;
            }

            wanted.Add(new ScriptableObject(o.Kind, o.Schema ?? string.Empty, o.Name));
        }

        return true;
    }

    // Everything one request needs to talk to one database, and the ONLY place in the web layer
    // that knows which engine is behind an alias. Every endpoint works through the interfaces; the
    // four that cannot (script generation reads the full SQL Server catalog and emits T-SQL) say
    // so by calling RequireSqlServer, rather than by failing somewhere deep in a reader.
    private sealed record DbScope(
        IDataExplorer Explorer,
        ICatalogReader Catalog,
        string ConnectionString,
        DatabaseProvider Provider);

    private static async Task<IResult> WithServer(
        string alias, ConnectionRegistry registry, Func<IServerExplorer, Task<IResult>> action)
    {
        var entry = registry.Find(alias);
        if (entry is null)
        {
            return NotFound($"Connection not found: '{alias}'.");
        }

        return await Guarded(() =>
        {
            var provider = DatabaseProviders.Parse(entry.Provider);
            string cs = ConnectionRegistry.BuildConnectionString(entry, null);
            IServerExplorer explorer = provider == DatabaseProvider.Postgres
                ? new PgServerExplorer(cs)
                : new ServerExplorer(cs);
            return action(explorer);
        });
    }

    private static async Task<IResult> WithDatabase(
        string alias, string database, ConnectionRegistry registry,
        Func<DbScope, Task<IResult>> action)
    {
        var entry = registry.Find(alias);
        if (entry is null)
        {
            return NotFound($"Connection not found: '{alias}'.");
        }

        return await Guarded(() =>
        {
            var provider = DatabaseProviders.Parse(entry.Provider);
            string cs = ConnectionRegistry.BuildConnectionString(entry, database);
            return action(provider == DatabaseProvider.Postgres
                ? new DbScope(new PgDataExplorer(cs), new PgCatalogReader(cs), cs, provider)
                : new DbScope(new DataExplorer(cs), new MetadataReader(cs), cs, provider));
        });
    }

    // The script generator is SQL Server only: it reads catalog views that have no PostgreSQL
    // counterpart and writes T-SQL. Saying that plainly up front beats letting the picker fill
    // with objects whose Generate button cannot work.
    private static IResult? RequireSqlServer(DbScope scope) =>
        scope.Provider == DatabaseProvider.SqlServer
            ? null
            : Results.Problem(
                title: "SQL Server only",
                detail: "Script generation reads the SQL Server catalog and writes T-SQL. "
                      + "Browsing, queries and the relationship diagram work on PostgreSQL; scripting does not.",
                statusCode: 501);

    // Modules answer from sys.sql_modules. The other three kinds have no stored statement, so the
    // whole-database reader runs and the one row is picked out: these lists are a handful of rows
    // each, and reusing the tested readers beats a second, near-duplicate single-object query.
    private static async Task<ObjectDetail?> ReadObjectDetailAsync(
        DbScope scope,
        string kind,
        string schema,
        string name,
        CancellationToken ct)
    {
        if (kind is "views" or "procedures" or "functions" or "triggers")
        {
            return await scope.Explorer.ReadModuleDefinitionAsync(schema, name, ct);
        }

        // On PostgreSQL the same reader also composes the sequence and type scripts, so every
        // kind the dashboard lists is reachable. Synonyms do not exist there and never appear.
        if (scope.Provider == DatabaseProvider.Postgres)
        {
            return await scope.Explorer.ReadModuleDefinitionAsync(schema, name, ct);
        }

        var reader = new MetadataReader(scope.ConnectionString);
        var fmt = new ScriptFormat();
        bool Matches(ObjectName n) =>
            string.Equals(n.Schema, schema, StringComparison.OrdinalIgnoreCase) &&
            string.Equals(n.Name, name, StringComparison.OrdinalIgnoreCase);

        switch (kind)
        {
            case "synonyms":
            {
                var hit = (await reader.ReadSynonymsAsync(ct)).FirstOrDefault(x => Matches(x.Name));
                return hit is null ? null : Compose(hit.Name, "SYNONYM", SynonymScripter.Script(hit, fmt));
            }

            case "sequences":
            {
                var hit = (await reader.ReadSequencesAsync(ct)).FirstOrDefault(x => Matches(x.Name));
                return hit is null ? null : Compose(hit.Name, "SEQUENCE_OBJECT", SequenceScripter.Script(hit, fmt));
            }

            case "types":
            {
                var hit = (await reader.ReadTableTypesAsync(ct)).FirstOrDefault(x => Matches(x.Name));
                return hit is null ? null : Compose(hit.Name, "TYPE_TABLE", TableTypeScripter.Script(hit, fmt));
            }

            default:
                return null;
        }
    }

    private static ObjectDetail Compose(ObjectName name, string typeDesc, string definition) => new()
    {
        Schema = name.Schema,
        Name = name.Name,
        TypeDesc = typeDesc,
        Definition = definition,
        Generated = true,
        // These catalogs carry no create/modify timestamps on the path we read them from.
        CreateDate = default,
        ModifyDate = default,
    };

    // The body of a query request. A record rather than loose parameters so the JSON shape is
    // stated once and read by the binder.
    public sealed record QueryRequest(string? Sql, int? MaxRows);

    // The pivot spec as it arrives. Strings rather than enums on the wire, parsed here against the
    // closed sets, so an unknown aggregate is a 400 with a readable message instead of a binder
    // failure the user cannot act on.
    public sealed record PivotFieldRequest(string? Column, string? Grain, PivotSortRequest? Sort, PivotValueFilterRequest? Filter);

    // Measure: an index into Values; left out, the groups are ordered by their labels.
    public sealed record PivotSortRequest(int? Measure, bool? Descending);

    public sealed record PivotValueFilterRequest(int? Measure, string? Op, decimal? Value);

    public sealed record PivotValueRequest(string? Agg, string? Column);

    public sealed record PivotFilterRequest(string? Column, List<string?>? Values, bool? Exclude);

    public sealed record PivotRequest(
        List<PivotFieldRequest>? Rows,
        List<PivotFieldRequest>? Columns,
        List<PivotValueRequest>? Values,
        List<PivotFilterRequest>? Filters,
        string? Where,
        bool? Totals,
        int? Limit,
        bool? DryRun)
    {
        public PivotSpec ToSpec() => new()
        {
            Rows = Fields(Rows, "row"),
            Columns = Fields(Columns, "column"),
            Values = (Values ?? []).Select(v => new PivotMeasure(ParseAggregate(v.Agg), v.Column)).ToList(),
            Filters = (Filters ?? []).Select(f => new PivotFilter(
                f.Column ?? throw new InvalidOperationException("A filter needs a column."),
                f.Values ?? [],
                f.Exclude ?? false)).ToList(),
            Where = Where,
            Totals = Totals ?? true,
            // Capped again in PivotQuery, so this can only ask for fewer rows, never more.
            Limit = Limit ?? PivotQuery.MaxCells,
        };

        private static List<PivotField> Fields(List<PivotFieldRequest>? fields, string role) =>
            (fields ?? []).Select(f => new PivotField(
                f.Column ?? throw new InvalidOperationException($"A {role} field needs a column."),
                ParseGrain(f.Grain),
                f.Sort is null ? null : new PivotSort(f.Sort.Measure, f.Sort.Descending ?? false),
                f.Filter is null ? null : new PivotValueFilter(
                    f.Filter.Measure ?? throw new InvalidOperationException($"The value filter on '{f.Column}' needs a value to compare."),
                    ParseOperator(f.Filter.Op),
                    f.Filter.Value ?? throw new InvalidOperationException($"The value filter on '{f.Column}' needs a number.")))).ToList();

        private static CompareOp ParseOperator(string? op) => op?.Trim().ToLowerInvariant() switch
        {
            "gt" or ">" => CompareOp.Greater,
            "ge" or ">=" => CompareOp.GreaterOrEqual,
            "lt" or "<" => CompareOp.Less,
            "le" or "<=" => CompareOp.LessOrEqual,
            "eq" or "=" => CompareOp.Equal,
            "ne" or "<>" or "!=" => CompareOp.NotEqual,
            _ => throw new InvalidOperationException($"Unknown comparison '{op}'. Use gt, ge, lt, le, eq or ne."),
        };

        private static DateGrain ParseGrain(string? grain) => grain?.Trim().ToLowerInvariant() switch
        {
            null or "" or "none" => DateGrain.None,
            "year" => DateGrain.Year,
            "quarter" => DateGrain.Quarter,
            "month" => DateGrain.Month,
            "day" => DateGrain.Day,
            "hour" => DateGrain.Hour,
            "minute" => DateGrain.Minute,
            "second" => DateGrain.Second,
            _ => throw new InvalidOperationException($"Unknown period '{grain}'. Use year, quarter, month, day, hour, minute or second."),
        };

        private static Aggregate ParseAggregate(string? agg) => agg?.Trim().ToLowerInvariant() switch
        {
            null or "" or "count" => Aggregate.Count,
            "countdistinct" or "count_distinct" or "distinct" => Aggregate.CountDistinct,
            "sum" => Aggregate.Sum,
            "avg" => Aggregate.Avg,
            "min" => Aggregate.Min,
            "max" => Aggregate.Max,
            _ => throw new InvalidOperationException($"Unknown aggregate '{agg}'. Use count, sum, avg, min, max or countDistinct."),
        };
    }

    // The scripting request: what to script, and how to format it. The formatting fields are
    // nullable so that omitting one means "the generator's default" rather than "false".
    public sealed record ScriptRequest(
        List<ScriptSelection>? Objects,
        // The tables whose ROWS were asked for. Independent of Objects: a table can appear in one,
        // the other, or both.
        List<DataSelection>? Data,
        bool? UpperCaseKeywords,
        bool? EmitSetOptions,
        bool? GroupColumns,
        // "script" (the default) or "files".
        string? Output,
        // How long the finished output is kept for downloading again, from the page's setting.
        int? KeepMinutes)
    {
        public ScriptFormat ToScriptFormat(string? collation) => new()
        {
            KeywordCase = UpperCaseKeywords == true ? KeywordCase.Upper : KeywordCase.Lower,
            EmitSetOptions = EmitSetOptions ?? false,
            GroupColumns = GroupColumns ?? true,
            DatabaseCollation = collation,
        };
    }

    public sealed record ScriptSelection(string Kind, string? Schema, string Name);

    // Top mirrors the picker's "rows to include": absent for every row, a number for a capped
    // slice. "none" never reaches here — a table with no rows wanted is simply not in this list.
    public sealed record DataSelection(string Schema, string Name, string? Where, int? Top);

    // Every catalog read behind a script, with how long it took, in the API's console. On a database
    // of thousands of objects one of them can run past the timeout, and this is how to tell which.
    private static Action<string, TimeSpan> ScriptTimings(ILoggerFactory loggers, string alias, string db)
    {
        var log = loggers.CreateLogger("Scripting");
        return (what, elapsed) =>
            log.LogInformation("{Alias}/{Database}: {What} took {Seconds:0.0} s", alias, db, what, elapsed.TotalSeconds);
    }

    // Turns SQL errors into a 400: when the WHERE the user typed is wrong they need to see it
    // with the error message — a 500 page is no help.
    private static async Task<IResult> Guarded(Func<Task<IResult>> action)
    {
        try
        {
            return await action();
        }
        catch (InvalidOperationException ex)
        {
            return Results.Problem(title: "Connection configuration", detail: ex.Message, statusCode: 400);
        }
        catch (CatalogTimeoutException ex)
        {
            return Results.Problem(title: "Timeout", detail: ex.Message, statusCode: 504);
        }
        catch (SqlException ex)
        {
            return Results.Problem(title: "SQL error", detail: ex.Message, statusCode: 400,
                extensions: new Dictionary<string, object?> { ["sqlNumber"] = ex.Number });
        }
        // Npgsql throws PostgresException, which is a DbException and not a SqlException — without
        // this, a bad WHERE on PostgreSQL would be a 500 page instead of the server's own message.
        catch (DbException ex)
        {
            return Results.Problem(title: "SQL error", detail: ex.Message, statusCode: 400,
                extensions: new Dictionary<string, object?> { ["sqlState"] = ex.SqlState });
        }
    }

    private static IResult NotFound(string detail) =>
        Results.Problem(title: "Not found", detail: detail, statusCode: 404);

    private static IResult BadRequest(string detail) =>
        Results.Problem(title: "Bad request", detail: detail, statusCode: 400);
}
