use super::*;

/// Tool edits are patches. The host supplies the sender, board and dependencies.
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemberTaskEdit {
    #[serde(default, alias = "id")]
    task_id: String,
    title: Option<String>,
    description: Option<String>,
    status: Option<String>,
    owner_member: Option<String>,
    result_summary: Option<String>,
}

impl SwarmCoordinator {
    pub async fn edit_member_task(
        self: &Arc<Self>,
        thread_id: &str,
        edit: MemberTaskEdit,
        claim: bool,
    ) -> Result<SwarmTaskRecord, String> {
        let (group, actor) = self
            .store
            .active_swarm_identity(thread_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "A current member is required".to_owned())?;
        let existing = if edit.task_id.trim().is_empty() {
            None
        } else {
            Some(
                self.store
                    .list_swarm_tasks(&group)
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .find(|task| task.id == edit.task_id.trim())
                    .ok_or("Task not found")?,
            )
        };
        let task = if claim {
            let mut task = existing.clone().ok_or("Select a task to claim")?;
            if !task.owner_member.is_empty() || task.status != "pending" {
                return Err("Only an unassigned pending task can be claimed".into());
            }
            task.status = "claimed".into();
            task.owner_member = actor.clone();
            task
        } else {
            let mut task = existing.clone().unwrap_or_else(|| SwarmTaskRecord {
                id: format!("st_{}", rand_hex_short(8)),
                swarm_id: group.clone(),
                status: "in_progress".into(),
                owner_member: actor.clone(),
                ..Default::default()
            });
            if let Some(title) = edit.title {
                task.title = title;
            }
            if let Some(description) = edit.description {
                task.description = description;
            }
            if let Some(status) = edit.status {
                task.status = status;
            }
            if let Some(owner) = edit.owner_member {
                task.owner_member = owner;
            }
            if let Some(summary) = edit.result_summary {
                task.result_summary = summary;
            }
            if existing.as_ref().is_some_and(|t| t.owner_member.is_empty())
                && !self.is_lead(&group, thread_id)?
            {
                return Err("Claim the task before updating it".into());
            }
            task
        };
        self.save_task(task, existing.as_ref(), Some((thread_id, &actor)))
            .await
    }

    fn is_lead(&self, group: &str, thread_id: &str) -> Result<bool, String> {
        let session = self.store.get_swarm(group).map_err(|e| e.to_string())?;
        Ok(self
            .store
            .list_swarm_members(group)
            .map_err(|e| e.to_string())?
            .iter()
            .any(|m| m.thread_id == thread_id && m.id == session.coordinator_member_id))
    }

    pub async fn upsert_task(
        self: &Arc<Self>,
        input: UpsertSwarmTaskInput,
    ) -> Result<SwarmTaskRecord, String> {
        let group = input.swarm_id.trim();
        let id = if input.id.trim().is_empty() {
            format!("st_{}", rand_hex_short(8))
        } else {
            input.id.trim().to_string()
        };
        let previous = self
            .store
            .list_swarm_tasks(group)
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|v| v.id == id);
        self.save_task(
            SwarmTaskRecord {
                id,
                swarm_id: group.into(),
                title: input.title,
                description: input.description,
                status: input.status,
                owner_member: input.owner_member,
                depends_on: input.depends_on,
                result_summary: input.result_summary,
                ..Default::default()
            },
            previous.as_ref(),
            None,
        )
        .await
    }

    async fn save_task(
        self: &Arc<Self>,
        mut task: SwarmTaskRecord,
        previous: Option<&SwarmTaskRecord>,
        sender: Option<(&str, &str)>,
    ) -> Result<SwarmTaskRecord, String> {
        let session = self
            .store
            .get_swarm(&task.swarm_id)
            .map_err(|e| e.to_string())?;
        task.status = task.status.trim().to_ascii_lowercase();
        match task.status.as_str() {
            "" => task.status = "pending".into(),
            "pending" | "claimed" | "in_progress" | "review" | "done" | "blocked" => {}
            _ => return Err("Invalid swarm task status".into()),
        };
        task.title = task.title.trim().into();
        if task.title.is_empty() {
            return Err("Task title is required".into());
        }
        task.owner_member = task.owner_member.trim().to_ascii_lowercase();
        if !task.owner_member.is_empty()
            && !self
                .store
                .list_swarm_members(&session.id)
                .map_err(|e| e.to_string())?
                .iter()
                .any(|m| m.name == task.owner_member && m.state != "killed")
        {
            return Err("Select a current swarm member".into());
        }
        let task = match sender {
            Some((thread_id, _)) => self.store.compare_member_task(thread_id, previous, task),
            None => self.store.upsert_swarm_task(task),
        }
        .map_err(|e| e.to_string())?;
        let owner = &task.owner_member;
        if !owner.is_empty()
            && previous.is_none_or(|t| t.owner_member != *owner)
            && sender.is_none_or(|(_, actor)| actor != owner)
            && session.status == "active"
            && !matches!(task.status.as_str(), "done" | "review")
        {
            // Only the chosen owner can be pinged. Task text may contain arbitrary mentions.
            let _ = self
                .post_message(
                    &session.id,
                    "system",
                    "task",
                    &format!(
                        "@{owner} assigned task [{}]: {}",
                        task.id.replace('@', "＠"),
                        task.title.replace('@', "＠")
                    ),
                    Vec::new(),
                )
                .await;
        }
        self.publish_swarm_updated(&session.id);
        Ok(task)
    }
}
