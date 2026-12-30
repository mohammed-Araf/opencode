//! Visible agent cursor overlay for the embedded browser pane: a Figma-style pointer that glides
//! to elements the agent acts on, with click ripples, typing feedback, and a focus ring around the
//! target element. Purely visual: it never captures pointer input or changes the user's cursor.

use std::cell::Cell;
use std::hash::{Hash, Hasher};
use std::time::Duration;

use opencode_ui::palette::{Elevate as _, Pal};
use rune::time::Instant;
use rune::{Color, El, Shape, Spring, TextStyle, Transition, canvas, el, row, text};

use super::host::BrowserSurfaceHost;

const TTL: Duration = Duration::from_millis(2600);
const TYPING_TTL: Duration = Duration::from_millis(3000);
const RIPPLE_TTL: Duration = Duration::from_millis(460);

const LABEL: TextStyle = TextStyle::new(11.0, 530.0).lh(14.0).tracking(0.0);
const SPRING: Spring = Spring::new(0.32, 0.0);
const PREVIEW_CHARS: usize = 30;
const DISPLAY_CHARS: usize = 40;

const ARROW: f32 = 22.0;
const ARROW_TIP: f32 = 2.0;
const RIPPLE_RADIUS: f32 = 18.0;
/// Pointer arrow in its 22×22 box, tip at `(ARROW_TIP, ARROW_TIP)`.
const ARROW_POINTS: [[f32; 2]; 7] = [
    [2.0, 2.0],
    [2.0, 17.6],
    [6.6, 13.4],
    [9.8, 19.8],
    [12.7, 18.4],
    [9.5, 12.0],
    [15.7, 11.7],
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum AgentCursorKind {
    Pointer = 0,
    Typing = 1,
    Focus = 2,
    Navigate = 3,
    Action = 4,
}

#[derive(Clone, Debug)]
struct Activity {
    tab_id: u64,
    kind: AgentCursorKind,
    label: String,
    detail: Option<String>,
    /// Pointer position in page CSS pixels (the target center when `has_pointer`).
    x: f32,
    y: f32,
    has_pointer: bool,
    /// Focus ring bounds `[x, y, w, h]` in page CSS pixels.
    focus: Option<[f32; 4]>,
    ripple: bool,
    ripple_seq: u64,
    ripple_until: Instant,
    expires_at: Instant,
}

#[derive(Debug)]
pub struct AgentCursor {
    active: Option<Activity>,
    ripple_seq: u64,
    pane_size: Cell<[f32; 2]>,
}

impl Default for AgentCursor {
    fn default() -> Self {
        Self {
            active: None,
            ripple_seq: 0,
            pane_size: Cell::new([0.0; 2]),
        }
    }
}

impl AgentCursor {
    pub fn set_pane_size(&self, w: f32, h: f32) {
        self.pane_size.set([w, h]);
    }

    pub fn is_idle(&self) -> bool {
        self.active.is_none()
    }

    pub fn is_active_for(&self, tab_id: u64) -> bool {
        self.active.as_ref().is_some_and(|a| a.tab_id == tab_id)
    }

    /// Whether a pending ripple or lifetime transition is due now (read untracked before
    /// taking a tracked write in poll).
    pub fn needs_tick(&self, now: Instant) -> bool {
        self.active
            .as_ref()
            .is_some_and(|a| (a.ripple && now >= a.ripple_until) || now >= a.expires_at)
    }

    /// Applies due transitions; `true` when the cursor state changed.
    pub fn tick(&mut self, now: Instant) -> bool {
        let Some(a) = self.active.as_mut() else { return false };
        let mut changed = false;
        if a.ripple && now >= a.ripple_until {
            a.ripple = false;
            changed = true;
        }
        if now >= a.expires_at {
            self.active = None;
            changed = true;
        }
        changed
    }

    pub fn hash_state(&self, h: &mut impl Hasher) {
        match &self.active {
            None => 0u8.hash(h),
            Some(a) => {
                1u8.hash(h);
                a.tab_id.hash(h);
                (a.kind as u8).hash(h);
                a.label.hash(h);
                a.detail.hash(h);
                a.has_pointer.hash(h);
                (a.x.to_bits(), a.y.to_bits()).hash(h);
                a.focus.map(|r| r.map(f32::to_bits)).hash(h);
                (a.ripple, a.ripple_seq).hash(h);
            }
        }
    }

    /// Returns the current activity for `tab_id`, creating a neutral one when the cursor was
    /// idle or showing another tab.
    fn ensure(&mut self, tab_id: u64) -> &mut Activity {
        if !matches!(&self.active, Some(a) if a.tab_id == tab_id) {
            let now = Instant::now();
            let ripple_seq = self.ripple_seq;
            self.active = Some(Activity {
                tab_id,
                kind: AgentCursorKind::Action,
                label: "Working".to_owned(),
                detail: None,
                x: 0.0,
                y: 0.0,
                has_pointer: false,
                focus: None,
                ripple: false,
                ripple_seq,
                ripple_until: now,
                expires_at: now + TTL,
            });
        }
        let now = Instant::now();
        let ripple_seq = self.ripple_seq;
        self.active.get_or_insert_with(|| Activity {
            tab_id,
            kind: AgentCursorKind::Action,
            label: String::new(),
            detail: None,
            x: 0.0,
            y: 0.0,
            has_pointer: false,
            focus: None,
            ripple: false,
            ripple_seq,
            ripple_until: now,
            expires_at: now,
        })
    }

    /// Starts a navigation or tab-level action. Clears any stale element focus ring, keeping the
    /// pointer where it already was on this tab.
    pub fn note_nav(&mut self, tab_id: u64, kind: AgentCursorKind, label: &str, detail: Option<&str>) {
        let now = Instant::now();
        let (x, y, has_pointer, ripple, ripple_seq, ripple_until) = match &self.active {
            Some(a) if a.tab_id == tab_id => (
                a.x,
                a.y,
                a.has_pointer,
                a.ripple && now < a.ripple_until,
                a.ripple_seq,
                a.ripple_until,
            ),
            _ => (0.0, 0.0, false, false, self.ripple_seq, now),
        };
        self.active = Some(Activity {
            tab_id,
            kind,
            label: label.to_owned(),
            detail: detail.map(str::to_owned),
            x,
            y,
            has_pointer,
            focus: None,
            ripple,
            ripple_seq,
            ripple_until,
            expires_at: now + TTL,
        });
    }

    /// Starts or updates a page-level action, keeping the pointer and focus ring of the same tab.
    pub fn note_action(&mut self, tab_id: u64, kind: AgentCursorKind, label: &str, detail: Option<&str>) {
        let a = self.ensure(tab_id);
        let now = Instant::now();
        a.kind = kind;
        a.label = label.to_owned();
        a.detail = detail.map(str::to_owned);
        a.expires_at = now + if kind == AgentCursorKind::Typing { TYPING_TTL } else { TTL };
    }

    /// Points at an element box `[x, y, w, h]` (page CSS pixels) and optionally starts a click
    /// ripple and shows the focus ring.
    pub fn note_target(
        &mut self,
        tab_id: u64,
        kind: AgentCursorKind,
        label: &str,
        detail: Option<&str>,
        rect: [f32; 4],
        focus: bool,
        click: bool,
    ) {
        let now = Instant::now();
        let cx = rect[0] + rect[2] * 0.5;
        let cy = rect[1] + rect[3] * 0.5;
        let (prev_focus, prev_ripple, prev_ripple_seq, prev_ripple_until) = match &self.active {
            Some(a) if a.tab_id == tab_id => (
                a.focus,
                a.ripple && now < a.ripple_until,
                a.ripple_seq,
                a.ripple_until,
            ),
            _ => (None, false, self.ripple_seq, now),
        };
        let (ripple, ripple_seq, ripple_until) = if click {
            self.ripple_seq = self.ripple_seq.wrapping_add(1);
            (true, self.ripple_seq, now + RIPPLE_TTL)
        } else {
            (prev_ripple, prev_ripple_seq, prev_ripple_until)
        };
        self.active = Some(Activity {
            tab_id,
            kind,
            label: label.to_owned(),
            detail: detail.map(str::to_owned),
            x: cx,
            y: cy,
            has_pointer: true,
            focus: if focus { Some(rect) } else { prev_focus },
            ripple,
            ripple_seq,
            ripple_until,
            expires_at: now + if kind == AgentCursorKind::Typing { TYPING_TTL } else { TTL },
        });
    }

    /// Moves the pointer to `(x, y)` (page CSS pixels) without changing the current activity.
    pub fn note_move(&mut self, tab_id: u64, x: f32, y: f32) {
        if !x.is_finite() || !y.is_finite() {
            return;
        }
        let now = Instant::now();
        let a = self.ensure(tab_id);
        a.x = x;
        a.y = y;
        a.has_pointer = true;
        a.expires_at = now + if a.kind == AgentCursorKind::Typing { TYPING_TTL } else { TTL };
    }

    /// Starts a click ripple at `(x, y)` (page CSS pixels).
    pub fn note_click(&mut self, tab_id: u64, x: f32, y: f32, label: &str) {
        if !x.is_finite() || !y.is_finite() {
            return;
        }
        let now = Instant::now();
        self.ripple_seq = self.ripple_seq.wrapping_add(1);
        let ripple_seq = self.ripple_seq;
        let focus = match &self.active {
            Some(a) if a.tab_id == tab_id => a.focus,
            _ => None,
        };
        self.active = Some(Activity {
            tab_id,
            kind: AgentCursorKind::Pointer,
            label: label.to_owned(),
            detail: None,
            x,
            y,
            has_pointer: true,
            focus,
            ripple: true,
            ripple_seq,
            ripple_until: now + RIPPLE_TTL,
            expires_at: now + TTL,
        });
    }

    /// Shows typing feedback with a short preview of the text being entered.
    pub fn note_typing(&mut self, tab_id: u64, text: &str) {
        let now = Instant::now();
        let preview = preview_text(text);
        let a = self.ensure(tab_id);
        a.kind = AgentCursorKind::Typing;
        a.label = "Typing".to_owned();
        a.detail = (!preview.is_empty()).then(|| format!("“{preview}”"));
        a.ripple = false;
        a.expires_at = now + TYPING_TTL;
    }

    /// Shows a scroll direction at `(x, y)`.
    pub fn note_scroll(&mut self, tab_id: u64, x: f32, y: f32, dx: i64, dy: i64) {
        if !x.is_finite() || !y.is_finite() {
            return;
        }
        let now = Instant::now();
        let label = if dx == 0 && dy == 0 {
            "Scroll"
        } else if dy.abs() >= dx.abs() {
            if dy > 0 { "Scroll down" } else { "Scroll up" }
        } else if dx > 0 {
            "Scroll right"
        } else {
            "Scroll left"
        };
        let a = self.ensure(tab_id);
        a.kind = AgentCursorKind::Pointer;
        a.label = label.to_owned();
        a.detail = None;
        a.x = x;
        a.y = y;
        a.has_pointer = true;
        a.focus = None;
        a.ripple = false;
        a.expires_at = now + TTL;
    }

    /// Shows the cursor on a tab the agent brings to the front, unless an activity for that tab
    /// is already showing (so a reveal before an action never overwrites the action's label).
    pub fn note_show(&mut self, tab_id: u64) {
        if matches!(&self.active, Some(a) if a.tab_id == tab_id) {
            return;
        }
        self.note_nav(tab_id, AgentCursorKind::Focus, "Focus tab", None);
    }

    /// Translates a raw Chrome DevTools Protocol call from the legacy `browser_cdp` /
    /// `browser_evaluate` / `browser_snapshot` tools into cursor activity.
    pub fn note_cdp(&mut self, tab_id: u64, method: &str, params: &serde_json::Value) {
        let num = |key: &str| {
            params
                .get(key)
                .and_then(serde_json::Value::as_f64)
                .filter(|v| v.is_finite())
                .map(|v| v as f32)
        };
        match method {
            "Page.navigate" => {
                let url = params.get("url").and_then(serde_json::Value::as_str).unwrap_or("");
                let detail = compact_url(url);
                self.note_nav(
                    tab_id,
                    AgentCursorKind::Navigate,
                    "Navigate",
                    (!detail.is_empty()).then_some(detail.as_str()),
                );
            }
            "Page.reload" | "Page.reloadIgnoringCache" => {
                self.note_nav(tab_id, AgentCursorKind::Navigate, "Reload", None);
            }
            "Input.dispatchMouseEvent" => {
                let kind = params.get("type").and_then(serde_json::Value::as_str).unwrap_or("");
                let (x, y) = (num("x"), num("y"));
                match kind {
                    "mousePressed" => {
                        if let (Some(x), Some(y)) = (x, y) {
                            let button = params
                                .get("button")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("left");
                            let count = params
                                .get("clickCount")
                                .and_then(serde_json::Value::as_u64)
                                .unwrap_or(1);
                            let label = match button {
                                "right" => "Right click",
                                "middle" => "Middle click",
                                _ if count >= 2 => "Double click",
                                _ => "Click",
                            };
                            self.note_click(tab_id, x, y, label);
                        }
                    }
                    "mouseMoved" => {
                        if let (Some(x), Some(y)) = (x, y) {
                            self.note_move(tab_id, x, y);
                        }
                    }
                    "mouseWheel" => {
                        if let (Some(x), Some(y)) = (x, y) {
                            let dx = num("deltaX").unwrap_or(0.0).round() as i64;
                            let dy = num("deltaY").unwrap_or(0.0).round() as i64;
                            self.note_scroll(tab_id, x, y, dx, dy);
                        }
                    }
                    _ => {}
                }
            }
            "Input.insertText" => {
                let text = params.get("text").and_then(serde_json::Value::as_str).unwrap_or("");
                self.note_typing(tab_id, text);
            }
            "Input.dispatchKeyEvent" => {
                let key = params.get("key").and_then(serde_json::Value::as_str).unwrap_or("");
                if !key.is_empty() && params.get("type").and_then(serde_json::Value::as_str) == Some("keyDown") {
                    let label = format!("Press {key}");
                    self.note_action(tab_id, AgentCursorKind::Action, &label, None);
                }
            }
            "Runtime.evaluate" => {
                let expr = params.get("expression").and_then(serde_json::Value::as_str).unwrap_or("");
                let detail = preview_text(expr);
                self.note_action(
                    tab_id,
                    AgentCursorKind::Action,
                    "Evaluate JS",
                    (!detail.is_empty()).then_some(detail.as_str()),
                );
            }
            "Page.captureScreenshot" => {
                self.note_action(tab_id, AgentCursorKind::Action, "Screenshot", None);
            }
            "Accessibility.getFullAXTree" => {
                self.note_action(tab_id, AgentCursorKind::Action, "Reading page", None);
            }
            "DOM.focus" => {
                self.note_action(tab_id, AgentCursorKind::Focus, "Focus", None);
            }
            _ => {}
        }
    }
}

/// Collapses whitespace/control characters and shortens to `PREVIEW_CHARS` for typing labels.
pub fn preview_text(raw: &str) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    let mut last_space = false;
    for ch in raw.chars() {
        let c = if ch.is_whitespace() || ch.is_control() { ' ' } else { ch };
        if c == ' ' {
            if out.is_empty() || last_space {
                continue;
            }
            last_space = true;
        } else {
            last_space = false;
        }
        if count >= PREVIEW_CHARS {
            out.push('…');
            break;
        }
        out.push(c);
        count += 1;
    }
    out.trim().to_owned()
}

