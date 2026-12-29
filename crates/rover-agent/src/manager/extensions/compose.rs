//! Only the trusted local BI editor can ask the host to compose widgets.
//! Source and target are immutable references, never client-supplied widget
//! JSON. Studio still owns parsing, document revisions, draft writes and save.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap as Ordered, BTreeSet as Set};

#[derive(Deserialize, Serialize, Debug, PartialEq, Eq, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Ref {
    path: String,
    document_id: String,
    revision: String,
}
#[derive(Deserialize, Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pick {
    source: Ref,
    widget_id: String,
    target_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Body {
    picks: Vec<Pick>,
    proof: Option<String>,
}
fn key(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 192
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}
fn text(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}
impl Ref {
    fn valid(&self) -> bool {
        valid_file(&self.path)
            && self.path.to_ascii_lowercase().ends_with(".bihx")
            && text(&self.document_id)
            && text(&self.revision)
    }
    fn check(&self, v: &Value) -> bool {
        v["revision"] == self.revision && v["documentId"] == self.document_id
    }
    fn request(&self, method: &str, route: &str) -> Value {
        let mut req = json!(self);
        req["method"] = json!(method);
        req["route"] = json!(route);
        req
    }
}
fn parse(req: &Value) -> Result<(Ref, Body)> {
    let target: Ref = serde_json::from_value(
        json!({"path":req["path"],"documentId":req["documentId"],"revision":req["revision"]}),
    )
    .map_err(|_| invalid())?;
    let body: Body = serde_json::from_value(req["body"].clone()).map_err(|_| invalid())?;
    let mut used = Set::new();
    let mut sources = Ordered::new();
    if !target.valid()
        || !(1..=6).contains(&body.picks.len())
        || req["route"] != "compose"
        || match req["method"].as_str() {
            Some("GET") => body.proof.is_some(),
            Some("POST") => !body
                .proof
                .as_ref()
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())),
            _ => true,
        }
    {
        return Err(invalid());
    }
    for p in &body.picks {
        if !p.source.valid()
            || p.source.document_id == target.document_id
            || p.source.path == target.path
            || !key(&p.widget_id)
            || !key(&p.target_id)
            || !used.insert(&p.target_id)
            || sources
                .insert(&p.source.path, &p.source)
                .is_some_and(|v| v != &p.source)
        {
            return Err(invalid());
        }
    }
    Ok((target, body))
}
pub(super) fn valid(req: &Value) -> Result<()> {
    parse(req).map(|_| ())
}
fn hash(v: &Value) -> Result<String> {
    Ok(hex::encode(Sha256::digest(
        serde_json::to_vec(v).map_err(|_| invalid())?,
    )))
}

fn one<'a>(items: &'a Value, field: &str, value: &str) -> Option<&'a Value> {
    let mut found = items.as_array()?.iter().filter(|item| item[field] == value);
    let first = found.next()?;
    found.next().is_none().then_some(first)
}
type Check<T> = std::result::Result<T, &'static str>;

// Match both the relation and the definitions of transitive views. Do not
// migrate a project's connection, view definitions, metric tree or defaults.
fn dependencies(
    model: &Value,
    name: &str,
    active: &mut Set<String>,
    seen: &mut Set<String>,
) -> Check<()> {
    if seen.contains(name) {
        return Ok(());
    }
    if !text(name) || active.len() >= 12 || seen.len() >= 32 || !active.insert(name.to_owned()) {
        return Err("dependency_cycle");
    }
    if model["missing"]
        .as_array()
        .is_some_and(|m| m.iter().any(|id| id == name))
    {
        return Err("missing_relation");
    }
    let relation = one(&model["relations"], "name", name).ok_or("missing_relation")?;
    if relation["kind"] == "view" {
        let view = one(&model["views"], "view", name).ok_or("missing_relation")?;
        let deps = view["dependencies"]
            .as_array()
            .or_else(|| view["deps"].as_array())
            .ok_or("unknown_view")?;
        if deps.is_empty() || deps.len() > 32 {
            return Err("unknown_view");
        }
        for d in deps {
            dependencies(model, d.as_str().ok_or("unknown_view")?, active, seen)?;
        }
    } else if !relation["kind"]
        .as_str()
        .is_some_and(|k| k.eq_ignore_ascii_case("table") || k.eq_ignore_ascii_case("base table"))
    {
        return Err("missing_relation");
    }
    active.remove(name);
    seen.insert(name.to_owned());
    Ok(())
}
fn columns(model: &Value, view: &str) -> Check<Ordered<String, String>> {
    let schema = one(&model["relations"], "name", view).ok_or("missing_relation")?;
    let mut out = Ordered::new();
    for col in schema["columns"].as_array().ok_or("missing_field")? {
        let name = col["name"]
            .as_str()
            .filter(|s| text(s))
            .ok_or("missing_field")?;
        let ty = col["type"]
            .as_str()
            .or_else(|| col["dtype"].as_str())
            .or_else(|| col["data_type"].as_str())
            .filter(|s| text(s))
            .ok_or("missing_type")?;
        if out
            .insert(name.to_owned(), ty.to_ascii_uppercase())
            .is_some()
        {
            return Err("missing_field");
        }
    }
    if out.is_empty() || out.len() > 1024 {
        return Err("missing_field");
    }
    Ok(out)
}

