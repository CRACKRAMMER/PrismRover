use super::{AgentError, AgentManager, AgentResult, InlineCommentInput, PromptOptions};
use rover_git::DiffOptions;
use rover_protocol::ContextAttachment;
use std::collections::HashMap;

fn invalid(s: &str) -> AgentError {
    AgentError::InvalidParams(s.into())
}

impl AgentManager {
    /// Refresh each requested view once. Do not substitute an adjacent line,
    /// a new file revision or the currently selected thread on the client.
    pub async fn prepare_inline_review(
        &self,
        tid: &str,
        wid: &str,
        comments: Vec<InlineCommentInput>,
    ) -> AgentResult<PromptOptions> {
        let th = self.get_thread(tid)?;
        if wid.is_empty()
            || wid != th.worktree_id
            || crate::is_delegated_child(&th, &th.parent_thread_id)
        {
            return Err(invalid("review target does not match this session"));
        }
        if !(1..=30).contains(&comments.len())
            || comments.iter().any(|c| {
                !matches!(c.scope.as_str(), "base" | "staged" | "unstaged")
                    || !matches!(c.side.as_str(), "old" | "new")
                    || c.line_start <= 0
                    || c.line_end != c.line_start
                    || c.review_revision.len() != 64
                    || c.comment.trim().is_empty()
                    || c.comment.len() > 8192
                    || c.file_path.is_empty()
                    || c.file_path.len() > 4096
                    || c.file_path.contains(['\r', '\n', '\0'])
                    || c.code_snippet.len() > 32768
            })
        {
            return Err(invalid(
                "invalid review selection; select 1–30 individual lines",
            ));
        }
        let mut body =
            String::from("Please address the following inline code review comments:\n\n");
        let mut attachments = Vec::new();
        let mut views = HashMap::new();
        for c in comments {
            let key = (c.scope.clone(), c.ignore_whitespace, c.file_path.clone());
            if let std::collections::hash_map::Entry::Vacant(e) = views.entry(key.clone()) {
                let diff = self
                    .git
                    .diff(DiffOptions {
                        worktree_id: wid.to_owned(),
                        staged: c.scope == "staged",
                        path: c.file_path.clone(),
                        base_ref: if c.scope == "base" {
                            "HEAD".to_owned()
                        } else {
                            String::new()
                        },
                        ignore_whitespace: c.ignore_whitespace,
                        ..Default::default()
                    })
                    .await
                    .map_err(|_| invalid("cannot refresh file version; review the change again"))?;
                e.insert(diff);
            }
            let valid = views
                .get(&key)
                .and_then(|d| d.files.iter().find(|f| f.path == c.file_path))
                .is_some_and(|f| {
                    f.review_revision == c.review_revision
                        && !f.raw_patch.is_empty()
                        && f.hunks.iter().flat_map(|h| &h.lines).any(|l| {
                            l.content == c.code_snippet
                                && if c.side == "old" {
                                    l.old_line == c.line_start && l.kind == "del"
                                } else {
                                    l.new_line == c.line_start
                                        && matches!(l.kind.as_str(), "add" | "context")
                                }
                        })
                });
            if !valid {
                return Err(invalid(
                    "file or selection changed; review the latest diff before sending",
                ));
            }
            body.push_str(&format!(
                "- {} ({} {}, line {}): {}\n",
                c.file_path,
                c.scope,
                c.side,
                c.line_start,
                c.comment.trim()
            ));
            attachments.push(ContextAttachment {
                kind: "diff_comment".to_string(),
                label: format!("{}:{} ({})", c.file_path, c.line_start, c.side),
                path: c.file_path,
                line_start: c.line_start,
                line_end: c.line_end,
                snippet: c.code_snippet,
                content: c.comment,
                ..Default::default()
            });
        }
        Ok(PromptOptions {
            grill_me: false,
            thread_id: tid.into(),
            text: body,
            mode: "review".into(),
            trigger_provenance: "Inline Diff Review".into(),
            attachments,
        })
    }
}

/// A compacted conversation should never grow with a generated tree. Keep
/// filenames on one line and quote them as data; unknown counts are omitted.
pub(super) fn compact_changes(files: &[rover_protocol::GitFileDiff]) -> String {
    let mut summary = String::new();
    for (idx, file) in files.iter().enumerate() {
        let name: String = file.path.chars().take(180).collect();
        let mut item = format!("{name:?}");
        if !file.counts_unknown && file.status != "binary" {
            item.push_str(&format!(" (+{} -{})", file.additions, file.deletions));
        }
        if idx >= 64 || summary.len() + item.len() > 4000 {
            summary.push_str(&format!(" … ({} more files)", files.len() - idx));
            break;
        }
        if idx > 0 {
            summary.push_str(", ");
        }
        summary.push_str(&item);
    }
    summary
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::GitFileDiff;

    #[test]
    fn context_compaction_lists_names_without_patch_content_or_missing_counts() {
        let mut file: GitFileDiff = serde_json::from_value(serde_json::json!({
            "path":"file\nmore.txt","status":"added","additions":0,"deletions":0,
            "rawPatch":"private patch","countsUnknown":true,"hunks":[]
        }))
        .unwrap();
        let summary = compact_changes(&vec![file.clone(); 75]);
        assert!(summary.contains("11 more files"));
        assert!(!summary.contains(['\n', '+']) && !summary.contains("private patch"));
        file.path = "数".repeat(4000);
        file.counts_unknown = false;
        let summary = compact_changes(&vec![file; 99]);
        assert!(summary.contains("(+0 -0)") && summary.len() < 4096);
    }
}
