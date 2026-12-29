//! All model-bound extension calls share a host-owned, turn-scoped capability.
//! A callback carries no service, path, role or snapshot chosen by the model.
mod compose;
mod workflow;
use super::{rand_hex, AgentManager, ContextAttachment, Thread};
use rover_platform::{
    DataIdentity, Host, PlatformError as Error, PlatformResult as Result, Product, Scope, Snapshot,
    Tool,
};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tokio::sync::watch;

type Selections = BTreeMap<String, Snapshot>;
type Revocations = HashMap<(String, String), watch::Sender<u64>>;
#[derive(Default)]
pub(super) struct Broker {
    host: OnceLock<Arc<Host>>,
    runs: Mutex<HashMap<String, Run>>,
    revocations: Mutex<Revocations>,
    writing: Mutex<std::collections::HashSet<String>>,
}
// A composition spans several service calls. Fail busy instead of interleaving
// a second apply/save/discard with a half-verified draft. Cancellation releases
// the lock, while the durable marker survives failed verification and restart.
struct Writer<'a>(&'a Broker, String);
impl Drop for Writer<'_> {
    fn drop(&mut self) {
        self.0
            .writing
            .lock()
            .expect("extension writers")
            .remove(&self.1);
    }
}
impl Broker {
    fn writer(&self, project: &str) -> Result<Writer<'_>> {
        if !self
            .writing
            .lock()
            .expect("extension writers")
            .insert(project.to_owned())
        {
            return Err(Error::Invalid(
                "Another editor operation is in progress".into(),
            ));
        }
        Ok(Writer(self, project.into()))
    }
}
#[derive(Clone)]
struct Run {
    attempt: String,
    workspace: String,
    recipient: String,
    tools: Vec<Tool>,
    selections: Selections,
    stop: watch::Sender<bool>,
    remaining: Arc<AtomicUsize>,
    query_rows: Arc<AtomicUsize>,
}

pub(super) struct Session<'a> {
    broker: &'a Broker,
    thread: String,
    pub attempt: String,
}
impl Drop for Session<'_> {
    fn drop(&mut self) {
        let mut runs = self.broker.runs.lock().expect("extension attempts");
        if runs
            .get(&self.thread)
            .is_some_and(|r| r.attempt == self.attempt)
        {
            if let Some(run) = runs.remove(&self.thread) {
                run.stop.send_replace(true);
            }
        }
    }
}

fn forbidden() -> Error {
    Error::Unauthorized("no active tool grant in this conversation".into())
}
fn invalid() -> Error {
    Error::Invalid("invalid extension target or parameters".into())
}

fn selected(id: &str) -> bool {
    matches!(
        id,
        "bi.selected"
            | "bi.patch"
            | "bi.model"
            | "bi.inspect_board"
            | "bi.board_query"
            | "bi.view"
            | "bi.edit"
            | "bi.insert"
            | "bi.tree"
            | "bi.configure"
            | "bi.catalog"
            | "bi.library"
            | "bi.report"
    )
}
fn read_grant(tool: &Tool) -> bool {
    // Only an exact, immutable scope is reusable. SQL, data releases, exports, writes and
    // compound requests must each be confirmed. The manifest can only raise this floor.
    !tool.write
        && tool.risk == "read"
        && matches!(
            tool.id.as_str(),
            "bi.selected"
                | "bi.schema"
                | "bi.skill"
                | "bi.widget_schema"
                | "bi.model"
                | "bi.inspect_board"
                | "bi.catalog"
        )
}
fn valid_file(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 512
        && !s.contains(['\\', ':'])
        && !s.chars().any(char::is_control)
        && s.split('/')
            .all(|part| !matches!(part, "" | "." | "..") && part.trim() == part)
}
async fn source_stamp(root: &str, args: &Map<String, Value>) -> Result<Value> {
    let root = std::path::PathBuf::from(root);
    let source = args
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?
        .to_owned();
    tokio::task::spawn_blocking(move || {
        use sha2::{Digest, Sha256};
        use std::io::{Read, Write};
        const BUDGET: u64 = 256 * 1024 * 1024;
        let file = rover_git::open_regular_file(&root, &source).map_err(|_| forbidden())?;
        let len = file.metadata().map_err(|_| invalid())?.len();
        if len > BUDGET {
            return Err(Error::Invalid("BI import limit: 256 MiB".into()));
        }
        let mut sha = Sha256::new();
        if std::io::copy(&mut file.take(BUDGET + 1), &mut sha).map_err(|_| invalid())? != len {
            return Err(invalid());
        }
        sha.flush().map_err(|_| invalid())?;
        Ok(json!({"bytes":len,"sha256":format!("{:x}",sha.finalize())}))
    })
    .await
    .map_err(|_| invalid())?
}
fn valid_filters(v: &Value) -> bool {
    v.as_object().is_some_and(|o| {
        o.len() <= 40
            && o.iter().all(|(k, v)| {
                !k.is_empty()
                    && k.len() <= 256
                    && !k.chars().any(char::is_control)
                    && !matches!(k.as_str(), "__proto__" | "constructor" | "prototype")
                    && (v.is_number()
                        || v.is_boolean()
                        || v.as_str().is_some_and(|s| {
                            !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control)
                        }))
            })
    })
}
fn report_filename(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        valid_file(s)
            && s.len() <= 200
            && !s.starts_with('.')
            && !s.contains('/')
            && s.ends_with(".html")
    })
}
fn checked_selection(v: &Value) -> Result<()> {
    let obj = v.as_object().ok_or_else(invalid)?;
    if obj.keys().any(|k| {
        !matches!(
            k.as_str(),
            "documentId" | "revision" | "path" | "widgetId" | "subcardId" | "filters"
        )
    }) || !obj
        .get("path")
        .and_then(Value::as_str)
        .is_some_and(|s| valid_file(s) && s.to_ascii_lowercase().ends_with(".bihx"))
        || ["documentId", "revision", "widgetId"].iter().any(|key| {
            !v[key].as_str().is_some_and(|s| {
                !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
            })
        })
        || obj.get("filters").is_some_and(|v| !valid_filters(v))
        || obj.get("subcardId").is_some_and(|v| {
            !v.as_str().is_some_and(|s| {
                !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
            })
        })
    {
        return Err(invalid());
    }
    Ok(())
}

