//! Cross-thread `Needs you` triage aggregator (permissions, `!grill-me`
//! questions, 429 quota blocks, failed Verification Gates).

use rover_agent::AgentManager;
use rover_protocol::NeedsYouItem;

pub fn aggregate_needs_you(agent: &AgentManager) -> Vec<NeedsYouItem> {
    agent.collect_needs_you()
}