fn variants(page: &Value, widget: &Value, fields: &Ordered<String, String>) -> Check<Vec<Value>> {
    let mut all = vec![json!({})];
    let q = &widget["query"];
    let bindings = &q["filter_bindings"];
    let filters = page["global_filters"].as_array().ok_or("unknown_filter")?;
    let mut seen = Set::new();
    for f in filters {
        let id = f["id"]
            .as_str()
            .filter(|v| text(v))
            .ok_or("unknown_filter")?;
        if !seen.insert(id) || matches!(id, "constructor" | "__proto__" | "prototype") {
            return Err("unknown_filter");
        }
        if q["ignore_filters"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == id))
        {
            return Err("ignored_filter");
        }
        let column = bindings[id].as_str().unwrap_or(id);
        if !fields.contains_key(column) {
            return Err("missing_field");
        }
        let before = all.len();
        for v in f["options"].as_array().ok_or("unknown_filter")? {
            let v = v.get("value").unwrap_or(v);
            if v == "ALL" || v == "" || v.is_null() {
                continue;
            }
            let args = json!({(id):v});
            if !valid_filters(&args) || all.len() >= 10 || all.contains(&args) {
                return Err("unknown_filter");
            }
            all.push(args);
        }
        if all.len() == before {
            return Err("unknown_filter");
        }
    }
    if bindings
        .as_object()
        .is_some_and(|b| b.keys().any(|k| !seen.contains(k.as_str())))
    {
        return Err("unknown_filter");
    }
    Ok(all)
}