pub(super) fn validate_references(
    product: &Product,
    th: &Thread,
    attachments: &[ContextAttachment],
) -> Result<Selections> {
    let mut out = Selections::new();
    for a in attachments {
        let Some(r) = &a.extension else {
            if a.kind == "extension" {
                return Err(invalid());
            }
            continue;
        };
        if a.kind != "extension"
            || a.ref_id.is_empty()
            || r.workspace_id != th.worktree_id
            || a.label.len() > 512
            || !a.snippet.is_empty()
            || !a.content.is_empty()
            || !a.source_thread.is_empty()
            || !a.path.is_empty()
            || !a
                .ref_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        {
            return Err(invalid());
        }
        if r.key == "bi.selection" {
            checked_selection(&r.value)?
        }
        let selection = Snapshot {
            workspace_id: th.worktree_id.clone(),
            thread_id: th.id.clone(),
            values: HashMap::from([(r.key.clone(), r.value.clone())]),
        };
        product.validate_snapshot(Some(&selection), &th.worktree_id, &th.id, &th.role_id)?;
        if out.insert(a.ref_id.clone(), selection).is_some() {
            return Err(invalid());
        }
    }
    if !out.is_empty() && serde_json::to_vec(&out).map_or(true, |s| s.len() > 16_384) {
        return Err(invalid());
    }
    Ok(out)
}

impl Run {
    fn matches(&self, worktree: &str, attempt: &str) -> bool {
        self.workspace == worktree
            && !attempt.is_empty()
            && self.attempt == attempt
            && !*self.stop.borrow()
    }
    fn list(&self, host: &Host) -> Vec<Value> {
        self.tools.iter()
            .filter(|t|host.registry.lookup(&t.id).is_some_and(|r|r.revision()==t.revision()))
            .map(|t|{
                let mut schema=Value::Object(t.parameters.clone());
                if selected(&t.id){
                    schema["properties"]["refId"]=json!({"type":"string","enum":self.selections.keys().collect::<Vec<_>>(),"description":"Explicit chart reference from the current message."});
                    if self.selections.len()>1{
                        let mut required=schema["required"].as_array().cloned().unwrap_or_default();
                        required.push(json!("refId"));schema["required"]=Value::Array(required);
                    }
                }
                json!({"name":t.wire_name(),"inputSchema":schema,"description":t.description,
                    "annotations":{"readOnlyHint":!t.write}})
            }).collect()
    }
    fn target(&self, tool: &Tool, args: &mut Map<String, Value>) -> Result<Option<Snapshot>> {
        if !selected(&tool.id) {
            return Ok(None);
        }
        let id = match args.remove("refId") {
            Some(Value::String(id)) => id,
            None if self.selections.len() == 1 => {
                self.selections.keys().next().cloned().ok_or_else(invalid)?
            }
            _ => {
                return Err(Error::Invalid(
                    "choose exactly one refId from this message".into(),
                ))
            }
        };
        let snapshot = self
            .selections
            .get(&id)
            .filter(|s| s.values.contains_key("bi.selection"))
            .ok_or_else(invalid)?;
        if tool.id == "bi.patch" && snapshot.values["bi.selection"].get("subcardId").is_some() {
            return Err(invalid());
        }
        Ok(Some(snapshot.clone()))
    }

    fn reserve_rows(&self, rows: usize) -> Result<()> {
        // All MCP and provider callbacks for this turn share the same counter.
        // A denied or uncertain call is not refunded into a different request.
        reserve_budget(&self.query_rows, rows, "query row budget reached")
    }
}

// AtomicUsize::try_update is newer than the workspace MSRV. A rejected
// reservation must leave the balance untouched even when callbacks race.
fn reserve_budget(remaining: &AtomicUsize, cost: usize, message: &str) -> Result<()> {
    let mut left = remaining.load(Ordering::Acquire);
    while let Some(next) = left.checked_sub(cost) {
        match remaining.compare_exchange_weak(left, next, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => return Ok(()),
            Err(actual) => left = actual,
        }
    }
    Err(Error::Unauthorized(message.into()))
}

fn page_size(args: &Map<String, Value>) -> Result<usize> {
    if args
        .get("offset")
        .is_some_and(|n| n.as_u64().is_none_or(|v| v > 1_000_000))
    {
        return Err(invalid());
    }
    match args.get("limit") {
        None => Ok(40),
        Some(n) => n
            .as_u64()
            .filter(|v| (1..=100).contains(v))
            .map(|v| v as usize)
            .ok_or_else(invalid),
    }
}

