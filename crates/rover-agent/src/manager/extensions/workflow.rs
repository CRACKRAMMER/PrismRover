//! Automation has no interactive thread or remembered chat permissions.
//! The capability is frozen at publication and checked again at dispatch.
use super::*;
use rover_store::DurableWorkflowRunRecord as Run;
use sha2::{Digest, Sha256};

impl AgentManager {
    /// Do not inherit UI/agent visibility. Only the two audited verbs which
    /// opt in to workflows have an adapter in this product.
    pub fn workflow_bi_revision(&self, export: bool) -> Result<String> {
        let host = self.extension_host()?;
        let service = host
            .product()
            .services
            .iter()
            .find(|s| s.id == "bi.engine")
            .ok_or_else(forbidden)?;
        let mut stamps = Vec::new();
        for id in ["bi.open", "bi.report"]
            .into_iter()
            .take(1 + usize::from(export))
        {
            let tool = host.registry.lookup(id).ok_or_else(forbidden)?;
            if !tool.workflow
                || tool.service != "bi.engine"
                || tool.id != format!("bi.{}", tool.method)
                || (id == "bi.open" && (tool.write || tool.risk != "read"))
                || (id == "bi.report"
                    && (!tool.write
                        || tool.risk != "high"
                        || tool.permission != "bi.export.sensitive"))
            {
                return Err(forbidden());
            }
            stamps.push((tool.revision(), tool));
        }
        let bytes = serde_json::to_vec(&(&host.product().version, service, stamps))
            .map_err(|_| forbidden())?;
        Ok(hex::encode(Sha256::digest(bytes)))
    }

    /// Only callable by the host's step executor. The run, generation and
    /// previous single-use receipt all come from the journal.
    pub async fn workflow_bi(
        &self,
        run: &Run,
        expected: &str,
        selection: &Value,
        filename: Option<&str>,
    ) -> Result<Value> {
        checked_selection(selection)?;
        if selection["filters"] != json!({}) {
            return Err(invalid());
        }
        let host = self.extension_host()?;
        let wt = self
            .git
            .get_worktree(&run.worktree_id)
            .map_err(|_| forbidden())?;
        let export = filename.is_some();
        let identity = DataIdentity::project(wt.repo_id.clone());
        let thread = format!("workflow.{}.{}", run.id, run.current_step);
        let scope = Scope {
            workspace: wt.id.clone(),
            root: wt.path.clone(),
            thread: thread.clone(),
            context: None,
        };
        let check = || {
            let live = self
                .store
                .get_durable_workflow_run(&run.id)
                .map_err(|_| forbidden())?
                .ok_or_else(forbidden)?;
            self.store.clock_for_run(&run.id).map_err(|_| forbidden())?;
            if live.status != "running"
                || run.run_revision != live.run_revision
                || run.current_step != live.current_step
                || run.cancel_generation != live.cancel_generation
                || live.worktree_id != wt.id
                || live.repo_id != wt.repo_id
                || self.workflow_bi_revision(export)? != expected
                || compose::pending(
                    &self.store,
                    &wt.repo_id,
                    selection["documentId"].as_str().ok_or_else(invalid)?,
                )?
            {
                return Err(forbidden());
            }
            Ok(())
        };
        check()?;
        let _lock = export
            .then(|| self.extensions.writer(&wt.repo_id))
            .transpose()?;
        let open = host.registry.lookup("bi.open").ok_or_else(forbidden)?;
        let args = json!({"path":selection["path"],"filters":{}});
        let params = args.as_object().ok_or_else(invalid)?;
        validate_call(&open, params)?;
        let result = host
            .execute_with_identity(&scope, &identity, &open, params, |_| async { check() })
            .await?;
        if result["path"] != selection["path"]
            || result["documentId"] != selection["documentId"]
            || result["revision"] != selection["revision"]
            || result["dirty"] != false
        {
            return Err(invalid());
        }
        let mut charts = result["widgets"]
            .as_array()
            .ok_or_else(invalid)?
            .iter()
            .filter(|w| w["id"] == selection["widgetId"]);
        let chart = charts.next().ok_or_else(invalid)?;
        if charts.next().is_some() || !chart["data"]["error"].is_null() {
            return Err(invalid());
        }
        check()?;
        let Some(name) = filename else {
            return Ok(chart.clone());
        };
        let report = host.registry.lookup("bi.report").ok_or_else(forbidden)?;
        let args = json!({"path":name});
        let params = args.as_object().ok_or_else(invalid)?;
        validate_call(&report, params)?;
        let root = std::path::Path::new(&wt.path);
        if !std::fs::symlink_metadata(root.join(name))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        {
            return Err(invalid());
        }
        let scope = Scope {
            context: Some(Snapshot {
                workspace_id: wt.id.clone(),
                thread_id: thread,
                values: HashMap::from([("bi.selection".into(), selection.clone())]),
            }),
            ..scope
        };
        let step_id = self
            .store
            .list_durable_workflow_steps(&run.id)
            .map_err(|_| forbidden())?
            .into_iter()
            .find(|row| {
                row.step_index == run.current_step
                    && row.step_kind == "plugin_tool"
                    && row.status == "running"
            })
            .ok_or_else(forbidden)?
            .step_id;
        let output = host
            .execute_with_identity(&scope, &identity, &report, params, |_| async {
                check()?;
                let journal = self
                    .store
                    .list_durable_workflow_steps(&run.id)
                    .map_err(|_| forbidden())?;
                let previous = journal
                    .iter()
                    .find(|s| {
                        s.step_index + 1 == run.current_step
                            && s.step_kind == "human_signal"
                            && s.status == "completed"
                    })
                    .ok_or_else(forbidden)?;
                let receipt: Value =
                    serde_json::from_str(&previous.output_json).map_err(|_| forbidden())?;
                if receipt["approved"] != true
                    || run.last_decision_id.is_empty()
                    || receipt["decisionId"] != run.last_decision_id
                {
                    return Err(forbidden());
                }
                // Claim before handing the write to the service. The record
                // survives timeout, process death and cancelled futures.
                if receipt["actor"] == "schedule" {
                    return Err(forbidden());
                }
                self.store
                    .reserve_workflow_write(run, &step_id, name, chrono::Utc::now().timestamp())
                    .map_err(|_| forbidden())?;
                Ok(())
            })
            .await?;
        if output.get("resource").is_some_and(|v| v != name) {
            return Err(invalid());
        }
        // A path string alone is not a successful write receipt.
        let stamp = source_stamp(&wt.path, params).await?;
        check()?;
        self.store
            .settle_workflow_write(&run.id, &step_id, name, "confirmed")
            .map_err(|_| forbidden())?;
        Ok(json!({"filename":name,"stamp":stamp,"revision":selection["revision"]}))
    }
}