struct Action {
    patch: Value,
    revision: String,
    inputs: Vec<Value>,
    info: Value,
    evidence: Vec<Value>,
}
fn widget<'a>(data: &'a Value, id: &str) -> Check<&'a Value> {
    one(&data["page"]["widgets"], "id", id).ok_or("missing_chart")
}
fn verify_inputs(src: &Value, dst: &Value, p: &Pick) -> Check<Action> {
    let item = widget(src, &p.widget_id)?;
    let previous = widget(dst, &p.target_id)?;
    let kind = |w: &Value| {
        matches!(
            w["type"].as_str(),
            Some(
                "line"
                    | "area"
                    | "bar"
                    | "pie"
                    | "donut"
                    | "table"
                    | "column"
                    | "horizontal_bar"
                    | "scatter"
            )
        )
    };
    if previous["hero_card"] == true
        || item["hero_card"] == true
        || !kind(item)
        || !kind(previous)
        || !item["title"].as_str().is_some_and(text)
        || !item["value_field"].as_str().is_some_and(text)
        || !item["label_field"].as_str().is_some_and(text)
    {
        return Err("unsupported_chart");
    }
    let revision = dst["revisions"][&p.target_id]
        .as_str()
        .filter(|s| text(s))
        .ok_or("missing_version")?
        .to_string();
    if !src["revisions"][&p.widget_id].as_str().is_some_and(text) {
        return Err("missing_version");
    }
    let (s, t) = (&src["model"], &dst["model"]);
    if src["page"]["global_filters"] != dst["page"]["global_filters"] {
        return Err("filter_conflict");
    }
    if src["metric_tree"] != dst["metric_tree"]
        || src["page"]["metric_tree"] != dst["page"]["metric_tree"]
        || s["data_date"] != t["data_date"]
        || ["metric_id", "metric", "caliber"]
            .iter()
            .any(|k| item[*k] != previous[*k])
    {
        return Err("metric_conflict");
    }
    let query = &item["query"];
    let view = query["view"].as_str().ok_or("unknown_query")?;
    if query.as_object().is_none_or(|o| {
        o.keys().any(|k| {
            !matches!(
                k.as_str(),
                "view"
                    | "columns"
                    | "dimensions"
                    | "measures"
                    | "filter_bindings"
                    | "ignore_filters"
                    | "sort"
                    | "limit"
                    | "filters"
            )
        })
    }) || serde_json::to_vec(query).map_or(true, |q| q.len() > 8192)
    {
        return Err("unknown_query");
    }
    if let Some(measures) = query["measures"].as_array() {
        for measure in measures {
            if !matches!(
                measure["op"].as_str().unwrap_or("sum"),
                "sum" | "min" | "max" | "avg" | "count" | "count_distinct"
            ) || measure.as_object().is_none_or(|o| {
                o.keys()
                    .any(|k| !matches!(k.as_str(), "op" | "column" | "alias"))
            }) {
                return Err("unknown_query");
            }
            let alias = measure["alias"].as_str().ok_or("missing_field")?;
            if one(&previous["query"]["measures"], "alias", alias).is_some_and(|old| old != measure)
            {
                return Err("metric_conflict");
            }
        }
    }
    let mut deps = Set::new();
    let mut expected = Set::new();
    dependencies(s, view, &mut Set::new(), &mut deps)?;
    dependencies(t, view, &mut Set::new(), &mut expected)?;
    if deps != expected {
        return Err("view_conflict");
    }
    for d in &deps {
        let a = columns(s, d)?;
        let b = columns(t, d)?;
        if a.keys().ne(b.keys()) {
            return Err("missing_field");
        }
        if a != b {
            return Err("type_conflict");
        }
        if one(&s["views"], "view", d) != one(&t["views"], "view", d) {
            return Err("view_conflict");
        }
    }
    let fields = columns(s, view)?;
    let inputs = variants(&src["page"], item, &fields)?;
    for k in ["columns", "dimensions"] {
        if query[k].as_array().is_some_and(|l| {
            l.iter()
                .any(|v| !v.as_str().is_some_and(|s| fields.contains_key(s)))
        }) {
            return Err("missing_field");
        }
    }
    for m in query["measures"].as_array().into_iter().flatten() {
        if m["op"] == "count" && (m["column"].is_null() || m["column"] == "*") {
            continue;
        }
        if !m["column"].as_str().is_some_and(|s| fields.contains_key(s)) {
            return Err("missing_field");
        }
    }
    let mut patch = previous.clone();
    for prop in ["type", "title", "label_field", "value_field", "query"] {
        patch[prop] = item[prop].clone();
    }
    // Preserve layout and hierarchy on the target. Never relay opaque scripts,
    // HTML, cached results or external connection definitions to a new file.
    if [
        "rows",
        "data",
        "html",
        "script",
        "actions",
        "sources",
        "connection",
    ]
    .iter()
    .any(|k| !patch[*k].is_null())
    {
        return Err("unsupported_chart");
    }
    let info = json!({"from":item["title"],"to":previous["title"],"type":item["type"],"dependencies":deps,
       "fields":fields.keys().take(40).collect::<Vec<_>>(),"metric":item["value_field"],"dimension":item["label_field"],
       "bindings":query["filter_bindings"]});
    Ok(Action {
        patch,
        revision,
        inputs,
        info,
        evidence: vec![],
    })
}

fn evidence(doc: &Value, id: &str, spec: &Value, filters: &Value) -> Check<Value> {
    let data = &one(&doc["widgets"], "id", id).ok_or("missing_chart")?["data"];
    if !data["error"].is_null() || data["applied_filters"] != *filters {
        return Err("ignored_filter");
    }
    let rows = data["rows"].as_array().ok_or("missing_results")?;
    let columns = data["columns"].as_array().ok_or("missing_field")?;
    if !columns.contains(&spec["value_field"]) || !columns.contains(&spec["label_field"]) {
        return Err("missing_field");
    }
    if rows.len() > 50
        || data["row_count"].as_u64() != Some(rows.len() as u64)
        || columns.len() > 32
    {
        return Err("incomplete_rows");
    }
    let mut sorted = Vec::new();
    let mut values = Vec::with_capacity(rows.len());
    let key = spec["value_field"].as_str().ok_or("missing_field")?;
    for r in rows {
        if r.as_object().is_none_or(|r| {
            r.len() != columns.len()
                || columns
                    .iter()
                    .any(|c| !c.as_str().is_some_and(|s| r.contains_key(s)))
        }) {
            return Err("incomplete_rows");
        }
        values.push(r[key].as_f64().ok_or("type_conflict")?);
        sorted.push(hash(r).map_err(|_| "incomplete_rows")?);
    }
    values.sort_by(f64::total_cmp);
    let total = values.into_iter().sum::<f64>();
    if !total.is_finite() {
        return Err("type_conflict");
    }
    sorted.sort();
    Ok(
        json!({"filters":filters,"rows":rows.len(),"valueSum":total,"fingerprint":hash(&json!([columns,sorted])).map_err(|_|"incomplete_rows")?}),
    )
}