fn validate_call(tool: &Tool, args: &Map<String, Value>) -> Result<()> {
    if tool.wire_name().starts_with("mcp__")
        || tool
            .parameters
            .get("properties")
            .and_then(Value::as_object)
            .map_or(!args.is_empty(), |known| {
                args.keys().any(|key| !known.contains_key(key))
            })
    {
        return Err(invalid());
    }
    if tool.id.starts_with("bi.") {
        if tool.service != "bi.engine" || tool.id != format!("bi.{}", tool.method) {
            return Err(forbidden());
        }
        for key in ["path", "saveAs"] {
            if args
                .get(key)
                .is_some_and(|p| !p.as_str().is_some_and(valid_file))
            {
                return Err(invalid());
            }
        }
        if !matches!(
            tool.id.as_str(),
            "bi.query"
                | "bi.selected"
                | "bi.inspect"
                | "bi.open"
                | "bi.schema"
                | "bi.boards"
                | "bi.history"
                | "bi.sources"
                | "bi.board_query"
                | "bi.skill"
                | "bi.model"
                | "bi.inspect_board"
                | "bi.widget_schema"
                | "bi.catalog"
                | "bi.memory"
        ) && !tool.write
        {
            return Err(forbidden());
        }
        if (tool.id == "bi.report" && !args.get("path").is_some_and(report_filename))
            || (tool.id == "bi.open" && args.get("filters").is_some_and(|v| !valid_filters(v)))
        {
            return Err(invalid());
        }
        if tool.id == "bi.patch"
            && !args.get("title").and_then(Value::as_str).is_some_and(|v| {
                !v.trim().is_empty() && v.chars().count() <= 256 && !v.chars().any(char::is_control)
            })
        {
            return Err(invalid());
        }
        if tool.id == "bi.query" {
            page_size(args)?;
        }
        if matches!(tool.id.as_str(), "bi.query" | "bi.board_query")
            && !args
                .get("sql")
                .and_then(Value::as_str)
                .is_some_and(single_read_query)
        {
            return Err(invalid());
        }
        if tool.id == "bi.studio" {
            validate_studio(args.get("request").ok_or_else(invalid)?)?;
        }
    }
    Ok(())
}

