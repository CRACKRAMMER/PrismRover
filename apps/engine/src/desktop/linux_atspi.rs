//! Linux Background A11y backend (AT-SPI2 over D-Bus).
//! Never synthesizes input on the global seat or steals window focus.
//! Pins the unique D-Bus name and object path for each session, with field-level sensitive checks.

use crate::{field, sensitive_field_label};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use zbus::{
    blocking::{connection::Builder, Connection, Proxy},
    zvariant::OwnedObjectPath,
};

type Node = (String, OwnedObjectPath);
const ACCESS: &str = "org.a11y.atspi.Accessible";
const SHOWING: u32 = 1 << 25;
const VISIBLE: u32 = 1 << 30;
const ENABLED: u32 = (1 << 8) | (1 << 24);
const EDITABLE: u32 = 1 << 7;
const MAX_VISITED_NODES: usize = 2000;

fn bus() -> Result<Connection> {
    let session = Connection::session()?;
    let address: String = Proxy::new(&session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus")?
        .call("GetAddress", &())?;
    Ok(Builder::address(address.as_str())?
        .method_timeout(Duration::from_millis(900))
        .build()?)
}

pub fn available() -> bool {
    bus().is_ok()
}

fn proxy<'a>(conn: &'a Connection, n: &'a Node, iface: &'static str) -> Result<Proxy<'a>> {
    Ok(Proxy::new(conn, n.0.as_str(), n.1.as_str(), iface)?)
}

fn children(p: &Proxy) -> Result<Vec<Node>> {
    Ok(p.call("GetChildren", &())?)
}

fn flags(p: &Proxy) -> Result<u32> {
    let states: Vec<u32> = p.call("GetState", &())?;
    Ok(*states.first().context("missing state")?)
}

fn visible(state: u32) -> bool {
    state & (VISIBLE | SHOWING) == VISIBLE | SHOWING
}

fn title(p: &Proxy) -> Result<String> {
    Ok(p.get_property("Name")?)
}

fn windows_on(c: &Connection) -> Result<Vec<(String, Node, String)>> {
    let root = Proxy::new(
        c,
        "org.a11y.atspi.Registry",
        "/org/a11y/atspi/accessible/root",
        ACCESS,
    )?;
    let mut out = vec![];
    let start = Instant::now();
    for app in children(&root)?.into_iter().take(120) {
        if start.elapsed().as_secs() > 4 {
            break;
        }
        let Ok(nodes) = proxy(c, &app, ACCESS).and_then(|p| children(&p)) else {
            continue;
        };
        for node in nodes.into_iter().take(40) {
            if !node.0.starts_with(':') {
                continue;
            }
            let Ok(p) = proxy(c, &node, ACCESS) else {
                continue;
            };
            if !visible(flags(&p).unwrap_or(0)) {
                continue;
            }
            let label = title(&p).unwrap_or_default();
            if label.trim().is_empty()
                || sensitive_field_label(&label)
                || super::safety::is_blocked_password_manager(&label)
                || label.to_lowercase().contains("prismrover")
            {
                continue;
            }
            let id = serde_json::to_string(&(&node, &label))?;
            out.push((id, node.clone(), label));
        }
    }
    Ok(out)
}

pub fn windows() -> Result<Value> {
    let c = bus()?;
    let items: Vec<_> = windows_on(&c)?
        .into_iter()
        .map(|(id, _, label)| json!({ "id": id, "label": label, "mode": "background" }))
        .collect();
    Ok(json!({ "items": items }))
}

pub struct Window {
    conn: Connection,
    root: Node,
    label: String,
}

impl Window {
    pub fn open(id: &str) -> Result<Self> {
        let conn = bus()?;
        let (_, root, label) = windows_on(&conn)?
            .into_iter()
            .find(|(key, _, _)| key == id)
            .context("window no longer available")?;
        Ok(Self { conn, root, label })
    }