/// Shortens `raw` to `max` characters plus an ellipsis when longer.
pub fn truncate_chars(raw: &str, max: usize) -> String {
    let mut out = String::new();
    for (i, ch) in raw.chars().enumerate() {
        if i >= max {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// Compact display form of an address or path for cursor labels.
pub fn compact_url(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = match trimmed.split_once("://") {
        Some(("http" | "https", rest)) => rest.strip_prefix("www.").unwrap_or(rest),
        _ => trimmed,
    };
    truncate_chars(stripped.trim_end_matches('/'), 42)
}

fn arrow_shape(color: Color, scale: f32) -> Shape {
    let points: Vec<[f32; 2]> = ARROW_POINTS
        .iter()
        .map(|p| {
            [
                ARROW_TIP + (p[0] - ARROW_TIP) * scale,
                ARROW_TIP + (p[1] - ARROW_TIP) * scale,
            ]
        })
        .collect();
    Shape::new().fill(points, color)
}

/// Renders the agent cursor layer over the browser page. The layer is always present for the
/// page stack so its children can run their enter/exit transitions; it never handles pointer input.
pub fn view(s: &dyn BrowserSurfaceHost, p: &Pal, tab_id: u64) -> Option<El> {
    let cursor = &s.browser().agent_cursor;
    let layer = el()
        .key("browser-agent-cursor-layer")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .motion(SPRING)
        .transition(Transition::none())
        .a11y_hidden();
    let Some(a) = cursor.active.as_ref().filter(|a| a.tab_id == tab_id) else {
        return Some(layer);
    };
    let [pane_w, pane_h] = cursor.pane_size.get();
    let pane_w = if pane_w > 0.0 { pane_w } else { 640.0 };
    let pane_h = if pane_h > 0.0 { pane_h } else { 480.0 };
    let zoom = s.zoom().max(0.01);
    let (px, py) = if a.has_pointer {
        (a.x / zoom, a.y / zoom)
    } else {
        (pane_w * 0.5, 36.0_f32.min(pane_h * 0.25).max(18.0))
    };

    let mut layer = layer;
    if let Some(rect) = a.focus.filter(|r| r[2] > 0.0 && r[3] > 0.0) {
        let [rx, ry, rw, rh] = rect.map(|v| v / zoom);
        layer = layer.child(
            el()
                .key("browser-agent-focus")
                .absolute(rx, ry)
                .size(rw, rh)
                .motion(SPRING)
                .radius(4.0)
                .fill(p.accent.alpha(0.10))
                .border(2.0, p.accent)
                .transition(Transition::opacity())
                .a11y_hidden(),
        );
    }
    if a.ripple {
        layer = layer.child(
            el()
                .key(format!("browser-agent-ripple-{}", a.ripple_seq))
                .absolute(px - RIPPLE_RADIUS, py - RIPPLE_RADIUS)
                .size(RIPPLE_RADIUS * 2.0, RIPPLE_RADIUS * 2.0)
                .radius(RIPPLE_RADIUS)
                .fill(p.accent.alpha(0.12))
                .border(2.0, p.accent)
                .transition(Transition::asymmetric(
                    Transition::scale(0.25).combined(Transition::opacity()).allow_small_scale(),
                    Transition::scale(1.85).combined(Transition::opacity()),
                ))
                .a11y_hidden(),
        );
    }
    layer = layer.child(
        el()
            .key("browser-agent-pointer")
            .absolute(px - ARROW_TIP, py - ARROW_TIP)
            .size(ARROW, ARROW)
            .motion(SPRING)
            .transition(Transition::scale(0.92))
            .a11y_hidden()
            .child(
                canvas(arrow_shape(Color::WHITE, 1.0))
                    .key("browser-agent-arrow-outline")
                    .absolute(0.0, 0.0)
                    .size(ARROW, ARROW)
                    .transition(Transition::none()),
            )
            .child(
                canvas(arrow_shape(p.accent, 0.86))
                    .key("browser-agent-arrow")
                    .absolute(0.0, 0.0)
                    .size(ARROW, ARROW)
                    .transition(Transition::none()),
            ),
    );
    let mut label_text = a.label.clone();
    if let Some(d) = a.detail.as_deref().filter(|d| !d.is_empty()) {
        label_text.push(' ');
        label_text.push_str(d);
    }
    let label_text = truncate_chars(&label_text, DISPLAY_CHARS);
    let lx = (px + 14.0).min((pane_w - 252.0).max(4.0)).max(4.0);
    let ly = (py + 16.0).min((pane_h - 26.0).max(4.0)).max(4.0);
    layer = layer.child(
        el()
            .key("browser-agent-label")
            .absolute(lx, ly)
            .motion(SPRING)
            .transition(Transition::opacity())
            .a11y_hidden()
            .child(
                row()
                    .px(6.0)
                    .py(2.5)
                    .radius(5.0)
                    .fill(p.accent)
                    .elevate(p.raised)
                    .child(text(label_text).font(LABEL).color(p.on_fill)),
            ),
    );
    Some(layer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_click_glides_with_focus_ring_and_expiring_ripple() {
        let mut cursor = AgentCursor::default();
        assert!(cursor.is_idle());
        cursor.note_action(11, AgentCursorKind::Pointer, "Click", None);
        cursor.note_target(11, AgentCursorKind::Pointer, "Click", None, [20.0, 30.0, 100.0, 40.0], true, false);
        let a = cursor.active.as_ref().expect("cursor active");
        assert!(cursor.is_active_for(11));
        assert!(!cursor.is_active_for(12));
        assert!(a.has_pointer);
        assert_eq!((a.x, a.y), (70.0, 50.0));
        assert_eq!(a.focus, Some([20.0, 30.0, 100.0, 40.0]));
        assert!(!a.ripple);

        cursor.note_click(11, 70.0, 50.0, "Click");
        assert!(cursor.active.as_ref().expect("cursor active").ripple);
        let first_ripple = cursor.active.as_ref().expect("cursor active").ripple_seq;
        let now = Instant::now();
        assert!(cursor.needs_tick(now + RIPPLE_TTL + Duration::from_millis(10)));
        assert!(cursor.tick(now + RIPPLE_TTL + Duration::from_millis(10)));
        assert!(!cursor.active.as_ref().expect("cursor active").ripple);
        assert!(cursor.tick(now + TTL + Duration::from_millis(10)));
        assert!(cursor.is_idle());

        cursor.note_click(11, 70.0, 50.0, "Click");
        let second_ripple = cursor.active.as_ref().expect("cursor active").ripple_seq;
        assert_ne!(first_ripple, second_ripple);
    }

    #[test]
    fn typing_shows_short_text_preview_and_navigation_clears_focus() {
        let mut cursor = AgentCursor::default();
        cursor.note_target(4, AgentCursorKind::Typing, "Fill", None, [0.0, 0.0, 80.0, 20.0], true, false);
        cursor.note_typing(4, "  hello\nworld  ");
        let a = cursor.active.as_ref().expect("cursor active");
        assert_eq!(a.kind, AgentCursorKind::Typing);
        assert_eq!(a.label, "Typing");
        assert_eq!(a.detail.as_deref(), Some("“hello world”"));
        assert!(a.focus.is_some());

        cursor.note_nav(4, AgentCursorKind::Navigate, "Navigate", Some("example.com"));
        let a = cursor.active.as_ref().expect("cursor active");
        assert_eq!(a.kind, AgentCursorKind::Navigate);
        assert_eq!(a.label, "Navigate");
        assert_eq!(a.detail.as_deref(), Some("example.com"));
        assert_eq!(a.focus, None);
        assert_eq!((a.x, a.y), (40.0, 10.0), "navigation keeps the tab's pointer position");
    }

    #[test]
    fn url_and_text_helpers_stay_compact() {
        assert_eq!(compact_url("https://www.example.com/a/b/?q=1"), "example.com/a/b/?q=1");
        assert_eq!(compact_url("about:blank"), "about:blank");
        let long = "x".repeat(60);
        let preview = preview_text(&long);
        assert!(preview.ends_with('…'));
        assert_eq!(preview.chars().count(), PREVIEW_CHARS + 1);
        assert_eq!(truncate_chars(&long, 10).chars().count(), 11);
    }
}
