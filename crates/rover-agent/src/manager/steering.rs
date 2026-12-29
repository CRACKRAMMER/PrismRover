//! In-turn steering is an optimization of durable FIFO delivery. No external
//! effect before a claim. After an ambiguous write the row is quarantined
//! until the user explicitly reconciles it, even across daemon restart.
use super::AgentManager;
use rover_protocol::{Thread, EVENT_DESK_CHANGED};
use rover_store::{queue::SteerResult, QueuedPromptItem};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

#[derive(Default)]
pub(super) struct Routes(Mutex<HashMap<String, (i32, mpsc::Sender<Request>)>>);

pub(crate) struct Port {
    manager: Arc<AgentManager>,
    thread: String,
    turn: i32,
    deployment: Value,
    requests: mpsc::Receiver<Request>,
}
struct Request {
    id: String,
    subject: String,
    queued: Option<(i64,i64)>,
    reply: oneshot::Sender<&'static str>,
    expires: Instant,
}
pub(crate) struct Attempt {
    manager: Arc<AgentManager>,
    thread: String,
    turn: i32,
    claim: QueuedPromptItem,
    reply: Option<oneshot::Sender<&'static str>>,
}

impl Drop for Port {
    fn drop(&mut self) {
        if let Ok(mut routes) = self.manager.steering.0.lock() {
            if routes
                .get(&self.thread)
                .is_some_and(|(turn, _)| *turn == self.turn)
            {
                routes.remove(&self.thread);
            }
        }
    }
}

impl AgentManager {
    pub(super) fn open_steering(self: &Arc<Self>, th: &Thread, turn: i32) -> Option<Port> {
        if !th.role_id.is_empty() || self.turn_is_read_only(&th.id) || th.turn_count != turn {
            return None;
        }
        let deployment = self.queue_snapshot(th, "local").ok()?;
        let (sender, requests) = mpsc::channel(1);
        self.steering
            .0
            .lock()
            .ok()?
            .insert(th.id.clone(), (turn, sender));
        Some(Port {
            manager: self.clone(),
            thread: th.id.clone(),
            turn,
            deployment,
            requests,
        })
    }

    /// Requests are not direct prompts. The actor receives only a queue item
    /// identity and reads the frozen, locally authorized payload at dispatch.
    pub async fn try_steer(
        &self,
        thread: &str,
        turn: i32,
        id: &str,
        subject: &str,
        queued: Option<(i64,i64)>,
    ) -> &'static str {
        if id.is_empty() || turn < 1 || self.waiting_for_input(thread) {
            return "queued";
        }
        let route = self.steering.0.lock().ok().and_then(|routes| {
            routes
                .get(thread)
                .filter(|(t, _)| *t == turn)
                .map(|(_, sender)| sender.clone())
        });
        let Some(sender) = route else {
            return "queued";
        };
        let (reply, receive) = oneshot::channel();
        let request = Request {
            id: id.into(),
            subject: subject.into(),
            queued,
            reply,
            expires: Instant::now() + Duration::from_millis(900),
        };
        if sender.try_send(request).is_err() {
            return "queued";
        }
        match tokio::time::timeout(Duration::from_secs(5), receive).await {
            Ok(Ok(result)) => result,
            _ => "pending",
        }
    }

    fn waiting_for_input(&self, thread: &str) -> bool {
        self.list_pending_questions()
            .iter()
            .any(|q| q.thread_id == thread)
            || !self
                .store
                .list_permissions(thread, "pending")
                .is_ok_and(|rows| rows.is_empty())
    }
}

