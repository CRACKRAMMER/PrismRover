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
pub mod workflows;

pub use automations::{
    cron_matches_now, DeskEditRequest, DeskSchedule, DeskState, OrchestratorDesk,
};
pub use connectors::{
    create_pull_request, fetch_external_issues, fetch_pr_review_comments, CreatePrOptions,
    PrReviewComment,
};
pub use dag::{build_session_dag, DagNode, SessionDag};
pub use needs_you::aggregate_needs_you;
pub use racing::{RacingContestant, RacingOrchestrator, StartRacingOptions};
