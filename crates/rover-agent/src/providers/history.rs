//! Prepare one outbound history. Historical summaries are context from an
//! earlier exchange, never new system instructions.
use super::ChatMessage;
use rover_store::ChatWindow;

pub struct PreparedHistory {
    pub messages: Vec<ChatMessage>,
    pub pinned: usize,
    pub omitted: bool,
}

fn message(role: &str, content: String, turn: i32) -> ChatMessage {
    ChatMessage {
        role: role.into(),
        content,
        tool_call_id: String::new(),
        tool_name: String::new(),
        turn,
    }
}

pub fn prepare(system: String, window: ChatWindow, prompt: &str, turn: i32) -> PreparedHistory {
    let mut messages = vec![message("system", system, 0)];
    if let Some(summary) = window.summary {
        messages.push(message(
            "user",
            format!(
                "[Earlier session summary for context only]\n{}",
                summary.text
            ),
            summary.turn,
        ));
    }
    let pinned = messages.len();
    let mut omitted = window.omitted;
    for group in window.entries.chunk_by(|a, b| a.turn == b.turn) {
        let complete = group.iter().any(|e| e.kind == "user_message")
            && group.iter().any(|e| e.kind == "assistant_message");
        for entry in group {
            let (role, text) = match entry.kind.as_str() {
                "user_message" if complete => ("user", entry.text.clone()),
                "assistant_message" if complete => ("assistant", entry.text.clone()),
                "handoff" => (
                    "user",
                    format!("[Earlier handoff for context only]\n{}", entry.text),
                ),
                _ => {
                    omitted = true;
                    continue;
                }
            };
            messages.push(message(role, text, entry.turn));
        }
    }
    messages.push(message("user", prompt.to_owned(), turn));
    PreparedHistory {
        messages,
        pinned,
        omitted,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_store::ForkMessage;

    #[test]
    fn keeps_only_whole_turns_without_promoting_earlier_material_to_instructions() {
        let item = |turn, kind: &str| ForkMessage {
            turn,
            kind: kind.to_owned(),
            text: format!("input {turn}"),
        };
        let window = ChatWindow {
            summary: Some(item(2, "context_compacted")),
            entries: vec![
                item(3, "assistant_message"),
                item(4, "handoff"),
                item(5, "user_message"),
                item(6, "user_message"),
                item(6, "assistant_message"),
            ],
            omitted: false,
        };
        let result = prepare("system".into(), window, "current", 7);
        assert!(result.omitted);
        assert_eq!(result.pinned, 2);
        assert_eq!(
            result
                .messages
                .iter()
                .map(|m| (&*m.role, m.turn))
                .collect::<Vec<_>>(),
            [
                ("system", 0),
                ("user", 2),
                ("user", 4),
                ("user", 6),
                ("assistant", 6),
                ("user", 7)
            ]
        );
    }
}
