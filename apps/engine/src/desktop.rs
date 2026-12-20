//! AT-SPI only. Never synthesize input on the global seat or switch focus.
//! Pin the unique bus name, object path and window title for each grant.
use crate::{field, sensitive};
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
fn bus() -> Result<Connection> {
    let session = Connection::session()?;
    let address: String = Proxy::new(&session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus")?
        .call("GetAddress", &())?;
    Ok(Builder::address(address.as_str())?
        .method_timeout(Duration::from_millis(900))
        .build()?)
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
    for app in children(&root)?.into_iter().take(100) {
        if start.elapsed().as_secs() > 4 {
            break;
        }
        let Ok(nodes) = proxy(c, &app, ACCESS).and_then(|p| children(&p)) else {
            continue;
        };
        for node in nodes.into_iter().take(30) {
            if !node.0.starts_with(':') {
                continue;
            }
            let p = proxy(c, &node, ACCESS)?;
            if !visible(flags(&p).unwrap_or(0)) {
                continue;
            }
            let label = title(&p).unwrap_or_default();
            if label.trim().is_empty()
                || sensitive(&label)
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
        .map(|(id, _, label)| json!({"id":id,"label":label}))
        .collect();
    Ok(json!({"items":items}))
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
        ensure!(
            title(&root)? == self.label && visible(flags(&root)?),
            "Window changed or hidden. Start a new session"
        );
        let mut queue = vec![self.root.clone()];
        let mut items = vec![];
        let mut lines = vec![];
        let mut selected = None;
        let start = Instant::now();
        let mut visited = 0;
        while let Some(n) = queue.pop() {
            visited += 1;
            ensure!(
                visited <= 500 && start.elapsed().as_secs() < 5,
                "Window too complex. Select a smaller window"
            );
            if n.0 != self.root.0 {
                continue;
            }
            let p = proxy(&self.conn, &n, ACCESS)?;
            let state = flags(&p)?;
            if !visible(state) {
                continue;
            }
            let role: String = p.call("GetRoleName", &())?;
            let label = title(&p)?;
            if sensitive(&role) || sensitive(&label) {
                return Ok(json!({"sensitive":true}));
            }
            if !label.is_empty() {
                lines.push(format!(
                    "{} · {}",
                    role,
                    label.chars().take(100).collect::<String>()
                ));
            }
            if state & ENABLED != 0 && items.len() < 100 {
                let fill =
                    state & EDITABLE != 0 && matches!(role.as_str(), "text" | "entry" | "edit bar");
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
                );
                if click || fill {
                    let id = serde_json::to_string(&(&n.1, &role, &label))?;
                    if action.is_some_and(|a| a["target"] == id) {
                        selected = Some((n.clone(), fill, role.clone(), label.clone()));
                    }
                    items.push(
                        json!({"id":id,"label":if label.is_empty(){role}else{label},"fill":fill}),
                    );
                }
            }
            let mut nodes = children(&p)?;
            nodes.reverse();
            queue.extend(nodes);
        }
        if let Some(a) = action {
            let (n, fill, role, label) = selected.context("Control unavailable. Refresh first")?;
            let p = proxy(&self.conn, &n, ACCESS)?;
            ensure!(
                visible(flags(&p)?)
                    && flags(&p)? & ENABLED != 0
                    && title(&p)? == label
                    && p.call::<_, _, String>("GetRoleName", &())? == role
                    && visible(flags(&root)?)
                    && title(&root)? == self.label,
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
        Ok(
            json!({"items":items,"text":lines.join("\n").chars().take(6000).collect::<String>(),"title":self.label}),
        )
    }
    pub fn perform(&self, op: &str, a: &Value) -> Result<Value> {
        if op == "scroll" {
            bail!("Scroll in the selected window")
        }
        if matches!(op, "fill" | "click") {
            let v = self.snapshot(Some(a))?;
            if v["sensitive"] == true {
                return Ok(v);
            }
            std::thread::sleep(Duration::from_millis(100));
            return self.snapshot(None).or_else(|_| {
                Ok(json!({"text":"Action accepted. Window closed or changed.","items":[]}))
            });
        }
        self.snapshot(None)
    }
}
