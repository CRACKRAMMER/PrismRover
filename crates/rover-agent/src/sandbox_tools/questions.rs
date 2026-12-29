//! Only a top-level final question fence can open a waiter. Code samples,
//! nested fences, quoted blocks and arbitrary in-line prose remain ordinary text.
use rover_protocol::{QuestionItem, QuestionOption};
use serde_json::Value;
use std::collections::HashSet;

const MAX_ITEMS: usize = 64;
const MAX_LABEL_BYTES: usize = 8192;

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}

pub(crate) fn answerable(items: &[QuestionItem]) -> bool {
    let mut ids = HashSet::new();
    !items.is_empty() && items.len() <= MAX_ITEMS
        && items.iter().all(|item| {
            let mut choices = HashSet::new();
            let mut labels = HashSet::new();
            valid_id(&item.id)
                && ids.insert(&item.id)
                && !item.prompt.trim().is_empty()
                && item.prompt.len() <= 32_768
                && item.context.len() <= MAX_LABEL_BYTES
                && item.options.len() <= MAX_ITEMS
                && item.options.iter().all(|choice| {
                    valid_id(&choice.id)
                        && choices.insert(&choice.id)
                        && !choice.label.trim().is_empty()
                        && choice.label.len() <= MAX_LABEL_BYTES
                        && choice.description.len() <= MAX_LABEL_BYTES
                        && labels.insert(choice.label.trim())
                })
        })
}