struct Service<'a> {
    host: &'a Host,
    scope: &'a Scope,
    identity: &'a DataIdentity,
    studio: &'a Tool,
    open: Tool,
    check: &'a (dyn Fn() -> Result<()> + Sync),
}
impl Service<'_> {
    async fn call(&self, tool: &Tool, value: Value) -> Result<Value> {
        (self.check)()?;
        let args = value.as_object().ok_or_else(invalid)?;
        let response = self
            .host
            .execute_with_identity(self.scope, self.identity, tool, args, |_| async {
                (self.check)()
            })
            .await?;
        (self.check)()?;
        Ok(response)
    }
    async fn snapshot(&self, r: &Ref, dirty: bool) -> Result<Value> {
        let value = self
            .call(self.studio, json!({"request":r.request("GET","snapshot")}))
            .await?;
        if !r.check(&value)
            || value["dirty"] != dirty
            || value["data"]["document_id"] != r.document_id
            || value["data"]["model"]["path"] != r.path
            || value["data"]["model"]["revision"] != r.revision
        {
            return Err(invalid());
        }
        Ok(value["data"].clone())
    }
    async fn read(&self, r: &Ref, dirty: bool, filters: &Value) -> Result<Value> {
        let value = self
            .call(&self.open, json!({"path":r.path,"filters":filters}))
            .await?;
        if !r.check(&value) || value["dirty"] != dirty || value["path"] != r.path {
            return Err(invalid());
        }
        Ok(value)
    }
}

struct Preview {
    report: Value,
    actions: Vec<Action>,
}
impl Service<'_> {
    async fn prepare(&self, dst: &Ref, picks: &[Pick]) -> Result<Preview> {
        let origin = self.snapshot(dst, false).await?;
        let mut items = Vec::new();
        let mut actions = Vec::new();
        let mut budget = 24usize;
        for pick in picks {
            let mut detail = json!({"pick":pick});
            let result = async {
                let source = self
                    .snapshot(&pick.source, false)
                    .await
                    .map_err(|_| "stale")?;
                let mut action = verify_inputs(&source, &origin, pick)?;
                if action.inputs.len() > budget {
                    return Err("too_many_checks");
                }
                budget -= action.inputs.len();
                for filters in &action.inputs {
                    let value = self
                        .read(&pick.source, false, filters)
                        .await
                        .map_err(|_| "stale")?;
                    let row = evidence(&value, &pick.widget_id, &action.patch, filters)?;
                    action.evidence.push(row);
                }
                Ok(action)
            }
            .await;
            match result {
                Err(kind) => detail["issue"] = json!(kind),
                Ok(action) => {
                    detail["info"] = action.info.clone();
                    detail["checks"] = json!(action.evidence);
                    detail["revision"] = json!(action.revision);
                    detail["content"] = json!(hash(&action.patch)?);
                    actions.push(action);
                }
            }
            items.push(detail);
        }
        let proof = hash(&json!([dst, items]))?;
        Ok(Preview {
            report: json!({"destination":dst,"ready":actions.len()==picks.len(),"items":items,"proof":proof}),
            actions,
        })
    }
    async fn stage(&self, mut target: Ref, picks: &[Pick], actions: &[Action]) -> Result<Value> {
        let mut written = Vec::new();
        let mut phase = "writing";
        let outcome = async {
            for (pick, action) in picks.iter().zip(actions) {
                let mut req = target.request("PATCH", &format!("widgets/{}", pick.target_id));
                req["body"] =
                    json!({"patch":action.patch,"revision":action.revision,"replace":true});
                let next = self.call(self.studio, json!({"request":req})).await?;
                let revision = next["revision"]
                    .as_str()
                    .filter(|s| text(s))
                    .ok_or_else(invalid)?;
                if next["documentId"] != target.document_id
                    || next["dirty"] != true
                    || revision == target.revision
                {
                    return Err(invalid());
                }
                target.revision = revision.to_string();
                written.push(pick.target_id.clone());
            }
            phase = "verifying";
            let final_doc = self.snapshot(&target, true).await?;
            for (pick, action) in picks.iter().zip(actions) {
                let spec = widget(&final_doc, &pick.target_id).map_err(|_| invalid())?;
                if spec != &action.patch {
                    return Err(invalid());
                }
                for (filters, expected) in action.inputs.iter().zip(&action.evidence) {
                    let result = self.read(&target, true, filters).await?;
                    let got =
                        evidence(&result, &pick.target_id, spec, filters).map_err(|_| invalid())?;
                    if got != *expected {
                        return Err(invalid());
                    }
                }
            }
            Ok(())
        }
        .await;
        (self.check)()?;
        Ok(
            json!({"destination":target,"staged":written,"phase":if outcome.is_ok(){"verified"}else{phase},"complete":outcome.is_ok()}),
        )
    }
}

