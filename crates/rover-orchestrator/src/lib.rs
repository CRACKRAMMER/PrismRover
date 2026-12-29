//! High-level multi-agent orchestration for PrismRover v2:
//! - `Needs you` cross-thread triage aggregator
//! - Parallel Racing + Auto Judge across isolated worktrees
//! - Unified Session DAG (Checkpoints + Forks + Sub-Workers)
//! - Desk Schedules (100% upgrade-engine compatible) & Event-Driven Automations
//! - GitHub / GitLab / Linear local CLI Connectors

pub mod automations;
pub mod connectors;
pub mod dag;
pub mod needs_you;
pub mod racing;
pub mod swarm;
pub mod workflows;
mod trigger_binding;
pub use trigger_binding::{bind_trigger,resolve_trigger_target_thread};

pub use automations::{
    cron_matches_now, DeskEditRequest, DeskSchedule, DeskState, OrchestratorDesk,
};
pub use rover_store::decider;
pub use connectors::{
    create_pull_request, fetch_ci_failure_logs, fetch_external_issues, fetch_pr_review_comments,
    fetch_pr_status, reply_pr_comment, CreatePrOptions, PrCheckItem, PrReviewComment,
    PrStatusSnapshot,
};
pub use dag::{build_session_dag, DagNode, SessionDag};
pub use needs_you::aggregate_needs_you;
pub use racing::{RacingContestant, RacingOrchestrator, StartRacingOptions};
pub use swarm::{
    extract_mentions, resolve_wakeup_targets, swarm_mcp_tool_definitions, validate_member_name,
    AddSwarmMemberInput, CreateSwarmCoordinatorInput, CreateSwarmInput, CreateSwarmMemberInput,
    SwarmCoordinator, SwarmMergeMemberResult, SwarmSnapshot, UpsertSwarmTaskInput,
    DEFAULT_SWARM_MAX_TOKENS, DEFAULT_SWARM_MAX_TURNS,
};