/// A compound service is not itself a permission. Recognize only specific professional
/// editor operations, reject extra fields and require document AND chart preconditions.
fn validate_studio(request: &Value) -> Result<()> {
    let valid = |s: Option<&str>| {
        s.is_some_and(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
    };
    if request.as_object().is_none_or(|o| {
        o.keys().any(|k| {
            !matches!(
                k.as_str(),
                "path" | "method" | "route" | "documentId" | "revision" | "body"
            )
        })
    }) || request["path"]
        .as_str()
        .is_none_or(|s| !valid_file(s) || !s.to_ascii_lowercase().ends_with(".bihx"))
        || !valid(request["documentId"].as_str())
        || !valid(request["revision"].as_str())
    {
        return Err(invalid());
    }
    let route = request["route"].as_str().ok_or_else(invalid)?;
    let body = &request["body"];
    if route == "compose" {
        return compose::valid(request);
    }
    if request["method"] == "GET" && route == "snapshot" && body.is_null() {
        return Ok(());
    }
    if request["method"] == "POST"
        && route == "sql"
        && body.as_object().is_some_and(|o| o.len() == 2)
        && body["limit"]
            .as_u64()
            .is_some_and(|v| (1..=50).contains(&v))
        && body["sql"].as_str().is_some_and(single_read_query)
    {
        return Ok(());
    }
    if request["method"] == "POST"
        && route == "export"
        && body.as_object().is_some_and(|m| m.len() == 6)
        && report_filename(&body["filename"])
        && body["mode"] == "snapshot"
        && body["wasm_runtime"] == "inline"
        && body["with_lineage"] == false
        && body["allow_pii"] == false
        && valid_filters(&body["active_global_filters"])
    {
        return Ok(());
    }
    if request["method"] != "PATCH"
        || !route.strip_prefix("widgets/").is_some_and(|id| {
            !id.is_empty()
                && id.len() <= 192
                && id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        })
        || body.as_object().is_none_or(|o| o.len() != 2)
        || !valid(body["revision"].as_str())
        || body["patch"].as_object().is_none_or(|o| o.len() != 1)
        || !valid(body["patch"]["title"].as_str())
    {
        return Err(forbidden());
    }
    Ok(())
}

// Early shape check shared by both agent and editor calls. The signed BI service
// remains responsible for dialect parsing, scoped read-only execution and budgets.
// Keep in sync with extensions/bi/board.logic.ts (isQuery).
fn single_read_query(sql: &str) -> bool {
    static TOKENS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"'[^']*'|"[^"]*"|--|/\*|['"()]|[a-zA-Z_][a-zA-Z_0-9]*"#)
            .expect("static regex")
    });
    let trimmed = sql.trim().strip_suffix(';').unwrap_or(sql.trim());
    if sql.len() > 16384
        || trimmed.contains([';', '\0'])
        || !trimmed
            .split_once(char::is_whitespace)
            .is_some_and(|(first, rest)| {
                !rest.trim().is_empty()
                    && (first.eq_ignore_ascii_case("select") || first.eq_ignore_ascii_case("with"))
            })
    {
        return false;
    }
    let mut depth = 0_u32;
    let mut select = false;
    for token in TOKENS.find_iter(trimmed) {
        match token.as_str().to_ascii_lowercase().as_str() {
            "(" => depth += 1,
            ")" if depth == 0 => return false,
            ")" => depth -= 1,
            "select" if depth == 0 => select = true,
            "'" | "\"" | "--" | "/*" | "insert" | "update" | "delete" | "merge" | "into"
            | "create" | "drop" | "alter" | "attach" | "detach" | "call" | "copy" | "install"
            | "load" | "pragma" | "execute" | "export" | "import" => return false,
            s if (matches!(s, "glob" | "load_extension" | "query" | "query_table")
                || s.starts_with("read_")
                || s.ends_with("_scan"))
                && trimmed[token.end()..].trim_start().starts_with('(') =>
            {
                return false
            }
            _ => {}
        }
    }
    select && depth == 0
}

fn bounded_result(tool: &Tool, value: Value) -> Result<Value> {
    if tool.write {
        return Ok(json!({"completed":true,"tool":tool.id,"reviewInWorkspace":true}));
    }
    // Never relay the full service envelope, configuration, SQL or arbitrary nested metadata.
    let mut output = Map::new();
    let safe = |s: &str| {
        let lower = s.to_ascii_lowercase();
        s.len() <= 2048
            && !s.chars().any(char::is_control)
            && ![
                "password",
                "passwd",
                "secret",
                "credential",
                "access_key",
                "apikey",
                "api_key",
                "api-key",
                "authorization",
                "bearer ",
                "token",
                "cookie",
                "private key",
                "sk-",
                "file:",
                "/home/",
                "/users/",
                "/etc/",
                "/var/",
                "/root/",
                "/tmp/",
                ":\\",
            ]
            .iter()
            .any(|p| lower.contains(p))
            && !s.starts_with('/')
    };
    let cell =
        |v: &Value| v.is_null() || v.is_boolean() || v.is_number() || v.as_str().is_some_and(safe);
    // The rpc1 schema response is an array of relations, not a query.
    // Flatten only declared names and types into the exact release preview.
    if tool.id == "bi.schema" {
        let list = value.as_array().ok_or_else(invalid)?;
        let mut rows = Vec::new();
        let field = |v: &Value| {
            v.as_str()
                .filter(|s| !s.is_empty() && s.len() <= 256 && safe(s))
                .map(str::to_owned)
                .ok_or_else(forbidden)
        };
        for relation in list.iter().take(101) {
            let table = field(&relation["name"])?;
            for c in relation["columns"].as_array().ok_or_else(invalid)? {
                if rows.len() >= 100 {
                    return Err(Error::Invalid("narrow the schema before sharing".into()));
                }
                rows.push(json!([table, field(&c["name"])?, field(&c["type"])?]));
            }
        }
        let projected = json!({"columns":["Table","Column","Type"],"rows":rows});
        if list.len() > 100 || serde_json::to_vec(&projected).map_or(true, |v| v.len() > 32768) {
            return Err(invalid());
        }
        return Ok(projected);
    }
    let mut columns = Vec::new();
    if let Some(list) = value.get("columns").and_then(Value::as_array) {
        if list.len() > 64 {
            return Err(invalid());
        }
        for field in list {
            let s = field
                .as_str()
                .or_else(|| field["name"].as_str())
                .filter(|s| safe(s))
                .ok_or_else(forbidden)?;
            columns.push(s);
        }
        output.insert("columns".into(), json!(columns));
    }
    if let Some(list) = value.get("rows").and_then(Value::as_array) {
        let mut rows = Vec::new();
        for row in list.iter().take(100) {
            match row {
                Value::Object(o) if o.len() <= 64 && o.iter().all(|(k, v)| safe(k) && cell(v)) => {
                    let fields = o
                        .iter()
                        .filter(|(k, _)| columns.is_empty() || columns.contains(&k.as_str()))
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect();
                    rows.push(Value::Object(fields))
                }
                Value::Array(a)
                    if !columns.is_empty() && a.len() == columns.len() && a.iter().all(cell) =>
                {
                    rows.push(row.clone())
                }
                _ => return Err(forbidden()),
            }
        }
        if rows.len() < list.len() {
            output.insert("truncated".into(), json!(true));
        }
        output.insert("rows".into(), Value::Array(rows));
    }
    if output.is_empty() {
        // Unknown non-tabular outputs stay in the local editor. Use a separate
        // explicit data selection to share content with the model.
        return Ok(json!({"completed":true,"localOnly":true,"tool":tool.id}));
    }
    if serde_json::to_vec(&output).map_or(true, |v| v.len() > 32_768) {
        return Err(Error::Invalid("narrow the result before sharing".into()));
    }
    Ok(Value::Object(output))
}

impl AgentManager {
    pub fn has_extension_writes(&self) -> bool {
        self.extensions
            .writing
            .lock()
            .map_or(true, |writes| !writes.is_empty())
    }

    pub fn set_platform_host(&self, host: Arc<Host>) {
        let _ = self.extensions.host.set(host);
    }
    fn extension_host(&self) -> Result<&Host> {
        self.extensions
            .host
            .get()
            .map(Arc::as_ref)
            .ok_or(Error::ToolUnavailable)
    }
    fn extension_thread(&self, thread: &str, workspace: &str) -> Result<Thread> {
        self.get_thread(thread)
            .ok()
            .filter(|t| {
                t.worktree_id == workspace
                    && !t.repo_id.is_empty()
                    && matches!(t.lifecycle.as_str(), "" | "active")
                    && !t.role_id.starts_with("consult:")
            })
            .ok_or_else(forbidden)
    }
    pub(super) fn start_extensions<'a>(
        &'a self,
        thread: &Thread,
        attachments: &[ContextAttachment],
    ) -> Option<Session<'a>> {
        let host = self.extension_host().ok()?;
        if self.turn_is_read_only(&thread.id) || thread.repo_id.is_empty() {
            return None;
        }
        let profile = self.product.profile(&thread.role_id)?;
        let selections = validate_references(&self.product, thread, attachments).ok()?;
        let tools = host
            .registry
            .list_for_profile(profile)
            .into_iter()
            .filter(|tool| {
                (!tool.write || !profile.read_only)
                    && (!selected(&tool.id)
                        || selections
                            .values()
                            .any(|s| s.values.contains_key("bi.selection")))
                    && tool.id != "bi.studio"
                    && !tool.id.starts_with("mcp.")
            })
            .collect::<Vec<_>>();
        if tools.is_empty() {
            return None;
        }
        let attempt = rand_hex(16);
        let run = Run {
            attempt: attempt.clone(),
            workspace: thread.worktree_id.clone(),
            recipient: self.approval_recipient(thread),
            selections,
            tools,
            remaining: Arc::new(32.into()),
            query_rows: Arc::new(100.into()),
            stop: watch::channel(false).0,
        };
        if let Some(old) = self
            .extensions
            .runs
            .lock()
            .expect("extension attempts")
            .insert(thread.id.clone(), run)
        {
            old.stop.send_replace(true);
        }
        Some(Session {
            broker: &self.extensions,
            thread: thread.id.clone(),
            attempt,
        })
    }
    fn extension_run(&self, thread: &str, workspace: &str, attempt: &str) -> Result<Run> {
        let run = self
            .extensions
            .runs
            .lock()
            .expect("extension attempts")
            .get(thread)
            .cloned()
            .ok_or_else(forbidden)?;
        let th = self.extension_thread(thread, workspace)?;
        if !run.matches(workspace, attempt)
            || self.turn_is_read_only(thread)
            || self.approval_recipient(&th) != run.recipient
        {
            return Err(forbidden());
        }
        Ok(run)
    }
    pub fn extension_tools(
        &self,
        thread: &str,
        workspace: &str,
        attempt: &str,
    ) -> Result<Vec<Value>> {
        Ok(self
            .extension_run(thread, workspace, attempt)?
            .list(self.extension_host()?))
    }
    pub fn extension_preview(&self, id: &str, thread: &str) -> Result<Value> {
        let mut pending = self.pending_perms.lock().expect("pending approvals");
        let waiter = pending
            .get_mut(id)
            .filter(|w| !w.tx.is_closed())
            .ok_or_else(forbidden)?;
        let th = self.get_thread(thread).map_err(|_| forbidden())?;
        if self.approval_recipient(&th) != waiter.recipient {
            return Err(forbidden());
        }
        let preview = waiter.preview.clone().ok_or_else(forbidden)?;
        waiter.seen = true;
        Ok(preview)
    }
    pub fn host_only_permission(&self, id: &str) -> bool {
        self.pending_perms
            .lock()
            .expect("pending approvals")
            .get(id)
            .is_some_and(|w| w.host_only)
    }
    fn subscription(&self, thread: &str, tool: &str) -> watch::Receiver<u64> {
        self.extensions
            .revocations
            .lock()
            .expect("extension access")
            .entry((thread.to_owned(), tool.to_owned()))
            .or_insert_with(|| watch::channel(0).0)
            .subscribe()
    }
    pub fn extension_access(
        &self,
        thread: &str,
        workspace: &str,
        tool: &str,
        action: &str,
    ) -> Result<Value> {
        let th = self.extension_thread(thread, workspace)?;
        let host = self.extension_host()?;
        let recipient = self.approval_recipient(&th);
        if !action.is_empty() {
            // No blanket "remember" from a settings screen. This can only be
            // granted from the exact request preview.
            if action != "revoke" || tool.is_empty() {
                return Err(invalid());
            }
            self.extensions
                .revocations
                .lock()
                .expect("extension access")
                .entry((thread.into(), tool.into()))
                .or_insert_with(|| watch::channel(0).0)
                .send_modify(|v| *v = v.wrapping_add(1));
            self.always_allowed
                .lock()
                .expect("always allowed")
                .retain(|k| !k.starts_with(&format!("plugin:{recipient}:{tool}:")));
        }
        let Some(profile) = self.product.profile(&th.role_id) else {
            return Ok(json!([]));
        };
        let allowed = self.always_allowed.lock().expect("always allowed");
        let available = host
            .registry
            .list_for_profile(profile)
            .into_iter()
            .filter(|t| !profile.read_only || !t.write)
            .map(|t| {
                let key = format!("plugin:{recipient}:{}:", t.id);
                let mode = if read_grant(&t) && allowed.iter().any(|s| s.starts_with(&key)) {
                    "remembered"
                } else {
                    "ask"
                };
                json!({"tool":t.id,"permission":t.permission,"risk":t.risk,"mode":mode})
            })
            .collect::<Vec<_>>();
        Ok(Value::Array(available))
    }
    pub async fn extension_agent(
        &self,
        thread: &str,
        workspace: &str,
        attempt: &str,
        name: &str,
        args: Value,
    ) -> Result<Value> {
        let run = self.extension_run(thread, workspace, attempt)?;
        let mut stop = run.stop.subscribe();
        let tool = run
            .tools
            .iter()
            .find(|t| t.wire_name() == name)
            .ok_or_else(forbidden)?;
        let Value::Object(mut args) = args else {
            return Err(invalid());
        };
        let target = run.target(tool, &mut args)?;
        if tool.id == "bi.query" {
            validate_call(tool, &args)?;
            run.reserve_rows(page_size(&args)?)?;
        }
        reserve_budget(&run.remaining, 1, "tool call budget reached")?;
        if *stop.borrow() {
            return Err(forbidden());
        }
        tokio::select! {biased;
            _=stop.changed()=>Err(forbidden()),
            output=self.invoke_extension(thread,workspace,tool,&args,target,Some(&run.recipient))=>output
        }
    }
    pub async fn extension_ui(
        &self,
        thread: &str,
        workspace: &str,
        id: &str,
        args: Value,
    ) -> Result<Value> {
        let tool = self
            .extension_host()?
            .registry
            .lookup(id)
            .ok_or(Error::ToolUnavailable)?;
        if !tool.ui {
            return Err(forbidden());
        }
        let Value::Object(args) = args else {
            return Err(invalid());
        };
        self.invoke_extension(thread, workspace, &tool, &args, None, None)
            .await
    }
    async fn invoke_extension(
        &self,
        thread: &str,
        workspace: &str,
        tool: &Tool,
        args: &Map<String, Value>,
        target: Option<Snapshot>,
        agent: Option<&str>,
    ) -> Result<Value> {
        validate_call(tool, args)?;
        let host = self.extension_host()?;
        let wt = self.git.get_worktree(workspace).map_err(|_| forbidden())?;
        let identity = DataIdentity::project(wt.repo_id.clone());
        let scope = Scope {
            workspace: wt.id.clone(),
            thread: thread.into(),
            root: wt.path.clone(),
            context: target,
        };
        let write = tool.write
            && !(tool.id == "bi.studio"
                && (args["request"]["method"] == "GET" || args["request"]["route"] == "sql"));
        let composing = tool.id == "bi.studio" && args["request"]["route"] == "compose";
        if composing && (agent.is_some() || thread.is_empty() || !tool.write || !tool.ui) {
            return Err(forbidden());
        }
        if agent.is_none() && thread.is_empty() && !write {
            // A read-only board preview without a conversation must still
            // report interrupted verification when the user later opens one.
            if tool.id == "bi.open" {
                let mut result = host
                    .execute_with_identity(&scope, &identity, tool, args, |_| async { Ok(()) })
                    .await?;
                compose::annotate(&self.store, &wt.repo_id, &mut result)?;
                return Ok(result);
            }
            return host
                .execute_with_identity(&scope, &identity, tool, args, |_| async { Ok(()) })
                .await;
        }
        let th = self.extension_thread(thread, workspace)?;
        let recipient = self.approval_recipient(&th);
        if th.repo_id != wt.repo_id
            || agent.is_some_and(|expected| expected != recipient)
            || write
                && self
                    .product
                    .profile(&th.role_id)
                    .is_some_and(|p| p.read_only)
        {
            return Err(forbidden());
        }
        // Export is its own high-risk capability, including through the UI
        // namespace. Never infer it solely from a general editor grant.
        let exporting = tool.id == "bi.studio" && args["request"]["route"] == "export";
        let report = if exporting {
            let role = self.product.profile(&th.role_id).ok_or_else(forbidden)?;
            let report = host
                .registry
                .list_for_profile(role)
                .into_iter()
                .find(|v| {
                    v.id == "bi.report"
                        && v.risk == "high"
                        && v.write
                        && v.service == "bi.engine"
                        && v.permission == "bi.export.sensitive"
                })
                .ok_or_else(forbidden)?;
            Some(report)
        } else {
            None
        };
        let access = report.as_ref().unwrap_or(tool);
        let mut revoked = self.subscription(thread, &access.id);
        let epoch = *revoked.borrow();
        let still_valid = || {
            let current = self.extension_thread(thread, workspace)?;
            let wt_now = self.git.get_worktree(workspace).map_err(|_| forbidden())?;
            if self.approval_recipient(&current) != recipient
                || wt_now.path != wt.path
                || wt.repo_id != wt_now.repo_id
                || host
                    .registry
                    .lookup(&tool.id)
                    .is_none_or(|t| t.revision() != tool.revision())
                || host
                    .registry
                    .lookup(&access.id)
                    .is_none_or(|v| v.revision() != access.revision())
                || *self.subscription(thread, &access.id).borrow() != epoch
            {
                return Err(forbidden());
            }
            Ok(())
        };
        let node_id = self.cfg.lock().expect("cfg lock").node_id.clone();
        let stamp = if tool.id == "bi.import" {
            source_stamp(&scope.root, args).await?
        } else {
            Value::Null
        };
        let preview = json!({"source":stamp,"tool":access.id,"permission":access.permission,"version":host.product().version,
            "toolRevision":tool.revision(),"accessRevision":epoch,"selection":scope.context,"arguments":args,
            "destination":if agent.is_some(){json!({"provider":th.provider,"model":th.model,"role":th.role_id})}else{json!("local workspace")},
            "effect":if write{"write"}else{"read"}});
        if serde_json::to_vec(&preview).map_or(true, |s| s.len() > 65536) {
            return Err(invalid());
        }
        let operation = async {
            if composing {
                return compose::Session {
                    manager: self,
                    host,
                    scope: &scope,
                    identity: &identity,
                    studio: tool,
                    node: &node_id,
                    project: &wt.repo_id,
                    check: &still_valid,
                }
                .execute(&args["request"], preview)
                .await;
            }
            let _writer = (write && tool.service == "bi.engine")
                .then(|| self.extensions.writer(&wt.repo_id))
                .transpose()?;
            let check_save = || {
                let protected = if tool.id == "bi.save" {
                    Some(
                        args.get("documentId")
                            .and_then(Value::as_str)
                            .ok_or_else(invalid)?,
                    )
                } else if tool.id == "bi.studio" && write {
                    Some(args["request"]["documentId"].as_str().ok_or_else(invalid)?)
                } else if tool.id == "bi.report" || tool.id == "bi.patch" {
                    scope
                        .context
                        .as_ref()
                        .and_then(|s| s.values.get("bi.selection"))
                        .and_then(|v| v.get("documentId"))
                        .and_then(Value::as_str)
                } else {
                    None
                };
                if protected
                    .map(|id| compose::pending(&self.store, &wt.repo_id, id))
                    .transpose()?
                    .unwrap_or(false)
                {
                    return Err(Error::Invalid(
                        "Composition not verified. Inspect or discard the incomplete draft.".into(),
                    ));
                }
                Ok(())
            };
            check_save()?;
            let mut result = host
                .execute_with_identity(&scope, &identity, tool, args, |_| async {
                    if agent.is_some() || write {
                        let action = if agent.is_some()
                            && read_grant(tool)
                            && self.effective_policy_ceiling(&th) != crate::POLICY_REQUEST_REVIEW
                        {
                            "plugin_read"
                        } else {
                            "plugin_tool"
                        };
                        let description = if tool.write {
                            "确认对本机数据的更改 · Review local changes"
                        } else {
                            "仅读取下列范围 · Local read only"
                        };
                        self.permission_with_preview(
                            thread,
                            workspace,
                            &node_id,
                            action,
                            &access.id,
                            "",
                            "",
                            description,
                            Some(preview),
                        )
                        .await
                        .map_err(|_| forbidden())?;
                    }
                    if !stamp.is_null() && source_stamp(&scope.root, args).await? != stamp {
                        return Err(Error::Invalid("source changed; inspect it again".into()));
                    }
                    check_save()?;
                    still_valid()
                })
                .await?;
            if tool.id == "bi.query" {
                let limit = page_size(args)?;
                if result["rows"]
                    .as_array()
                    .is_none_or(|rows| rows.len() > limit)
                {
                    return Err(invalid());
                }
            }
            if tool.id == "bi.patch" && agent.is_some() {
                // The service produced a draft, not a filesystem edit. Refresh
                // only the matching local view and never send draft data here.
                if let Some(chart) = scope
                    .context
                    .as_ref()
                    .and_then(|s| s.values.get("bi.selection"))
                {
                    let mut notice = json!({
                        "worktreeId": workspace,
                        "path": chart["path"],
                        "documentId": chart["documentId"],
                        "targetId": chart["widgetId"]
                    });
                    if let Some(rev) = result["revision"].as_str().filter(|s| {
                        !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
                    }) {
                        notice["revision"] = json!(rev);
                    }
                    self.bus.publish_ephemeral(
                        rover_protocol::EVENT_EXTENSION_DOCUMENT_CHANGED,
                        &notice,
                    );
                }
            }
            still_valid()?;
            if tool.id == "bi.discard" && result["discarded"] == true {
                compose::discarded(
                    &self.store,
                    &wt.repo_id,
                    args.get("documentId")
                        .and_then(Value::as_str)
                        .ok_or_else(invalid)?,
                )?;
            }
            if tool.id == "bi.open" {
                compose::annotate(&self.store, &wt.repo_id, &mut result)?;
            }
            if agent.is_none() {
                return Ok(result);
            }
            let projected = bounded_result(tool, result)?;
            if projected.get("rows").is_some() || projected.get("columns").is_some() {
                // Release is a distinct, single-use decision. Raw rows are never placed
                // on the event bus, in an approval record or in the chat timeline.
                let release = json!({"provider":th.provider,"model":th.model,"role":th.role_id,"data":projected});
                self.permission_with_preview(
                    thread,
                    workspace,
                    &node_id,
                    "plugin_tool",
                    &tool.id,
                    "",
                    "",
                    "仅发送以下数据给当前模型 · Share this exact preview with the model",
                    Some(release),
                )
                .await
                .map_err(|_| forbidden())?;
                still_valid()?;
            }
            Ok(projected)
        };
        tokio::select! {biased;
            _=revoked.changed()=>Err(forbidden()),
            result=operation=>result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::InlineReference;
    #[test]
    fn concurrent_callbacks_cannot_overdraw_or_lose_the_last_unit() {
        let budget = AtomicUsize::new(10);
        let barrier = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            let workers: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        reserve_budget(&budget, 3, "exhausted").is_ok()
                    })
                })
                .collect();
            let accepted = workers
                .into_iter()
                .map(|worker| worker.join().unwrap())
                .filter(|ok| *ok)
                .count();
            assert_eq!(accepted, 3);
        });
        assert_eq!(budget.load(Ordering::Acquire), 1);
        assert!(reserve_budget(&budget, 1, "exhausted").is_ok());
        assert!(matches!(
            reserve_budget(&budget, 1, "exhausted"),
            Err(Error::Unauthorized(_))
        ));
        assert_eq!(budget.load(Ordering::Acquire), 0);
    }

    #[test]
    fn two_boards_require_an_explicit_frozen_target() {
        let product = Product::from_json(
            &json!({
                "productId":"prism-rover","contexts":["bi.selection"],
                "agents":[{"id":"bi.analyst","contexts":["bi.selection"]}]
            })
            .to_string(),
        )
        .unwrap();
        let thread = Thread {
            id: "th-one".into(),
            worktree_id: "workspace".into(),
            role_id: "bi.analyst".into(),
            ..Default::default()
        };
        let chart = |key: &str| ContextAttachment {
            kind: "extension".into(),
            ref_id: key.into(),
            extension: Some(InlineReference {
                key: "bi.selection".into(),
                workspace_id: "workspace".into(),
                value: json!({
                    "path":"sales.bihx","widgetId":key,"documentId":"sales","revision":"v1","filters":{}
                }),
            }),
            ..Default::default()
        };
        let mut attachments = [chart("first"), chart("second")];
        let selections = validate_references(&product, &thread, &attachments).unwrap();
        let mut run = Run {
            selections,
            attempt: "one".into(),
            recipient: "expected".into(),
            workspace: thread.worktree_id.clone(),
            stop: watch::channel(false).0,
            tools: vec![],
            remaining: Arc::new(2.into()),
            query_rows: Arc::new(100.into()),
        };
        let mut tool = Tool::default();
        tool.id = "bi.selected".into();
        assert!(run.target(&tool, &mut Map::new()).is_err());
        let mut args = Map::from_iter([("refId".into(), json!("second"))]);
        let selection = run.target(&tool, &mut args).unwrap().unwrap();
        assert_eq!(selection.values["bi.selection"]["widgetId"], "second");
        assert!(args.is_empty());
        assert!(!run.matches("workspace", "two"));
        assert!(!run.matches("other", "one"));
        assert_eq!(page_size(&Map::new()).unwrap(), 40);
        for params in [
            json!({"limit":0}),
            json!({"limit":101}),
            json!({"limit":"1"}),
            json!({"offset":-1}),
            json!({"offset":1_000_001}),
        ] {
            assert!(page_size(params.as_object().unwrap()).is_err());
        }
        let concurrent = run.clone();
        run.reserve_rows(60).unwrap();
        assert!(concurrent.reserve_rows(41).is_err());
        concurrent.reserve_rows(40).unwrap();
        assert!(run.reserve_rows(1).is_err());
        tool.id = "bi.patch".into();
        run.selections
            .get_mut("second")
            .unwrap()
            .values
            .get_mut("bi.selection")
            .unwrap()["subcardId"] = json!("sub");
        let mut target = Map::from_iter([("refId".into(), json!("second"))]);
        assert!(run.target(&tool, &mut target).is_err());
        for title in [
            json!(""),
            json!("  "),
            json!("A\nB"),
            json!("a".repeat(257)),
            Value::Null,
        ] {
            let edit: Tool =
                serde_json::from_value(json!({"id":"bi.patch","service":"bi.engine","write":true,
                "method":"patch","parameters":{"properties":{"title":{"type":"string"}}}}))
                .unwrap();
            assert!(validate_call(&edit, &Map::from_iter([("title".into(), title)])).is_err());
        }
        attachments[0].extension.as_mut().unwrap().value["path"] = json!("../outside.bihx");
        assert!(validate_references(&product, &thread, &attachments).is_err());
        attachments[0] = chart("first");
        attachments[1].extension.as_mut().unwrap().workspace_id = "other".into();
        assert!(validate_references(&product, &thread, &attachments).is_err());
    }
    #[test]
    fn editor_export_must_be_a_static_noclobber_snapshot() {
        let request = json!({"path":"sales.bihx","documentId":"sales","revision":"1","method":"POST","route":"export","body":{"mode":"snapshot","wasm_runtime":"inline","filename":"weekly.html","active_global_filters":{"Region":"A"},"with_lineage":false,"allow_pii":false}});
        assert!(validate_studio(&request).is_ok());
        for (k, v) in [
            ("filename", json!("../x.html")),
            ("filename", json!("a.js")),
            ("allow_pii", json!(true)),
            ("with_lineage", json!(true)),
            ("mode", json!("wasm")),
            ("active_global_filters", json!({"k":{}})),
        ] {
            let mut r = request.clone();
            r["body"][k] = v;
            assert!(validate_studio(&r).is_err());
        }
    }
    #[test]
    fn model_queries_require_the_same_read_scope_as_the_editor() {
        for method in ["query", "board_query"] {
            let tool: Tool = serde_json::from_value(json!({
                "id":format!("bi.{method}"),"method":method,"service":"bi.engine",
                "parameters":{"properties":{"sql":{"type":"string"}}}
            }))
            .unwrap();
            let check = |q: Value| validate_call(&tool, q.as_object().unwrap()).is_ok();
            assert!(!check(json!({})));
            assert!(!check(json!({"sql": 42})));
            for sql in [
                "DELETE FROM sales",
                "SELECT 1; SELECT 2",
                "WITH a AS (SELECT 1) DELETE FROM sales",
                "WITH a AS (DELETE FROM sales RETURNING *) SELECT * FROM a",
                "SELECT 1 INTO sales",
                "SELECT * FROM read_csv('x')",
                "SELECT 1 --ignored",
                "WITH x AS (SELECT 1)",
                "SELECT 'oops",
                "SELECT 1;;",
            ] {
                assert!(!check(json!({"sql":sql})), "{method}: {sql}");
            }
            assert!(!check(
                json!({"sql":format!("SELECT '{}'", "图".repeat(6000))})
            ));
            for sql in [
                "SELECT 42",
                "SELECT read_count, query FROM search",
                "WITH a AS (SELECT 'update' AS step) SELECT step FROM a;",
                "select sum(x) AS \"delete\" from sales",
                "SELECT 'it''s a -- note'",
            ] {
                assert!(check(json!({"sql":sql})), "{method}: {sql}");
            }
        }
    }

    #[test]
    fn editor_sql_requires_document_limit_and_single_read() {
        let mut request = json!({"path":"sales.bihx","documentId":"sales","revision":"1","method":"POST","route":"sql","body":{"limit":50,"sql":"SELECT sum(x) FROM sales;"}});
        assert!(validate_studio(&request).is_ok());
        for sql in [
            "DROP TABLE x",
            "SELECT 1;SELECT 2",
            "SELECT 1;;",
            "WITH\u{0}",
        ] {
            request["body"]["sql"] = json!(sql);
            assert!(validate_studio(&request).is_err());
        }
        request["body"] = json!({"limit":51,"sql":"SELECT 1"});
        assert!(validate_studio(&request).is_err());
        request["body"] = json!({"limit":5,"sql":"SELECT 1","path":"other.bihx"});
        assert!(validate_studio(&request).is_err());
    }
    #[test]
    fn exact_studio_routes_only() {
        let mut patch = json!({"method":"PATCH","route":"widgets/a-1","path":"sales.bihx","documentId":"board","revision":"v1",
            "body":{"revision":"c1","patch":{"title":"New sales"}}});
        assert!(validate_studio(&patch).is_ok());
        for path in [
            "export",
            "widgets/../export",
            "widgets/name?export",
            "widgets/%2f",
            "widgets/other/route",
        ] {
            let mut bad = patch.clone();
            bad["route"] = json!(path);
            assert!(validate_studio(&bad).is_err());
        }
        patch["body"]["patch"]["html"] = json!("<script>alert()</script>");
        assert!(validate_studio(&patch).is_err());
    }
    #[test]
    fn extension_output_only_releases_explicit_safe_fields() {
        let t = Tool::default();
        let response = json!({"columns":["x"],"rows":[{"x":1,"internal":"ignore"}],"query":"sql","secret":"no"});
        let cleaned = bounded_result(&t, response).unwrap();
        assert_eq!(cleaned, json!({"columns":["x"],"rows":[{"x":1}]}));
        for v in [
            json!({"rows":[{"password":"no"}]}),
            json!({"rows":[{"name":"/home/private/path"}]}),
            json!({"rows":[{"x":{"nested":true}}]}),
        ] {
            assert!(bounded_result(&t, v).is_err());
        }
    }
}
