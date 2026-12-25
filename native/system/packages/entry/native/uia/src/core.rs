//! Bounded snapshots and single-use targets, independent of COM for behavior tests.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::types::*;

#[derive(Clone)]
pub(crate) struct Window {
    pub handle: String,
    pub process_id: u32,
}

pub(crate) struct ReadNode {
    pub node: UiaNode,
    pub process_id: u32,
}

pub(crate) trait Desktop {
    type Element: Clone;
    fn root(&mut self, handle: Option<&str>) -> NativeResult<(Self::Element, Window)>;
    fn read(&mut self, element: &Self::Element) -> NativeResult<ReadNode>;
    fn first_child(&mut self, element: &Self::Element) -> NativeResult<Option<Self::Element>>;
    fn next_sibling(&mut self, element: &Self::Element) -> NativeResult<Option<Self::Element>>;
    fn validate(
        &mut self,
        root: &Self::Element,
        element: &Self::Element,
        window: &Window,
        process_id: u32,
        max_depth: u32,
    ) -> NativeResult<()>;
    fn invoke(&mut self, element: &Self::Element) -> NativeResult<()>;
    fn set_value(&mut self, element: &Self::Element, value: &str) -> NativeResult<()>;
    fn toggle(&mut self, element: &Self::Element) -> NativeResult<()>;
    fn select(&mut self, element: &Self::Element) -> NativeResult<()>;
    fn expand_collapse(&mut self, element: &Self::Element, expand: bool) -> NativeResult<()>;
    fn scroll(
        &mut self,
        element: &Self::Element,
        direction: ScrollDirection,
        amount: ScrollStep,
    ) -> NativeResult<()>;
    /// Revalidates `root` as the live top-level window and applies `op` to it.
    fn window_action(&mut self, root: &Self::Element, window: &Window, op: WindowOp)
    -> NativeResult<()>;
}

/** Closed vocabulary of pattern actions dispatched through one retained snapshot. */
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Action {
    Invoke,
    SetValue(String),
    Toggle,
    Select,
    ExpandCollapse(bool),
    Scroll(ScrollDirection, ScrollStep),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ScrollStep {
    Small,
    Large,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WindowOp {
    Focus,
    Minimize,
    Maximize,
    Restore,
    Close,
}

pub(crate) fn parse_scroll_direction(value: &str) -> NativeResult<ScrollDirection> {
    match value {
        "up" => Ok(ScrollDirection::Up),
        "down" => Ok(ScrollDirection::Down),
        "left" => Ok(ScrollDirection::Left),
        "right" => Ok(ScrollDirection::Right),
        _ => Err(failure(
            "UIA_INVALID_ARGUMENT",
            "direction must be one of up, down, left, right.",
        )),
    }
}

pub(crate) fn parse_scroll_step(value: &str) -> NativeResult<ScrollStep> {
    match value {
        "small" => Ok(ScrollStep::Small),
        "large" => Ok(ScrollStep::Large),
        _ => Err(failure(
            "UIA_INVALID_ARGUMENT",
            "amount must be small or large.",
        )),
    }
}

pub(crate) fn parse_window_op(value: &str) -> NativeResult<WindowOp> {
    match value {
        "focus" => Ok(WindowOp::Focus),
        "minimize" => Ok(WindowOp::Minimize),
        "maximize" => Ok(WindowOp::Maximize),
        "restore" => Ok(WindowOp::Restore),
        "close" => Ok(WindowOp::Close),
        _ => Err(failure(
            "UIA_INVALID_ARGUMENT",
            "op must be one of focus, minimize, maximize, restore, close.",
        )),
    }
}

#[derive(Clone)]
struct Target<E> {
    element: E,
    process_id: u32,
}

struct Snapshot<E> {
    id: String,
    created: Instant,
    root: E,
    window: Window,
    targets: HashMap<String, Target<E>>,
    max_depth: u32,
    max_text_chars: u32,
}

struct Visit<E> {
    element: E,
    parent_id: Option<String>,
    depth: u32,
    siblings: bool,
}

enum Work<E> {
    Visit(Visit<E>),
    Child {
        parent: E,
        parent_id: Option<String>,
        depth: u32,
    },
    Sibling {
        previous: E,
        parent_id: Option<String>,
        depth: u32,
    },
}

pub(crate) struct State<D: Desktop> {
    // Release retained elements before the desktop's COM apartment is torn down.
    snapshot: Option<Snapshot<D::Element>>,
    session_id: String,
    generation: u64,
    ttl: Duration,
    desktop: D,
}

pub(crate) fn validate_session(id: &str, options: &SessionOptions) -> NativeResult<()> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err(failure(
            "UIA_INVALID_ARGUMENT",
            "sessionId must be a bounded ASCII identifier.",
        ));
    }
    if options.connection_timeout_ms == 0
        || options.connection_timeout_ms > 60_000
        || options.transaction_timeout_ms == 0
        || options.transaction_timeout_ms > 60_000
        || options.snapshot_ttl_ms == 0
        || options.snapshot_ttl_ms > 600_000
    {
        return Err(failure(
            "UIA_INVALID_ARGUMENT",
            "Connection/transaction timeouts must be 1..60000 ms; snapshot TTL must be 1..600000 ms.",
        ));
    }
    Ok(())
}

