//! Delegation passes only self-contained snapshots or a relative path in the
//! recipient's checkout. An attachment is never a grant to the parent's tools.
use super::*;
use rover_protocol::ContextAttachment;

fn unavailable() -> AgentError {
    AgentError::InvalidParams(
        "Use attached text, a supported image or a relative path in the recipient's workspace."
            .into(),
    )
}

impl AgentManager {
    pub fn validate_relay_attachments(
        provider: &str,
        text: &str,
        files: &[ContextAttachment],
    ) -> AgentResult<()> {
        if text.trim().is_empty()
            || text.len() > 256_000
            || files.len() > 64
            || text.contains("[[to:")
        {
            return Err(unavailable());
        }
        let mut rest = text;
        let mut ids = std::collections::HashSet::new();
        let mut bytes = 0usize;
        for att in files {
            let id = att.ref_id.as_str();
            if id.is_empty()
                || id.len() > 128
                || !id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                || !ids.insert(id)
                || att.label.is_empty()
                || att.label.len() > 512
                || att.label.chars().any(char::is_control)
            {
                return Err(unavailable());
            }
            let (_, tail) = rest.split_once("[[ref:").ok_or_else(unavailable)?;
            rest = tail
                .strip_prefix(id)
                .and_then(|s| s.strip_prefix("]]"))
                .ok_or_else(unavailable)?;
            bytes = bytes
                .saturating_add(att.content.len())
                .saturating_add(att.snippet.len());
            if bytes > 1_750_000 {
                return Err(unavailable());
            }
            let mut expected = ContextAttachment {
                kind: att.kind.clone(),
                ref_id: id.into(),
                label: att.label.clone(),
                ..Default::default()
            };
            match att.kind.as_str() {
                "external"
                    if !att.snippet.is_empty()
                        && att.snippet.len() <= 256 * 1024
                        && !att.snippet.contains('\0') =>
                {
                    expected.snippet.clone_from(&att.snippet);
                }
                "image" => {
                    super::references::validate_image(att, provider)?;
                    expected.content.clone_from(&att.content);
                    expected.mime.clone_from(&att.mime);
                }
                "file"
                    if !att.path.is_empty()
                        && att.path.len() <= 4096
                        && !att.path.contains([':', '\\'])
                        && !att.path.chars().any(char::is_control)
                        && att
                            .path
                            .trim_end_matches('/')
                            .split('/')
                            .all(|part| !matches!(part, "" | "." | "..")) =>
                {
                    expected.path.clone_from(&att.path);
                }
                _ => return Err(unavailable()),
            }
            if *att != expected {
                return Err(unavailable());
            }
        }
        if rest.contains("[[ref:") {
            return Err(unavailable());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwarding_is_one_to_one_ordered_and_cannot_carry_a_grant() {
        let first = ContextAttachment {
            kind: "external".into(),
            ref_id: "a".into(),
            label: "notes".into(),
            snippet: "Keep literal [[ref:b]]".into(),
            ..Default::default()
        };
        let second = ContextAttachment {
            kind: "file".into(),
            ref_id: "b".into(),
            label: "lib".into(),
            path: "src/lib.rs".into(),
            ..Default::default()
        };
        let check = |s: &str, a: ContextAttachment, b: ContextAttachment| {
            AgentManager::validate_relay_attachments("api", s, &[a, b])
        };
        let msg = "[[ref:a]] and [[ref:b]]";
        assert!(check(msg, first.clone(), second.clone()).is_ok());
        assert!(check(msg, second.clone(), first.clone()).is_err());
        assert!(check(msg, first.clone(), first.clone()).is_err());
        assert!(check(
            msg,
            ContextAttachment {
                source_thread: "other".into(),
                ..first.clone()
            },
            second.clone()
        )
        .is_err());
        for path in [
            "/private",
            "../hidden",
            "C:/root",
            "safe/../outside",
            "dir\\file",
        ] {
            assert!(check(
                msg,
                first.clone(),
                ContextAttachment {
                    path: path.into(),
                    ..second.clone()
                }
            )
            .is_err());
        }
        for text in [
            "[[ref:a]]",
            "[[ref:b]][[ref:a]]",
            "[[ref:a]][[ref:b]][[ref:c]]",
            "[[to:dest]][[ref:a]][[ref:b]]",
        ] {
            assert!(check(text, first.clone(), second.clone()).is_err());
        }
        let image = ContextAttachment {
            ref_id: "image".into(),
            label: "pic.png".into(),
            kind: "image".into(),
            mime: "image/png".into(),
            content: "iVBORw0KGgoAAAANSUhEUg==".into(),
            ..Default::default()
        };
        assert!(
            AgentManager::validate_relay_attachments("opencode", "[[ref:image]]", &[image])
                .is_err()
        );
    }
}
