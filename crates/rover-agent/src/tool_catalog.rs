//! Context Hub inventory. Reflect registered API and prover mcp schemas,
//! including conditional tools. This is deliberately not an authorization API.
use crate::{is_host_automation_tool, mcp_server, providers, read_only_tool, sandbox_tools};
use rover_protocol::ToolCatalogEntry;
use std::collections::BTreeMap;

fn scope(name: &str) -> &'static str {
    match name {
        providers::READ_REFERENCE => "selection",
        "rover_upsert_bot" | "rover_save_memory" => "rover",
        "open_preview"
        | "create_checkpoint"
        | "rover_skill_install"
        | "rover_skill_remove"
        | "rover_mcp_install"
        | "rover_mcp_remove"
        | "read_repo_memory"
        | "spawn_worktree_worker"
        | "rover_create_schedule"
        | "rover_dispatch_worker" => "project",
        n if n.starts_with("swarm_") => "swarm",
        _ => "session",
    }
}

pub fn tool_catalog() -> Vec<ToolCatalogEntry> {
    let mut entries = BTreeMap::new();
    let mut api = sandbox_tools::api_tool_definitions(true);
    api.push(providers::selection_definition());
    let mut mcp = mcp_server::built_in_mcp_tools();
    mcp.extend(mcp_server::swarm_mcp_tool_definitions());
    for (channel, tools) in [("api", api), ("mcp", mcp)] {
        for tool in tools {
            let schema = if channel == "api" {
                &tool["function"]
            } else {
                &tool
            };
            let Some(name) = schema["name"].as_str() else {
                continue;
            };
            let row = entries
                .entry(name.to_owned())
                .or_insert_with(|| ToolCatalogEntry {
                    name: name.to_owned(),
                    description: schema["description"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                    channels: Vec::with_capacity(2),
                    allowed_in_read_only: read_only_tool(name) || name == providers::READ_REFERENCE,
                    requires_host_approval: is_host_automation_tool(name),
                    scope: scope(name).into(),
                });
            row.channels.push(channel.to_owned());
        }
    }
    entries.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn catalog_reflects_live_schemas_without_claiming_dynamic_grants() {
        let rows = tool_catalog();
        let names = |channel: &str| {
            rows.iter()
                .filter(|r| r.channels.iter().any(|c| c == channel))
                .map(|r| r.name.clone())
                .collect::<HashSet<String>>()
        };
        let mut api = sandbox_tools::api_tool_definitions(true)
            .iter()
            .map(|t| t["function"]["name"].as_str().unwrap().to_owned())
            .collect::<HashSet<_>>();
        api.insert(providers::READ_REFERENCE.to_owned());
        assert_eq!(names("api"), api);
        let mcp = mcp_server::built_in_mcp_tools()
            .into_iter()
            .chain(mcp_server::swarm_mcp_tool_definitions())
            .map(|t| t["name"].as_str().unwrap().to_owned())
            .collect::<HashSet<_>>();
        assert_eq!(names("mcp"), mcp);
        assert_eq!(rows.len(), api.union(&mcp).count());
        for r in &rows {
            assert!(!r.description.is_empty(), "{}", r.name);
            assert_eq!(
                r.channels.len(),
                r.channels.iter().collect::<HashSet<_>>().len()
            );
            assert_eq!(
                r.allowed_in_read_only,
                read_only_tool(&r.name) || r.name == providers::READ_REFERENCE
            );
            assert_eq!(r.requires_host_approval, is_host_automation_tool(&r.name));
            assert!(!r.name.starts_with("mcp__"));
        }
    }
}