impl Port {
    pub(crate) async fn next(&mut self) -> Option<Attempt> {
        while let Some(request) = self.requests.recv().await {
            if let Some(item) = self.claim(&request) {
                let mut attempt = Attempt {
                    manager: self.manager.clone(),
                    thread: self.thread.clone(),
                    turn: self.turn,
                    claim: item,
                    reply: Some(request.reply),
                };
                let safe = self
                    .manager
                    .store
                    .get_thread(&self.thread)
                    .ok()
                    .is_some_and(|th| {
                        let Some(target) = attempt.claim.target_snapshot.as_ref() else {
                            return false;
                        };
                        th.turn_count == self.turn
                            && th.status == "working"
                            && self.manager.check_queued_receiver(&th, target).is_ok()
                            && self
                                .manager
                                .queue_snapshot(&th, "local")
                                .is_ok_and(|pin| pin == self.deployment)
                            && !self.manager.turn_is_read_only(&self.thread)
                            && self
                                .manager
                                .interrupting
                                .lock()
                                .is_ok_and(|busy| !busy.contains(&self.thread))
                    });
                if !safe {
                    attempt.finish(SteerResult::Blocked);
                    continue;
                }
                if self.manager.waiting_for_input(&self.thread) || Instant::now() >= request.expires
                {
                    attempt.finish(SteerResult::Unsupported);
                    continue;
                }
                attempt.notify();
                return Some(attempt);
            }
            let _ = request.reply.send("queued");
        }
        None
    }
    fn claim(&self, request: &Request) -> Option<QueuedPromptItem> {
        if Instant::now() >= request.expires || request.reply.is_closed() {
            return None;
        }
        let state = self
            .manager
            .store
            .load_thread_aggregate(&self.thread)
            .ok()?;
        let head = state.queue.first()?;
        let payload = head.prompt.as_ref()?;
        let target = head.target_snapshot.as_ref()?;
        let selected = match request.queued {
            Some((version, revision)) => version == state.version && revision == head.revision,
            None => head.revision == 1 && payload["_steer"] == self.turn,
        };
        if head.id != request.id
            || !selected
            || head.sending
            || head.state != "queued"
            || target["subject"] != request.subject
            || payload["threadId"] != self.thread
            || payload["text"] != head.text
            || !matches!(
                payload.get("mode").and_then(Value::as_str),
                None | Some("execute")
            )
            || payload.get("grillMe").is_some_and(|v| v != false)
            || payload
                .get("attachments")
                .is_some_and(|v| !v.as_array().is_some_and(Vec::is_empty))
            || payload.get("context").is_some_and(|v| !v.is_null())
            || head.text.starts_with(['/', '!'])
            || head.text.contains("[[ref:")
            || head.text.len() > 32 * 1024
        {
            return None;
        }
        self.manager.store.claim_steer(&self.thread, state.version, head).ok()
    }
}

impl Attempt {
    fn notify(&self) {
        self.manager
            .bus
            .publish_ephemeral(EVENT_DESK_CHANGED, &json!({}));
    }
    pub(crate) fn params(&self, thread_id: &str, turn_id: &str) -> Value {
        json!({"threadId":thread_id,"expectedTurnId":turn_id,
            "clientUserMessageId":rover_store::queue::request_id(&self.thread,&self.claim),
            "input":[{"type":"text","text":self.claim.text}]})
    }
    pub(crate) fn response(mut self, frame: &Value, expected: &str) {
        let result = if frame.get("error").is_none()
            && frame.pointer("/result/turnId").and_then(Value::as_str) == Some(expected)
        {
            SteerResult::Delivered { turn: self.turn }
        } else if frame.get("result").is_none()
            && frame.pointer("/error/code").and_then(Value::as_i64) == Some(-32601)
        {
            SteerResult::Unsupported
        } else {
            SteerResult::Uncertain
        };
        self.finish(result);
    }
    fn finish(&mut self, result: SteerResult) {
        let Some(reply) = self.reply.take() else {
            return;
        };
        let outcome = match result {
            SteerResult::Delivered { .. } => "steered",
            SteerResult::Unsupported => "queued",
            _ => "review",
        };
        let ok = self
            .manager
            .bus
            .settle_steer(&self.thread, &self.claim, result)
            .is_ok();
        if !ok {
            // The write may have reached the child. Do not release the row as
            // queued if materializing the accepted event fails.
            let _ =
                self.manager
                    .bus
                    .settle_steer(&self.thread, &self.claim, SteerResult::Uncertain);
        }
        self.notify();
        let _ = reply.send(if ok { outcome } else { "review" });
    }
}
impl Drop for Attempt {
    fn drop(&mut self) {
        self.finish(SteerResult::Uncertain);
    }
}