pub(crate) fn validate_options(options: &SnapshotOptions) -> NativeResult<()> {
    if options.max_nodes == 0
        || options.max_nodes > 10_000
        || options.max_scan_nodes == 0
        || options.max_scan_nodes > 100_000
        || options.max_depth > 64
        || options.max_text_chars == 0
        || options.max_text_chars > 1_000_000
        || options.max_result_bytes < 256
        || options.max_result_bytes > 16_777_216
    {
        return Err(failure(
            "UIA_INVALID_ARGUMENT",
            "Snapshot limits are outside their supported ranges.",
        ));
    }
    if let Some(handle) = options.window_handle.as_deref() {
        parse_handle(handle)?;
    }
    Ok(())
}

pub(crate) fn parse_handle(handle: &str) -> NativeResult<usize> {
    let (digits, radix) = handle
        .strip_prefix("0x")
        .map_or((handle, 10), |hex| (hex, 16));
    if digits.is_empty()
        || !digits.bytes().all(|c| match radix {
            16 => c.is_ascii_hexdigit(),
            _ => c.is_ascii_digit(),
        })
    {
        return Err(failure(
            "UIA_INVALID_ARGUMENT",
            "windowHandle must be a nonzero decimal or 0x hexadecimal pointer.",
        ));
    }
    usize::from_str_radix(digits, radix)
        .ok()
        .filter(|value| *value != 0)
        .ok_or_else(|| {
            failure(
                "UIA_INVALID_ARGUMENT",
                "windowHandle is outside the native pointer range.",
            )
        })
}

fn reason(result: &mut UiaSnapshot, value: &str) {
    result.truncated = true;
    if !result.reasons.iter().any(|entry| entry == value) {
        result.reasons.push(value.to_owned());
    }
}

pub(crate) fn truncate_text(text: &mut String, max_units: u32) -> bool {
    let mut units = 0;
    for (offset, character) in text.char_indices() {
        units += character.len_utf16() as u32;
        if units > max_units {
            text.truncate(offset);
            return true;
        }
    }
    false
}

fn json_bytes<T: serde::Serialize>(value: &T) -> NativeResult<usize> {
    serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .map_err(|_| {
            failure(
                "UIA_WORKER_FAILED",
                "Unable to encode the UI Automation result.",
            )
        })
}

// Empty-array metadata plus the already measured nodes equals the complete reply size.
fn result_size(result: &UiaSnapshot, node_bytes: usize) -> NativeResult<usize> {
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Metadata<'a> {
        snapshot_id: &'a str,
        window_handle: &'a str,
        process_id: u32,
        nodes: [(); 0],
        truncated: bool,
        reasons: &'a [String],
        window_bounds: &'a UiaBounds,
        sensitive_rects: &'a [UiaBounds],
    }
    #[derive(serde::Serialize)]
    struct Envelope<'a> {
        value: Metadata<'a>,
    }
    let base = json_bytes(&Envelope {
        value: Metadata {
            snapshot_id: &result.snapshot_id,
            window_handle: &result.window_handle,
            process_id: result.process_id,
            nodes: [],
            truncated: result.truncated,
            reasons: &result.reasons,
            window_bounds: &result.window_bounds,
            sensitive_rects: &result.sensitive_rects,
        },
    })?;
    Ok(base + node_bytes + result.nodes.len().saturating_sub(1))
}

/// Window-relative password rectangle clamped to the window; `None` when nothing visible remains.
pub(crate) fn sensitive_rect(node: &UiaBounds, window: &UiaBounds) -> Option<UiaBounds> {
    let left = i64::from(node.left).max(i64::from(window.left)) - i64::from(window.left);
    let top = i64::from(node.top).max(i64::from(window.top)) - i64::from(window.top);
    let right = i64::from(node.left) + i64::from(node.width);
    let bottom = i64::from(node.top) + i64::from(node.height);
    let right = right
        .min(i64::from(window.left) + i64::from(window.width))
        - i64::from(window.left);
    let bottom = bottom
        .min(i64::from(window.top) + i64::from(window.height))
        - i64::from(window.top);
    let width = u32::try_from(right - left).ok()?;
    let height = u32::try_from(bottom - top).ok()?;
    if width == 0 || height == 0 {
        return None;
    }
    Some(UiaBounds {
        left: i32::try_from(left).ok()?,
        top: i32::try_from(top).ok()?,
        width,
        height,
    })
}