    fn snapshot(&self, action: Option<&Value>) -> Result<Value> {
        let root = proxy(&self.conn, &self.root, ACCESS)?;
        let current_title = title(&root)?;
        ensure!(
            visible(flags(&root)?)
                && !sensitive_field_label(&current_title)
                && !super::safety::is_blocked_password_manager(&current_title),
            "Window changed, hidden, or protected. Start a new session"
        );
        let mut queue = vec![self.root.clone()];
        let mut items = vec![];
        let mut lines = vec![];
        let mut selected = None;
        let mut sensitive_found = false;
        let start = Instant::now();
        let mut visited = 0;

        while let Some(n) = queue.pop() {
            visited += 1;
            if visited > MAX_VISITED_NODES || start.elapsed().as_secs() >= 6 {
                break;
            }
            if n.0 != self.root.0 {
                continue;
            }
            let Ok(p) = proxy(&self.conn, &n, ACCESS) else {
                continue;
            };
            let Ok(state) = flags(&p) else { continue };
            if !visible(state) {
                continue;
            }
            let role: String = p.call("GetRoleName", &()).unwrap_or_default();
            let label = title(&p).unwrap_or_default();
            let is_sensitive = role.eq_ignore_ascii_case("password text")
                || sensitive_field_label(&role)
                || sensitive_field_label(&label);
            if is_sensitive {
                sensitive_found = true;
                lines.push(format!("{role} · [REDACTED]"));
                continue;
            }
            if !label.is_empty() {
                lines.push(format!(
                    "{} · {}",
                    role,
                    label.chars().take(120).collect::<String>()
                ));
            }
            if state & ENABLED != 0 && items.len() < 200 {
                let fill = state & EDITABLE != 0
                    && matches!(
                        role.as_str(),
                        "text" | "entry" | "edit bar" | "combo box" | "spin button"
                    );
                let click = matches!(
                    role.as_str(),
                    "push button"
                        | "button"
                        | "check box"
                        | "radio button"
                        | "toggle button"
                        | "link"
                        | "menu item"
                        | "page tab"
                        | "list item"
                        | "tree item"
                );
                if click || fill {
                    let id = serde_json::to_string(&(&n.1, &role, &label))?;
                    if action.is_some_and(|a| a["target"] == id) {
                        selected = Some((n.clone(), fill, role.clone(), label.clone()));
                    }
                    items.push(json!({
                        "id": id,
                        "label": if label.is_empty() { role } else { label },
                        "fill": fill
                    }));
                }
            }
            if let Ok(mut nodes) = children(&p) {
                nodes.reverse();
                queue.extend(nodes);
            }
        }

        if let Some(a) = action {
            if sensitive_found {
                return Ok(json!({ "sensitive": true }));
            }
            let (n, fill, role, label) =
                selected.context("Control unavailable. Refresh first")?;
            let p = proxy(&self.conn, &n, ACCESS)?;
            ensure!(
                visible(flags(&p)?)
                    && flags(&p)? & ENABLED != 0
                    && title(&p)? == label
                    && p.call::<_, _, String>("GetRoleName", &())? == role
                    && visible(flags(&root)?),
                "window changed"
            );
            let ok: bool = match field(a, "op")? {
                "click" if !fill => {
                    proxy(&self.conn, &n, "org.a11y.atspi.Action")?.call("DoAction", &(0i32,))?
                }
                "fill" if fill => proxy(&self.conn, &n, "org.a11y.atspi.EditableText")?
                    .call("SetTextContents", &(field(a, "text")?,))?,
                _ => bail!("unsupported control operation"),
            };
            ensure!(ok, "application declined operation");
        }

        Ok(json!({
            "items": items,
            "text": lines.join("\n").chars().take(8000).collect::<String>(),
            "title": if current_title.is_empty() { &self.label } else { &current_title },
            "mode": "background",
            "sensitive": sensitive_found,
        }))
    }

    pub fn perform(&self, op: &str, a: &Value) -> Result<Value> {
        if op == "scroll" {
            bail!("Scroll requires Isolated Virtual Display mode")
        }
        if matches!(op, "fill" | "click") {
            let v = self.snapshot(Some(a))?;
            if v["sensitive"] == true {
                return Ok(v);
            }
            std::thread::sleep(Duration::from_millis(100));
            return self.snapshot(None).or_else(|_| {
                Ok(json!({
                    "text": "Action accepted. Window closed or changed.",
                    "items": [],
                    "mode": "background"
                }))
            });
        }
        self.snapshot(None)
    }
}
