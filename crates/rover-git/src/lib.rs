//! Git worktree engine, unified/hunk/image diff & review loop, hidden per-turn
//! checkpoints, worktree-confined filesystem + watcher, `prover.yaml`
//! Verification Gates, and `.prover/memory/` Repo Memory.

pub mod checkpoint;
pub mod checkout_guard;
pub mod config;
mod confined;
pub mod delivery;
pub use confined::{open as open_regular_file, read as read_regular_file};
mod file_commit;
pub use file_commit::save_regular_file;
pub mod diff_parser;
pub mod fs;
mod git_path;
pub mod handoff_bundle;
pub mod manager;
pub mod memory;
pub mod review_tour;
mod shared;
pub mod shell;
pub mod space_cleanup;
pub mod verification;
pub mod watch_mark;
#[cfg(test)]
mod hardening_tests;

pub use checkpoint::RollbackPreview;
pub use checkout_guard::{
    describe_busy_checkout, find_busy_threads_in_checkout, CheckoutBusyThread,
};
pub use config::{
    config_dir, default_data_dir, load_daemon_config, load_project_config, prover_yaml_sha256,
    save_daemon_config, CoordConfig, DaemonConfig, PolicyConfig, TelemetryBudgetConfig,
};
pub use diff_parser::{build_hunk_patch, is_image_path, language_for_path, parse_unified_diff};
pub use fs::{FileEntry, FsReadFileResult, FsWriteFileResult};
pub use manager::{
    CommitOptions, CommitResult, CreateWorktreeOptions, CreateWorktreeResult, DiffOptions,
    EventPublisher, GitError, GitManager, GitResult, PushOptions, PushResult,
    SetupTrustRequirement,
};
pub use memory::{load_repo_memories_from_disk, match_memories_for_paths, write_repo_memory_to_disk};
pub use verification::{format_verification_failure_prompt, run_verification_gates};