impl<D: Desktop> State<D> {
    pub fn new(desktop: D, session_id: String, ttl_ms: u32) -> Self {
        Self {
            desktop,
            session_id,
            generation: 0,
            ttl: Duration::from_millis(ttl_ms.into()),
            snapshot: None,
        }
    }

    pub fn snapshot(
        &mut self,
        options: SnapshotOptions,
        now: Instant,
    ) -> NativeResult<UiaSnapshot> {
        validate_options(&options)?;
        self.snapshot = None;
        self.generation = self.generation.checked_add(1).ok_or_else(|| {
            failure(
                "UIA_WORKER_FAILED",
                "UI Automation session generation exhausted.",
            )
        })?;
        let id = format!("{}.{}", self.session_id, self.generation);
        let (root, window) = self.desktop.root(options.window_handle.as_deref())?;
        let mut result = UiaSnapshot {
            snapshot_id: id.clone(),
            window_handle: window.handle.clone(),
            process_id: window.process_id,
            nodes: Vec::new(),
            truncated: false,
            reasons: Vec::new(),
            window_bounds: UiaBounds {
                left: 0,
                top: 0,
                width: 0,
                height: 0,
            },
            sensitive_rects: Vec::new(),
        };
        let mut stack = vec![Work::Visit(Visit {
            element: root.clone(),
            parent_id: None,
            depth: 0,
            siblings: false,
        })];
        let mut targets = HashMap::new();
        let mut node_sizes = Vec::new();
        let mut node_bytes = 0usize;
        let mut scanned = 0u32;

        while let Some(work) = stack.pop() {
            if scanned == options.max_scan_nodes {
                reason(&mut result, "max_scan_nodes");
                break;
            }
            let visit = match work {
                Work::Visit(visit) => visit,
                Work::Child {
                    parent,
                    parent_id,
                    depth,
                } => {
                    let Some(element) = self.desktop.first_child(&parent)? else {
                        continue;
                    };
                    Visit {
                        element,
                        parent_id,
                        depth,
                        siblings: true,
                    }
                }
                Work::Sibling {
                    previous,
                    parent_id,
                    depth,
                } => {
                    let Some(element) = self.desktop.next_sibling(&previous)? else {
                        continue;
                    };
                    Visit {
                        element,
                        parent_id,
                        depth,
                        siblings: true,
                    }
                }
            };
            scanned += 1;
            let mut read = self.desktop.read(&visit.element)?;
            if visit.depth == 0 {
                result.window_bounds = read.node.bounds.clone();
            }
            if read.node.password {
                // Password controls never expose a pattern state, whatever the provider cached.
                read.node.state.clear();
                if let Some(rect) = sensitive_rect(&read.node.bounds, &result.window_bounds) {
                    result.sensitive_rects.push(rect);
                }
            }
            let include = visit.depth == 0
                || !read.node.name.is_empty()
                || !read.node.automation_id.is_empty()
                || !read.node.patterns.is_empty()
                || read.node.control_type == 50020; // UIA_TextControlTypeId.
            let mut parent_id = visit.parent_id.clone();
            if include {
                if result.nodes.len() == options.max_nodes as usize {
                    reason(&mut result, "max_nodes");
                    break;
                }
                let truncated = truncate_text(&mut read.node.name, options.max_text_chars)
                    | truncate_text(&mut read.node.automation_id, options.max_text_chars)
                    | truncate_text(&mut read.node.class_name, options.max_text_chars);
                if truncated {
                    reason(&mut result, "max_text_chars");
                }
                let element_id = format!("{id}.{}", scanned);
                read.node.id = element_id.clone();
                read.node.parent_id = parent_id.clone();
                let bytes = json_bytes(&read.node)?;
                node_bytes += bytes;
                node_sizes.push(bytes);
                result.nodes.push(read.node);
                targets.insert(
                    element_id.clone(),
                    Target {
                        element: visit.element.clone(),
                        process_id: read.process_id,
                    },
                );
                parent_id = Some(element_id);
                if result_size(&result, node_bytes)? > options.max_result_bytes as usize {
                    reason(&mut result, "max_result_bytes");
                    break;
                }
            }
            if visit.siblings {
                stack.push(Work::Sibling {
                    previous: visit.element.clone(),
                    parent_id: visit.parent_id,
                    depth: visit.depth,
                });
            }
            if visit.depth == options.max_depth {
                // A reached depth cap means completeness was not inspected below this node.
                reason(&mut result, "max_depth");
            } else {
                stack.push(Work::Child {
                    parent: visit.element,
                    parent_id,
                    depth: visit.depth + 1,
                });
            }
        }

        while result_size(&result, node_bytes)? > options.max_result_bytes as usize {
            reason(&mut result, "max_result_bytes");
            let Some(node) = result.nodes.pop() else {
                return Err(failure(
                    "UIA_RESULT_LIMIT",
                    "Snapshot metadata exceeds maxResultBytes.",
                ));
            };
            node_bytes -= node_sizes.pop().unwrap_or(0);
            targets.remove(&node.id);
        }
        self.snapshot = Some(Snapshot {
            id,
            created: now,
            root,
            window,
            targets,
            max_depth: options.max_depth,
            max_text_chars: options.max_text_chars,
        });
        Ok(result)
    }

