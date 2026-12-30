//! Acting executors for `experimental.browser` v4 (`click`, `hover`, `drag`, `fill`, `fill_form`,
//! `select`, `check`, `press`, and `scroll`).

mod dispatch;

use std::collections::VecDeque;

use browser_pane::tools::keys::{CdpKeySpec, parse_key_chord};
use opencode_kit::browser_rpc::{Command, Outcome};
use rune::time::Instant;
use serde_json::{Value, json};

use self::dispatch::{dispatch_next_step, handle_step_response, release_saved_obj};
use crate::agent_cursor::{AgentCursorKind, preview_text};
use super::super::session::SessionAttachment;
use super::point::PointResolver;
use super::{
    ExecPhase, ResolvedRef, StepOutcome, op_fail, require_str_arg,
    resolve_agent_tab, resolve_cmd_ref, resolve_ref_str,
};
use super::super::super::host::BrowserRpcHost;

type Target = ResolvedRef;

pub(super) enum InputStep {
    ResolvePoint(Target),
    ResolvePointNoScroll(Target),
    StoreFromCenter,
    DispatchMouse { kind: &'static str, button: String, click_count: u32, modifiers: u32 },
    SendInput { method: &'static str, params: Value },
    CheckDraggable,
    SetInterceptDrags(bool),
    ExpandDragMotion,
    WaitDragData,
    ExpandFinishDrag,
    ResolveNode(Target),
    CheckEditable { bid: Target, text: String },
    SetStructured { text: String },
    FocusNode(Target),
    InsertText(String),
    DispatchKey(CdpKeySpec),
    CallSelect(Vec<String>),
    CallCheckPre { bid: Target, checked: bool },
    CallCheckPost { checked: bool },
    ReleaseObject,
    GetViewportCenter,
    DispatchWheel { dx: i64, dy: i64 },
}

pub(super) struct InputAction {
    pub kind: AgentCursorKind,
    pub label: String,
    pub detail: Option<String>,
    pub focus: bool,
}

impl InputAction {
    fn new(kind: AgentCursorKind, label: impl Into<String>, detail: Option<String>, focus: bool) -> Self {
        Self { kind, label: label.into(), detail, focus }
    }
}

fn text_detail(text: &str) -> Option<String> {
    let preview = preview_text(text);
    (!preview.is_empty()).then(|| format!("“{preview}”"))
}

pub(super) struct InputState {
    pub host_id: u64,
    steps: VecDeque<InputStep>,
    current: Option<(InputStep, u64)>,
    point: Option<PointResolver>,
    saved_pos: Option<(f64, f64)>,
    saved_from: Option<(f64, f64)>,
    saved_obj: Option<String>,
    obj_session: Option<String>,
    obj_frame: Option<String>,
    html5_drag: bool,
    intercepting_drags: bool,
    drag_data: Option<Value>,
    drag_deadline: Option<Instant>,
    /// A button this command pressed and has not released: where, and which.
    pressed: Option<(f64, f64, String)>,
    /// What the agent is doing, for the visible agent cursor overlay.
    pub action: InputAction,
    /// Latest element box resolved for this command, in page CSS pixels.
    pub target_rect: Option<[f32; 4]>,
    /// The point resolver is only re-measuring a box (drag destination) and must not move the
    /// visible agent cursor.
    pub point_measure_only: bool,
}

impl InputState {
    pub fn next_wake(&self) -> Option<Instant> {
        self.drag_deadline
    }

    pub fn ingest_drag_intercepted(&mut self, data: Value) {
        if self.intercepting_drags {
            self.drag_data = Some(data);
            self.drag_deadline = None;
        }
    }

    pub fn cancel_cleanup(&mut self, app: &mut dyn BrowserRpcHost) {
        if let Some(mut p) = self.point.take() {
            p.cancel_cleanup(app);
        }
        if let Some((_, req_id)) = self.current.take() {
            app.browser_mut().host.cancel_cdp(req_id);
        }
        if self.intercepting_drags {
            self.intercepting_drags = false;
            let _ = app.browser_mut().host.send_typed_cdp(
                self.host_id,
                "Input.setInterceptDrags",
                json!({ "enabled": false }),
                None,
            );
        }
        // A cancelled or failed press never leaves the button down (official `chromium.ts:1852-1856`).
        if let Some((x, y, button)) = self.pressed.take() {
            let _ = app.browser_mut().host.send_typed_cdp(
                self.host_id,
                "Input.dispatchMouseEvent",
                json!({ "type": "mouseReleased", "x": x.round(), "y": y.round(), "button": button, "clickCount": 1 }),
                None,
            );
        }
        release_saved_obj(app, self);
    }
}

pub(super) fn try_start(
    att: &mut SessionAttachment,
    app: &mut dyn BrowserRpcHost,
    cmd: &Command,
) -> Option<StepOutcome> {
    let res = match cmd.action_type()? {
        "click" => start_click(att, app, cmd),
        "hover" => start_hover(att, app, cmd),
        "drag" => start_drag(att, app, cmd),
        "fill" => start_fill(att, app, cmd),
        "fill_form" => start_fill_form(att, app, cmd),
        "select" => start_select(att, app, cmd),
        "check" => start_check(att, app, cmd),
        "press" => start_press(att, app, cmd),
        "scroll" => start_scroll(att, app, cmd),
        _ => return None,
    };
    Some(StepOutcome::from_res(res))
}

fn start_with_ref(
    att: &mut SessionAttachment,
    app: &mut dyn BrowserRpcHost,
    cmd: &Command,
    action: &str,
    cursor: InputAction,
    build: impl FnOnce(Target, &mut VecDeque<InputStep>) -> Result<(), Outcome>,
) -> Result<StepOutcome, Outcome> {
    let host_id = resolve_agent_tab(att, app, cmd, action)?;
    let bid = resolve_cmd_ref(att, host_id, cmd, "ref")?;
    let mut steps = VecDeque::new();
    build(bid, &mut steps)?;
    app.browser_mut().host.set_agent_driven(host_id, true);
    Ok(launch_steps(att, app, host_id, steps, cursor))
}

fn start_click(att: &mut SessionAttachment, app: &mut dyn BrowserRpcHost, cmd: &Command) -> Result<StepOutcome, Outcome> {
    let button = cmd.action.get("button").and_then(Value::as_str).unwrap_or("left").to_owned();
    let count = cmd.action.get("count").and_then(Value::as_u64).unwrap_or(1).clamp(1, 2) as u32;
    let label = match button.as_str() {
        "right" => "Right click",
        "middle" => "Middle click",
        _ if count >= 2 => "Double click",
        _ => "Click",
    };
    start_with_ref(att, app, cmd, "click", InputAction::new(AgentCursorKind::Pointer, label, None, true), |bid, steps| {
        #[cfg(target_os = "linux")]
        if button == "middle" {
            return Err(op_fail(
                "Middle-click can paste the system selection on Linux. Use fill to enter text and evaluate to read page text.",
            ));
        }
        push_click_steps(steps, bid, button, count, parse_modifiers(cmd.action.get("modifiers")));
        Ok(())
    })
}

fn start_hover(att: &mut SessionAttachment, app: &mut dyn BrowserRpcHost, cmd: &Command) -> Result<StepOutcome, Outcome> {
    start_with_ref(att, app, cmd, "hover", InputAction::new(AgentCursorKind::Pointer, "Hover", None, true), |bid, steps| {
        steps.push_back(InputStep::ResolvePoint(bid));
        steps.push_back(InputStep::DispatchMouse { kind: "mouseMoved", button: "none".into(), click_count: 0, modifiers: 0 });
        Ok(())
    })
}

fn start_drag(att: &mut SessionAttachment, app: &mut dyn BrowserRpcHost, cmd: &Command) -> Result<StepOutcome, Outcome> {
    let host_id = resolve_agent_tab(att, app, cmd, "drag")?;
    let from_bid = resolve_cmd_ref(att, host_id, cmd, "from")?;
    let to_bid = resolve_cmd_ref(att, host_id, cmd, "to")?;
    app.browser_mut().host.set_agent_driven(host_id, true);
    // Match official `chromium.ts:1812-1815`: scroll destination first, then scroll source and
    // save `from`, then re-measure destination WITHOUT scrolling so `from` stays in place.
    let steps = VecDeque::from([
        InputStep::ResolvePoint(to_bid.clone()),
        InputStep::ResolvePoint(from_bid.clone()),
        InputStep::StoreFromCenter,
        InputStep::ResolvePointNoScroll(to_bid),
        InputStep::ResolveNode(from_bid),
        InputStep::CheckDraggable,
        InputStep::ReleaseObject,
        InputStep::SetInterceptDrags(true),
        InputStep::ExpandDragMotion,
        InputStep::WaitDragData,
        InputStep::ExpandFinishDrag,
    ]);
    Ok(launch_steps(att, app, host_id, steps, InputAction::new(AgentCursorKind::Pointer, "Drag", None, true)))
}

fn start_fill(att: &mut SessionAttachment, app: &mut dyn BrowserRpcHost, cmd: &Command) -> Result<StepOutcome, Outcome> {
    let text = require_str_arg(cmd, "text", "Missing text.")?;
    let detail = text_detail(text);
    start_with_ref(att, app, cmd, "fill", InputAction::new(AgentCursorKind::Typing, "Fill", detail, true), |bid, steps| {
        push_fill_steps(steps, bid, text.to_owned());
        Ok(())
    })
}

fn start_select(att: &mut SessionAttachment, app: &mut dyn BrowserRpcHost, cmd: &Command) -> Result<StepOutcome, Outcome> {
    start_with_ref(att, app, cmd, "select", InputAction::new(AgentCursorKind::Pointer, "Select", None, true), |bid, steps| {
        let values = str_array(cmd.action.get("values"));
        if values.is_empty() {
            return Err(op_fail("browser.select requires values."));
        }
        push_select_steps(steps, bid, values);
        Ok(())
    })
}

fn start_check(att: &mut SessionAttachment, app: &mut dyn BrowserRpcHost, cmd: &Command) -> Result<StepOutcome, Outcome> {
    let checked = cmd
        .action
        .get("checked")
        .and_then(Value::as_bool)
        .ok_or_else(|| op_fail("Missing checked boolean."))?;
    let label = if checked { "Check" } else { "Uncheck" };
    start_with_ref(att, app, cmd, "check", InputAction::new(AgentCursorKind::Pointer, label, None, true), |bid, steps| {
        push_check_steps(steps, bid, checked);
        Ok(())
    })
}

fn start_fill_form(att: &mut SessionAttachment, app: &mut dyn BrowserRpcHost, cmd: &Command) -> Result<StepOutcome, Outcome> {
    let host_id = resolve_agent_tab(att, app, cmd, "fill_form")?;
    let fields = cmd
        .action
        .get("fields")
        .and_then(Value::as_array)
        .ok_or_else(|| op_fail("Missing fields."))?;
    let mut steps = VecDeque::new();
    for f in fields {
        let r = f.get("ref").and_then(Value::as_str).ok_or_else(|| op_fail("Form field missing ref."))?;
        let bid = resolve_ref_str(att, host_id, r)?;
        match f.get("type").and_then(Value::as_str) {
            Some("text") => push_fill_steps(&mut steps, bid, f.get("value").and_then(Value::as_str).unwrap_or("").to_owned()),
            Some("select") => push_select_steps(&mut steps, bid, str_array(f.get("values"))),
            Some("check") => push_check_steps(&mut steps, bid, f.get("checked").and_then(Value::as_bool).unwrap_or(false)),
            _ => return Err(op_fail("Unknown fill_form field type.")),
        }
    }
    app.browser_mut().host.set_agent_driven(host_id, true);
    let cursor = InputAction::new(AgentCursorKind::Typing, "Fill form", None, true);
    if steps.is_empty() {
        app.browser_mut().agent_cursor.note_action(host_id, cursor.kind, &cursor.label, cursor.detail.as_deref());
        let tab = att.wire_tab(app, host_id).ok_or_else(|| op_fail("Tab unavailable."))?;
        return Ok(StepOutcome::Done(Outcome::ok(serde_json::to_value(tab).unwrap_or(Value::Null), Vec::new())));
    }
    Ok(launch_steps(att, app, host_id, steps, cursor))
}

fn start_press(att: &mut SessionAttachment, app: &mut dyn BrowserRpcHost, cmd: &Command) -> Result<StepOutcome, Outcome> {
    let host_id = resolve_agent_tab(att, app, cmd, "press")?;
    let raw_key = require_str_arg(cmd, "key", "Missing key.")?;
    let spec = parse_key_chord(raw_key).map_err(op_fail)?;
    app.browser_mut().host.set_agent_driven(host_id, true);
    let cursor = InputAction::new(AgentCursorKind::Action, format!("Press {}", raw_key.trim()), None, false);
    Ok(launch_steps(att, app, host_id, VecDeque::from([InputStep::DispatchKey(spec)]), cursor))
}

fn start_scroll(att: &mut SessionAttachment, app: &mut dyn BrowserRpcHost, cmd: &Command) -> Result<StepOutcome, Outcome> {
    let host_id = resolve_agent_tab(att, app, cmd, "scroll")?;
    let dx = cmd.action.get("deltaX").and_then(Value::as_i64).unwrap_or(0).clamp(-10_000, 10_000);
    let dy = cmd.action.get("deltaY").and_then(Value::as_i64).unwrap_or(0).clamp(-10_000, 10_000);
    app.browser_mut().host.set_agent_driven(host_id, true);
    Ok(launch_steps(att, app, host_id, VecDeque::from([InputStep::GetViewportCenter, InputStep::DispatchWheel { dx, dy }]), InputAction::new(AgentCursorKind::Pointer, "Scroll", None, false)))
}

fn push_click_steps(steps: &mut VecDeque<InputStep>, bid: Target, button: String, count: u32, modifiers: u32) {
    steps.push_back(InputStep::ResolvePoint(bid));
    steps.push_back(InputStep::DispatchMouse { kind: "mouseMoved", button: "none".into(), click_count: 0, modifiers });
    for click_count in 1..=count {
        steps.push_back(InputStep::DispatchMouse { kind: "mousePressed", button: button.clone(), click_count, modifiers });
        steps.push_back(InputStep::DispatchMouse { kind: "mouseReleased", button: button.clone(), click_count, modifiers });
    }
}

fn push_fill_steps(steps: &mut VecDeque<InputStep>, bid: Target, text: String) {
    steps.push_back(InputStep::ResolvePoint(bid.clone()));
    steps.push_back(InputStep::ResolveNode(bid.clone()));
    steps.push_back(InputStep::CheckEditable { bid, text });
}

fn push_select_steps(steps: &mut VecDeque<InputStep>, bid: Target, values: Vec<String>) {
    steps.push_back(InputStep::ResolvePoint(bid.clone()));
    steps.push_back(InputStep::ResolveNode(bid));
    steps.push_back(InputStep::CallSelect(values));
    steps.push_back(InputStep::ReleaseObject);
}

fn push_check_steps(steps: &mut VecDeque<InputStep>, bid: Target, checked: bool) {
    steps.push_back(InputStep::ResolvePoint(bid.clone()));
    steps.push_back(InputStep::ResolveNode(bid.clone()));
    steps.push_back(InputStep::CallCheckPre { bid, checked });
}

fn launch_steps(
    att: &SessionAttachment,
    app: &mut dyn BrowserRpcHost,
    host_id: u64,
    steps: VecDeque<InputStep>,
    action: InputAction,
) -> StepOutcome {
    app.browser_mut()
        .agent_cursor
        .note_action(host_id, action.kind, &action.label, action.detail.as_deref());
    let mut state = InputState {
        host_id,
        steps,
        current: None,
        point: None,
        saved_pos: None,
        saved_from: None,
        saved_obj: None,
        obj_session: None,
        obj_frame: None,
        html5_drag: false,
        intercepting_drags: false,
        drag_data: None,
        drag_deadline: None,
        pressed: None,
        action,
        target_rect: None,
        point_measure_only: false,
    };
    if let Some(err) = dispatch_next_step(att, app, &mut state, Instant::now()) {
        state.cancel_cleanup(app);
        return StepOutcome::Done(err);
    }
    StepOutcome::Pending(ExecPhase::Input(state))
}

pub(super) fn step_input(att: &SessionAttachment, app: &mut dyn BrowserRpcHost, st: &mut InputState, now: Instant) -> Option<Outcome> {
    if let Some(mut resolver) = st.point.take() {
        match resolver.step(app) {
            None => {
                st.point = Some(resolver);
                return None;
            }
            Some(Ok(pt)) => {
                let (rx, ry, rw, rh) = resolver.rect();
                let rect = [rx as f32, ry as f32, rw as f32, rh as f32];
                let measure_only = st.point_measure_only;
                st.point_measure_only = false;
                st.saved_pos = Some(pt);
                if rw > 0.0 && rh > 0.0 {
                    st.target_rect = Some(rect);
                    if !measure_only {
                        app.browser_mut().agent_cursor.note_target(
                            st.host_id,
                            st.action.kind,
                            &st.action.label,
                            st.action.detail.as_deref(),
                            rect,
                            st.action.focus,
                            false,
                        );
                    }
                }
            }
            Some(Err(outcome)) => {
                st.cancel_cleanup(app);
                return Some(outcome);
            }
        }
    }
    if let Some(deadline) = st.drag_deadline {
        if st.drag_data.is_some() || now >= deadline {
            st.drag_deadline = None;
        } else {
            return None;
        }
    }
    if let Some((step, req_id)) = st.current.take() {
        let Some(resp) = app.browser_mut().host.take_cdp_response(req_id) else {
            st.current = Some((step, req_id));
            return None;
        };
        if let Err(outcome) = handle_step_response(app, st, step, resp) {
            st.cancel_cleanup(app);
            return Some(outcome);
        }
    }
    loop {
        if st.steps.is_empty() {
            st.cancel_cleanup(app);
            let Some(tab) = att.wire_tab(app, st.host_id) else {
                return Some(op_fail("Tab unavailable."));
            };
            return Some(Outcome::ok(serde_json::to_value(tab).unwrap_or(Value::Null), Vec::new()));
        }
        if let Some(err) = dispatch_next_step(att, app, st, now) {
            st.cancel_cleanup(app);
            return Some(err);
        }
        if st.current.is_some() || st.point.is_some() || st.drag_deadline.is_some() {
            return None;
        }
    }
}

fn str_array(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect())
        .unwrap_or_default()
}

fn parse_modifiers(raw: Option<&Value>) -> u32 {
    raw.and_then(Value::as_array).map_or(0, |arr| {
        arr.iter().fold(0u32, |m, item| match item.as_str() {
            Some("Alt") => m | 1,
            Some("Control") => m | 2,
            Some("Meta") => m | 4,
            Some("Shift") => m | 8,
            _ => m,
        })
    })
}