fn option(index: usize, value: &Value) -> Option<QuestionOption> {
    let fallback = || format!("opt_{index}");
    if let Some(label) = value.as_str() {
        return Some(QuestionOption {
            id: fallback(),
            label: label.into(),
            description: String::new(),
            recommended: index == 0,
        });
    }
    Some(QuestionOption {
        id: value
            .get("id")
            .and_then(Value::as_str)
            .map(String::from)
            .unwrap_or_else(fallback),
        label: value.get("label")?.as_str()?.into(),
        description: value
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .into(),
        recommended: value
            .get("recommended")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

fn parse(body: &str) -> Option<Vec<QuestionItem>> {
    if body.len() > 256 * 1024 {
        return None;
    }
    let root: Value = serde_json::from_str(body).ok()?;
    let items = match root.get("questions") {
        Some(many) => many.as_array()?.as_slice(),
        None => root
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_else(|| std::slice::from_ref(&root)),
    };
    if items.is_empty() || items.len() > MAX_ITEMS {
        return None;
    }
    let questions = items
        .iter()
        .enumerate()
        .map(|(idx, item)| {
            let options = match item.get("options") {
                None => vec![],
                Some(list) => list
                    .as_array()?
                    .iter()
                    .enumerate()
                    .map(|(i, v)| option(i, v))
                    .collect::<Option<Vec<_>>>()?,
            };
            Some(QuestionItem {
                id: item
                    .get("id")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .unwrap_or_else(|| format!("q_{idx}")),
                prompt: item
                    .get("prompt")
                    .or_else(|| item.get("question"))?
                    .as_str()?
                    .into(),
                context: item
                    .get("context")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .into(),
                multi_select: item
                    .get("multiSelect")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                options,
                allow_custom: item
                    .get("allowCustom")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
            })
        })
        .collect::<Option<Vec<_>>>()?;
    answerable(&questions).then_some(questions)
}

// Markdown closing delimiters use the same character, at least the opening
// length and no trailing content. Mirror the scanner in questionBlocks.logic.ts.
fn trailing_block(text: &str) -> Option<(usize, Option<&str>)> {
    type Fence = (u8, usize, Option<(usize, usize)>);
    let mut open: Option<Fence> = None;
    let mut offset = 0;
    let text = text.trim_end();
    for raw in text.split_inclusive('\n') {
        let start = offset;
        offset += raw.len();
        let line = raw.trim_start_matches(' ');
        if raw.len() - line.len() > 3 {
            continue;
        }
        let Some(marker @ (b'`' | b'~')) = line.bytes().next() else {
            continue;
        };
        let n = line.bytes().take_while(|b| *b == marker).count();
        if n < 3 {
            continue;
        }
        let info = line[n..].trim();
        if let Some((c, length, header)) = open {
            if c == marker && n >= length && info.is_empty() {
                if offset == text.len() {
                    return header.map(|(pos, body)| (pos, Some(&text[body..start])));
                }
                open = None;
            }
        } else if marker != b'`' || !info.contains('`') {
            let reserved = marker == b'`'
                && n == 3
                && matches!(
                    info,
                    "prover-question" | "prover-questions" | "grill-me-questions" | "questions"
                );
            open = Some((marker, n, reserved.then_some((start, offset))));
        }
    }
    open?.2.map(|(pos, _)| (pos, None))
}

/// On malformed input return only the offset of the reserved control suffix.
/// Do not ingest it as an answer, a plan or the next turn's history.
pub(crate) fn parse_tail(text: &str) -> (Vec<QuestionItem>, Option<usize>) {
    match trailing_block(text) {
        None => (vec![], None),
        Some((pos, body)) => match body.and_then(parse) {
            Some(questions) => (questions, None),
            None => (vec![], Some(pos)),
        },
    }
}

pub fn parse_grill_me_questions(text: &str) -> Vec<QuestionItem> {
    parse_tail(text).0
}

#[cfg(test)]
pub(crate) fn sample_question() -> Vec<QuestionItem> {
    vec![QuestionItem {
        id: "framework".into(),
        prompt: "Which framework?".into(),
        context: String::new(),
        multi_select: false,
        options: vec![],
        allow_custom: true,
    }]
}

#[cfg(test)]
mod tests {
    use super::*;

    const TICKS: &str = "\u{60}\u{60}\u{60}";

    #[test]
    fn only_complete_top_level_interviews_can_block_the_chat() {
        let body = r#"{"questions":[{"prompt":"城市？","options":["A","B"]},{"question":"Reason","allowCustom":true}]}"#;
        for kind in [
            "prover-questions",
            "prover-question",
            "questions",
            "grill-me-questions",
        ] {
            let request = format!("{TICKS}{kind}\r\n{body}\r\n{TICKS}");
            let (q, broken) = parse_tail(&format!("Intro.\r\n   {request}  "));
            assert_eq!(broken, None);
            assert_eq!(q.len(), 2);
            assert_ne!(q[0].id, q[1].id);
            assert!(q[0].options[0].recommended);
            assert_eq!(q[1].prompt, "Reason");
            for example in [
                format!("~~~md\n{request}\n~~~"),
                format!("{TICKS}\u{60}md\n{request}\n{TICKS}\u{60}"),
                format!("{request}\nAnswer follows."),
                format!("    {request}"),
                format!("Use {request}"),
            ] {
                assert_eq!(parse_tail(&example), (vec![], None));
            }
        }
    }

    #[test]
    fn never_install_ambiguous_waiters_or_accept_part_of_a_batch() {
        let intro = "确认一下\n";
        for body in [
            r#"{"prompt":"   "}"#,
            r#"{"questions":[]}"#,
            r#"[{"question":"Q"},{"ignored":true}]"#,
            r#"[{"id":"x","question":"Q"},{"id":"x","prompt":"P"}]"#,
            r#"{"prompt":"Q","options":["P","P "]}"#,
            r#"{"prompt":"Q","options":[{"id":"x","label":"A"},{"id":"x","label":"B"}]}"#,
            r#"{"prompt":"Q","options":[{}, "A"]}"#,
            "not JSON",
        ] {
            let msg = format!("{intro}{TICKS}prover-question\n{body}");
            assert_eq!(parse_tail(&msg), (vec![], Some(intro.len())));
            assert_eq!(
                parse_tail(&format!("{msg}\n{TICKS}")),
                (vec![], Some(intro.len()))
            );
        }
        let quoted = format!("{TICKS}prover-question\n{{\"prompt\":\"Print {TICKS}?\"}}\n{TICKS}");
        assert_eq!(parse_grill_me_questions(&quoted).len(), 1);
    }
}