    /// Checks the retained snapshot identity without consuming it; a failed check never keeps a stale snapshot.
    fn check_retained(
        &mut self,
        snapshot_id: &str,
        element_id: Option<&str>,
        now: Instant,
    ) -> NativeResult<()> {
        let Some(snapshot) = self.snapshot.as_ref() else {
            return Err(failure(
                "UIA_STALE_SNAPSHOT",
                "Read a new UI Automation snapshot before acting.",
            ));
        };
        if now.saturating_duration_since(snapshot.created) >= self.ttl {
            self.snapshot = None;
            return Err(failure(
                "UIA_STALE_SNAPSHOT",
                "The UI Automation snapshot expired; read it again.",
            ));
        }
        if snapshot.id != snapshot_id
            || element_id.is_some_and(|id| !snapshot.targets.contains_key(id))
        {
            return Err(failure(
                "UIA_STALE_SNAPSHOT",
                "The element does not belong to the retained snapshot.",
            ));
        }
        Ok(())
    }

    /// Consumes the checked snapshot; every later failure still discards it.
    fn take_target(
        &mut self,
        element_id: Option<&str>,
    ) -> NativeResult<(Snapshot<D::Element>, Target<D::Element>)> {
        let snapshot = self
            .snapshot
            .take()
            .ok_or_else(|| failure("UIA_STALE_SNAPSHOT", "The snapshot is no longer available."))?;
        let target = match element_id {
            Some(id) => snapshot
                .targets
                .get(id)
                .cloned()
                .ok_or_else(|| failure("UIA_STALE_SNAPSHOT", "The element is no longer available."))?,
            None => Target {
                element: snapshot.root.clone(),
                process_id: snapshot.window.process_id,
            },
        };
        Ok((snapshot, target))
    }

    pub fn action(
        &mut self,
        snapshot_id: &str,
        element_id: &str,
        action: Action,
        now: Instant,
    ) -> NativeResult<()> {
        self.check_retained(snapshot_id, Some(element_id), now)?;
        if let Action::SetValue(value) = &action {
            let snapshot = self.snapshot.as_ref().ok_or_else(|| {
                failure("UIA_STALE_SNAPSHOT", "The snapshot is no longer available.")
            })?;
            if value.contains('\0')
                || value.encode_utf16().count() > snapshot.max_text_chars as usize
            {
                return Err(failure(
                    "UIA_INVALID_ARGUMENT",
                    "Value contains NUL or exceeds maxTextChars.",
                ));
            }
        }
        let (snapshot, target) = self.take_target(Some(element_id))?;
        self.desktop.validate(
            &snapshot.root,
            &target.element,
            &snapshot.window,
            target.process_id,
            snapshot.max_depth,
        )?;
        match action {
            Action::Invoke => self.desktop.invoke(&target.element),
            Action::SetValue(value) => self.desktop.set_value(&target.element, &value),
            Action::Toggle => self.desktop.toggle(&target.element),
            Action::Select => self.desktop.select(&target.element),
            Action::ExpandCollapse(expand) => {
                self.desktop.expand_collapse(&target.element, expand)
            }
            Action::Scroll(direction, amount) => {
                self.desktop.scroll(&target.element, direction, amount)
            }
        }
    }

    pub fn window_action(
        &mut self,
        snapshot_id: &str,
        op: WindowOp,
        now: Instant,
    ) -> NativeResult<()> {
        self.check_retained(snapshot_id, None, now)?;
        let (snapshot, target) = self.take_target(None)?;
        self.desktop.window_action(&target.element, &snapshot.window, op)
    }
}