fn marker(workspace: &str, doc: &str) -> Result<String> {
    Ok(format!("bi.staging:{}", hash(&json!([workspace, doc]))?))
}
fn current(store: &rover_store::Store, key: &str) -> Result<Option<String>> {
    match store.get_meta(key) {
        Ok(v) => Ok(Some(v)),
        Err(rover_store::StoreError::NotFound) => Ok(None),
        Err(_) => Err(forbidden()),
    }
}
pub(super) fn annotate(
    store: &rover_store::Store,
    project: &str,
    result: &mut Value,
) -> Result<()> {
    if result["dirty"] == true
        && pending(
            store,
            project,
            result["documentId"].as_str().ok_or_else(invalid)?,
        )?
    {
        result["compositionPending"] = json!(true);
    }
    Ok(())
}
pub(super) fn pending(store: &rover_store::Store, workspace: &str, doc: &str) -> Result<bool> {
    Ok(current(store, &marker(workspace, doc)?)?.is_some_and(|v| !v.is_empty()))
}
pub(super) fn discarded(store: &rover_store::Store, workspace: &str, doc: &str) -> Result<()> {
    store
        .set_meta(&marker(workspace, doc)?, "")
        .map_err(|_| forbidden())
}

pub(super) struct Session<'a> {
    pub manager: &'a AgentManager,
    pub host: &'a Host,
    pub scope: &'a Scope,
    pub identity: &'a DataIdentity,
    pub studio: &'a Tool,
    pub node: &'a str,
    pub project: &'a str,
    pub check: &'a (dyn Fn() -> Result<()> + Sync),
}
impl Session<'_> {
    pub async fn execute(&self, req: &Value, mut preview: Value) -> Result<Value> {
        let (dst, body) = parse(req)?;
        let open = self
            .host
            .registry
            .lookup("bi.open")
            .filter(|v| v.ui && !v.write && v.service == "bi.engine" && v.method == "open")
            .ok_or_else(forbidden)?;
        let service = Service {
            host: self.host,
            scope: self.scope,
            identity: self.identity,
            studio: self.studio,
            open,
            check: self.check,
        };
        let proposal = service.prepare(&dst, &body.picks).await?;
        let Some(proof) = body.proof else {
            return Ok(proposal.report);
        };
        if proposal.report["ready"] != true || proposal.report["proof"] != proof {
            return Err(invalid());
        }
        preview["composition"] = proposal.report;
        if serde_json::to_vec(&preview).map_or(true, |v| v.len() > 65536) {
            return Err(invalid());
        }
        self.manager.permission_with_preview(&self.scope.thread,&self.scope.workspace,self.node,"plugin_tool",&self.studio.id,"","",
               "仅组合到目标草稿，保存另行确认 · Stage chart replacements only. Saving is separate.",
               Some(preview)).await.map_err(|_|forbidden())?;
        (self.check)()?;
        // Re-resolve the same sources *after* approval. A change while the user
        // was deciding invalidates the action rather than switching snapshots.
        let _writer = self.manager.extensions.writer(self.project)?;
        let again = service.prepare(&dst, &body.picks).await?;
        if again.report["ready"] != true || again.report["proof"] != proof {
            return Err(invalid());
        }
        let store = &self.manager.store;
        let key = marker(self.project, &dst.document_id)?;
        let previous = current(store, &key)?;
        let attempt = rand_hex(16);
        if !store
            .compare_and_set_meta(&key, previous.as_deref(), &attempt)
            .map_err(|_| forbidden())?
        {
            return Err(forbidden());
        }
        let outcome = service.stage(dst, &body.picks, &again.actions).await?;
        if outcome["complete"] == true
            && !store
                .compare_and_set_meta(&key, Some(&attempt), "")
                .map_err(|_| forbidden())?
        {
            return Err(forbidden());
        }
        Ok(outcome)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (Value, Pick) {
        let pick:Pick=serde_json::from_value(json!({"source":{"path":"other.bihx","documentId":"other","revision":"v1"},"widgetId":"revenue","targetId":"revenue"})).unwrap();
        let doc = json!({
             "model":{"relations":[{"name":"sales","kind":"BASE TABLE","columns":[{"name":"Region","type":"VARCHAR"},{"name":"Sales","type":"INTEGER"}]}],"views":[]},
             "page":{"widgets":[{"id":"revenue","title":"Sales","type":"bar","label_field":"Region","value_field":"Sales","query":{"view":"sales","columns":["Region","Sales"],"filter_bindings":{"region":"Region"}}}],"global_filters":[{"id":"region","options":["ALL","East","West"]}]},
             "revisions":{"revenue":"v3"}
        });
        (doc, pick)
    }
    #[test]
    fn requires_compatible_definitions_and_transitive_filters() {
        let (dst, p) = fixture();
        let mut src = dst.clone();
        let check = |v: &Value| verify_inputs(v, &dst, &p).err();
        assert_eq!(
            verify_inputs(&src, &dst, &p).unwrap().inputs,
            vec![
                json!({}),
                json!({"region":"East"}),
                json!({"region":"West"})
            ]
        );
        src["model"]["relations"][0]["columns"][1]["type"] = json!("VARCHAR");
        assert_eq!(check(&src), Some("type_conflict"));
        src["model"]["relations"][0]["columns"][1]["name"] = json!("Unknown");
        assert_eq!(check(&src), Some("missing_field"));
        src = dst.clone();
        src["page"]["widgets"][0]["query"]["ignore_filters"] = json!(["region"]);
        assert_eq!(check(&src), Some("ignored_filter"));
        src["page"]["widgets"][0]["query"]["sql"] = json!("unexpected");
        assert_eq!(check(&src), Some("unknown_query"));
        src = dst.clone();
        src["model"]["relations"][0]["kind"] = json!("view");
        src["model"]["views"] = json!([{"view":"sales","dependencies":["sales"]}]);
        assert_eq!(check(&src), Some("dependency_cycle"));
        src = dst.clone();
        src["metric_tree"] = json!({"target":"Net"});
        assert_eq!(check(&src), Some("metric_conflict"));
    }
    #[test]
    fn compare_every_row_not_just_sum_or_order() {
        let (dst, _) = fixture();
        let one = |rows: Value| {
            evidence(
                &json!({"widgets":[{"id":"revenue","data":{"columns":["Region","Sales"],"rows":rows,"row_count":2,"applied_filters":{}}}]}),
                "revenue",
                &dst["page"]["widgets"][0],
                &json!({}),
            )
        };
        let a = json!({"Region":"East","Sales":51});
        let b = json!({"Region":"West","Sales":37});
        let x = one(json!([a, b])).unwrap();
        assert_eq!(one(json!([b, a])).unwrap(), x);
        let y = one(json!([{"Region":"East","Sales":37},{"Region":"West","Sales":51}])).unwrap();
        assert_eq!(y["valueSum"], x["valueSum"]);
        assert_ne!(y["fingerprint"], x["fingerprint"]);
        assert_eq!(one(json!([a])), Err("incomplete_rows"));
    }
    #[test]
    fn rejects_untrusted_replacements_and_duplicate_targets() {
        let (_, p) = fixture();
        let mut r = json!({"path":"a.bihx","documentId":"a","revision":"v1","method":"GET","route":"compose","body":{"picks":[p]}});
        assert!(valid(&r).is_ok());
        r["body"]["picks"] = json!([p, p]);
        assert!(valid(&r).is_err());
        r["body"]["picks"] = json!([p]);
        r["body"]["picks"][0]["patch"] = json!({});
        assert!(valid(&r).is_err());
        r["body"] = json!({"picks":[p]});
        r["method"] = json!("POST");
        assert!(valid(&r).is_err());
        let broker = Broker::default();
        let lock = broker.writer("a").unwrap();
        assert!(broker.writer("a").is_err());
        assert!(broker.writer("b").is_ok());
        drop(lock);
        assert!(broker.writer("a").is_ok());
    }
}
