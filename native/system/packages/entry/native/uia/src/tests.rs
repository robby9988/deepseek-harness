use std::cell::RefCell;
use std::rc::Rc;
use std::time::{Duration, Instant};

use crate::core::{
    Action, Desktop, ReadNode, ScrollDirection, ScrollStep, State, Window, WindowOp,
    parse_scroll_direction, parse_scroll_step, parse_window_op, parse_handle, sensitive_rect,
    truncate_text, validate_options, validate_session,
};
use crate::types::*;

#[derive(Clone)]
struct Record {
    node: UiaNode,
    parent: Option<usize>,
}

#[derive(Default)]
struct Environment {
    records: Vec<Record>,
    reads: Vec<usize>,
    child_queries: Vec<usize>,
    sibling_queries: Vec<usize>,
    validations: Vec<usize>,
    invokes: Vec<usize>,
    values: Vec<(usize, String)>,
    toggles: Vec<usize>,
    selects: Vec<usize>,
    expands: Vec<(usize, bool)>,
    scrolls: Vec<(usize, ScrollDirection, ScrollStep)>,
    window_ops: Vec<WindowOp>,
    root_failure: bool,
    validation_failure: bool,
    action_failure: bool,
    window_failure: bool,
}

struct FakeDesktop(Rc<RefCell<Environment>>);

impl Desktop for FakeDesktop {
    type Element = usize;

    fn root(&mut self, _handle: Option<&str>) -> NativeResult<(usize, Window)> {
        if self.0.borrow().root_failure {
            return Err(failure("UIA_ELEMENT_UNAVAILABLE", "Fixture window closed."));
        }
        Ok((
            0,
            Window {
                handle: "0x123".to_owned(),
                process_id: 42,
            },
        ))
    }

    fn read(&mut self, element: &usize) -> NativeResult<ReadNode> {
        let mut environment = self.0.borrow_mut();
        environment.reads.push(*element);
        Ok(ReadNode {
            node: environment.records[*element].node.clone(),
            process_id: 42,
        })
    }

    fn first_child(&mut self, element: &usize) -> NativeResult<Option<usize>> {
        let mut environment = self.0.borrow_mut();
        environment.child_queries.push(*element);
        Ok(environment
            .records
            .iter()
            .position(|record| record.parent == Some(*element)))
    }

    fn next_sibling(&mut self, element: &usize) -> NativeResult<Option<usize>> {
        let mut environment = self.0.borrow_mut();
        environment.sibling_queries.push(*element);
        let parent = environment.records[*element].parent;
        Ok(environment
            .records
            .iter()
            .enumerate()
            .skip(*element + 1)
            .find_map(|(index, record)| (record.parent == parent).then_some(index)))
    }

    fn validate(
        &mut self,
        root: &usize,
        element: &usize,
        window: &Window,
        process_id: u32,
        _depth: u32,
    ) -> NativeResult<()> {
        assert_eq!(*root, 0);
        assert_eq!(window.handle, "0x123");
        assert_eq!(window.process_id, 42);
        assert_eq!(process_id, 42);
        let mut environment = self.0.borrow_mut();
        environment.validations.push(*element);
        if environment.validation_failure {
            return Err(failure(
                "UIA_ELEMENT_UNAVAILABLE",
                "Fixture element moved outside its window.",
            ));
        }
        Ok(())
    }

    fn invoke(&mut self, element: &usize) -> NativeResult<()> {
        let mut environment = self.0.borrow_mut();
        environment.invokes.push(*element);
        if environment.action_failure {
            return Err(failure(
                "UIA_OPERATION_FAILED",
                "Fixture provider failed after dispatch.",
            ));
        }
        Ok(())
    }

    fn set_value(&mut self, element: &usize, value: &str) -> NativeResult<()> {
        let mut environment = self.0.borrow_mut();
        environment.values.push((*element, value.to_owned()));
        if environment.action_failure {
            return Err(failure(
                "UIA_OPERATION_FAILED",
                "Fixture provider failed after dispatch.",
            ));
        }
        Ok(())
    }

    fn toggle(&mut self, element: &usize) -> NativeResult<()> {
        let mut environment = self.0.borrow_mut();
        environment.toggles.push(*element);
        if environment.action_failure {
            return Err(failure(
                "UIA_OPERATION_FAILED",
                "Fixture provider failed after dispatch.",
            ));
        }
        Ok(())
    }

    fn select(&mut self, element: &usize) -> NativeResult<()> {
        let mut environment = self.0.borrow_mut();
        environment.selects.push(*element);
        if environment.action_failure {
            return Err(failure(
                "UIA_OPERATION_FAILED",
                "Fixture provider failed after dispatch.",
            ));
        }
        Ok(())
    }

    fn expand_collapse(&mut self, element: &usize, expand: bool) -> NativeResult<()> {
        let mut environment = self.0.borrow_mut();
        environment.expands.push((*element, expand));
        if environment.action_failure {
            return Err(failure(
                "UIA_OPERATION_FAILED",
                "Fixture provider failed after dispatch.",
            ));
        }
        Ok(())
    }

    fn scroll(
        &mut self,
        element: &usize,
        direction: ScrollDirection,
        amount: ScrollStep,
    ) -> NativeResult<()> {
        let mut environment = self.0.borrow_mut();
        environment.scrolls.push((*element, direction, amount));
        if environment.action_failure {
            return Err(failure(
                "UIA_OPERATION_FAILED",
                "Fixture provider failed after dispatch.",
            ));
        }
        Ok(())
    }

    fn window_action(&mut self, root: &usize, window: &Window, op: WindowOp) -> NativeResult<()> {
        assert_eq!(*root, 0);
        assert_eq!(window.handle, "0x123");
        let mut environment = self.0.borrow_mut();
        environment.window_ops.push(op);
        if environment.window_failure {
            return Err(failure(
                "UIA_OPERATION_FAILED",
                "Fixture window refused the operation.",
            ));
        }
        Ok(())
    }
}

fn record(name: &str, parent: Option<usize>, patterns: &[&str]) -> Record {
    Record {
        parent,
        node: UiaNode {
            id: String::new(),
            parent_id: None,
            name: name.to_owned(),
            automation_id: String::new(),
            class_name: "Fixture".to_owned(),
            control_type: 50033,
            enabled: true,
            offscreen: false,
            password: false,
            bounds: UiaBounds {
                left: -10,
                top: 1,
                width: 120,
                height: 25,
            },
            patterns: patterns
                .iter()
                .map(|pattern| (*pattern).to_owned())
                .collect(),
            state: String::new(),
        },
    }
}

fn fixture(records: Vec<Record>) -> (State<FakeDesktop>, Rc<RefCell<Environment>>) {
    let environment = Rc::new(RefCell::new(Environment {
        records,
        ..Environment::default()
    }));
    let state = State::new(
        FakeDesktop(Rc::clone(&environment)),
        "session-a".to_owned(),
        1_000,
    );
    (state, environment)
}

fn two_controls() -> (State<FakeDesktop>, Rc<RefCell<Environment>>) {
    fixture(vec![
        record("Window", None, &[]),
        record("Run", Some(0), &["invoke"]),
        record("Input", Some(0), &["value"]),
    ])
}

fn options() -> SnapshotOptions {
    SnapshotOptions {
        window_handle: Some("0x123".to_owned()),
        max_nodes: 100,
        max_scan_nodes: 1_000,
        max_depth: 8,
        max_text_chars: 1_000,
        max_result_bytes: 100_000,
    }
}

fn code<T>(result: NativeResult<T>) -> String {
    match result {
        Ok(_) => panic!("Expected failure"),
        Err(error) => error.code,
    }
}

#[test]
fn invalid_limits_and_pointer_inputs_are_rejected() {
    assert_eq!(parse_handle("0x10").unwrap(), 16);
    assert_eq!(parse_handle("16").unwrap(), 16);
    assert_eq!(parse_handle(&usize::MAX.to_string()).unwrap(), usize::MAX);
    for invalid in [
        "",
        "0",
        "0x0",
        "-1",
        "+1",
        "0X10",
        "1.5",
        " 16",
        "0xZZ",
        "18446744073709551616",
    ] {
        assert_eq!(code(parse_handle(invalid)), "UIA_INVALID_ARGUMENT");
    }
    let session = SessionOptions {
        connection_timeout_ms: 1,
        transaction_timeout_ms: 60_000,
        snapshot_ttl_ms: 600_000,
    };
    assert!(validate_session("session-A_1", &session).is_ok());
    assert_eq!(
        code(validate_session("invalid.owner", &session)),
        "UIA_INVALID_ARGUMENT"
    );
    assert_eq!(code(validate_session("", &session)), "UIA_INVALID_ARGUMENT");
    assert_eq!(
        code(validate_session(
            "session",
            &SessionOptions {
                snapshot_ttl_ms: 600_001,
                ..session
            }
        )),
        "UIA_INVALID_ARGUMENT"
    );
    for invalid in [
        SnapshotOptions {
            max_nodes: 0,
            ..options()
        },
        SnapshotOptions {
            max_nodes: 10_001,
            ..options()
        },
        SnapshotOptions {
            max_scan_nodes: 100_001,
            ..options()
        },
        SnapshotOptions {
            max_depth: 65,
            ..options()
        },
        SnapshotOptions {
            max_text_chars: 1_000_001,
            ..options()
        },
        SnapshotOptions {
            max_result_bytes: 255,
            ..options()
        },
        SnapshotOptions {
            max_result_bytes: 16_777_217,
            ..options()
        },
    ] {
        assert_eq!(code(validate_options(&invalid)), "UIA_INVALID_ARGUMENT");
    }
    assert!(
        validate_options(&SnapshotOptions {
            max_result_bytes: 256,
            max_depth: 0,
            ..options()
        })
        .is_ok()
    );
}

#[test]
fn utf16_limits_preserve_whole_codepoints() {
    let mut text = "a😀界z".to_owned();
    assert!(truncate_text(&mut text, 2));
    assert_eq!(text, "a");
    let mut text = "a😀界z".to_owned();
    assert!(truncate_text(&mut text, 3));
    assert_eq!(text, "a😀");
    let mut text = "a😀".to_owned();
    assert!(!truncate_text(&mut text, 3));
    assert_eq!(text.encode_utf16().count(), 3);
}

#[test]
fn sparse_tree_preserves_nearest_included_parent_and_order() {
    let mut text = record("", Some(0), &[]);
    text.node.control_type = 50020;
    let (mut state, environment) = fixture(vec![
        record("Window", None, &[]),
        record("", Some(0), &[]),
        record("Run", Some(1), &["invoke"]),
        text,
        record("", Some(0), &[]),
        record("", Some(0), &["value"]),
    ]);
    let snapshot = state.snapshot(options(), Instant::now()).unwrap();
    assert_eq!(snapshot.nodes.len(), 4);
    let root = &snapshot.nodes[0];
    assert_eq!(root.parent_id, None);
    assert!(
        snapshot.nodes[1..]
            .iter()
            .all(|node| node.parent_id.as_deref() == Some(root.id.as_str()))
    );
    assert_eq!(snapshot.nodes[1].name, "Run");
    assert_eq!(snapshot.nodes[2].control_type, 50020);
    assert_eq!(snapshot.nodes[3].patterns, ["value"]);
    assert_eq!(environment.borrow().reads, [0, 1, 2, 3, 4, 5]);
    assert!(!snapshot.truncated);
}

#[test]
fn node_limit_only_retains_returned_targets() {
    let (mut state, _) = two_controls();
    let now = Instant::now();
    let snapshot = state
        .snapshot(
            SnapshotOptions {
                max_nodes: 2,
                ..options()
            },
            now,
        )
        .unwrap();
    assert_eq!(snapshot.nodes.len(), 2);
    assert_eq!(snapshot.reasons, ["max_nodes"]);
    assert_eq!(
        code(state.action(
            &snapshot.snapshot_id,
            &format!("{}.3", snapshot.snapshot_id),
            Action::Invoke,
            now
        )),
        "UIA_STALE_SNAPSHOT"
    );
    assert!(
        state
            .action(&snapshot.snapshot_id, &snapshot.nodes[1].id, Action::Invoke, now)
            .is_ok()
    );
}

#[test]
fn scan_limit_does_not_prefetch_another_element() {
    let (mut state, environment) = fixture(vec![
        record("Window", None, &[]),
        record("", Some(0), &[]),
        record("Run", Some(1), &["invoke"]),
    ]);
    let snapshot = state
        .snapshot(
            SnapshotOptions {
                max_scan_nodes: 2,
                ..options()
            },
            Instant::now(),
        )
        .unwrap();
    assert_eq!(snapshot.nodes.len(), 1);
    assert_eq!(snapshot.reasons, ["max_scan_nodes"]);
    let environment = environment.borrow();
    assert_eq!(environment.reads, [0, 1]);
    assert_eq!(environment.child_queries, [0]);
    assert!(environment.sibling_queries.is_empty());
}

#[test]
fn depth_zero_never_fetches_a_child() {
    let (mut state, environment) = two_controls();
    let snapshot = state
        .snapshot(
            SnapshotOptions {
                max_depth: 0,
                ..options()
            },
            Instant::now(),
        )
        .unwrap();
    assert_eq!(snapshot.nodes.len(), 1);
    assert_eq!(snapshot.reasons, ["max_depth"]);
    assert!(environment.borrow().child_queries.is_empty());
}

#[test]
fn returned_text_and_serialized_envelope_respect_both_budgets() {
    for max_bytes in [256, 384, 512, 768, 1024, 2048, 4096] {
        let mut root = record("Window😀界".repeat(10).as_str(), None, &[]);
        root.node.automation_id = "emoji😀id".to_owned();
        let (mut state, _) = fixture(vec![
            root,
            record("Run😀界".repeat(20).as_str(), Some(0), &["invoke"]),
        ]);
        let snapshot = state
            .snapshot(
                SnapshotOptions {
                    max_text_chars: 11,
                    max_result_bytes: max_bytes,
                    ..options()
                },
                Instant::now(),
            )
            .unwrap();
        assert!(
            snapshot
                .reasons
                .iter()
                .any(|reason| reason == "max_text_chars")
        );
        for node in &snapshot.nodes {
            assert!(node.name.encode_utf16().count() <= 11);
            assert!(node.automation_id.encode_utf16().count() <= 11);
            if let Some(parent) = &node.parent_id {
                assert!(
                    snapshot
                        .nodes
                        .iter()
                        .any(|candidate| candidate.id == *parent)
                );
            }
        }
        let reply: SnapshotReply = Ok(snapshot).into();
        assert!(serde_json::to_vec(&reply).unwrap().len() <= max_bytes as usize);
    }
}

#[test]
fn oversized_root_can_return_a_bounded_empty_snapshot() {
    let (mut state, _) = fixture(vec![record(&"大".repeat(1000), None, &[])]);
    let snapshot = state
        .snapshot(
            SnapshotOptions {
                max_result_bytes: 256,
                ..options()
            },
            Instant::now(),
        )
        .unwrap();
    assert!(snapshot.nodes.is_empty());
    assert_eq!(snapshot.reasons, ["max_result_bytes"]);
    assert!(
        serde_json::to_vec(&SnapshotReply::from(Ok(snapshot)))
            .unwrap()
            .len()
            <= 256
    );
}

#[test]
fn successful_action_consumes_snapshot_and_never_rebinds_the_id() {
    let (mut state, environment) = two_controls();
    let now = Instant::now();
    let snapshot = state.snapshot(options(), now).unwrap();
    let element = &snapshot.nodes[1].id;
    state
        .action(&snapshot.snapshot_id, element, Action::Invoke, now)
        .unwrap();
    assert_eq!(
        code(state.action(&snapshot.snapshot_id, element, Action::Invoke, now)),
        "UIA_STALE_SNAPSHOT"
    );
    assert_eq!(environment.borrow().validations, [1]);
    assert_eq!(environment.borrow().invokes, [1]);
    let replacement = state.snapshot(options(), now).unwrap();
    assert_ne!(snapshot.snapshot_id, replacement.snapshot_id);
    assert_ne!(element, &replacement.nodes[1].id);
    assert_eq!(
        code(state.action(&snapshot.snapshot_id, element, Action::Invoke, now)),
        "UIA_STALE_SNAPSHOT"
    );
    state
        .action(
            &replacement.snapshot_id,
            &replacement.nodes[1].id,
            Action::Invoke,
            now,
        )
        .unwrap();
}

#[test]
fn revalidation_failure_consumes_snapshot_without_dispatch() {
    let (mut state, environment) = two_controls();
    let now = Instant::now();
    let snapshot = state.snapshot(options(), now).unwrap();
    environment.borrow_mut().validation_failure = true;
    assert_eq!(
        code(state.action(&snapshot.snapshot_id, &snapshot.nodes[1].id, Action::Invoke, now)),
        "UIA_ELEMENT_UNAVAILABLE"
    );
    assert_eq!(
        code(state.action(&snapshot.snapshot_id, &snapshot.nodes[1].id, Action::Invoke, now)),
        "UIA_STALE_SNAPSHOT"
    );
    assert!(environment.borrow().invokes.is_empty());
}

#[test]
fn action_failure_is_not_automatically_retried() {
    let (mut state, environment) = two_controls();
    let now = Instant::now();
    let snapshot = state.snapshot(options(), now).unwrap();
    environment.borrow_mut().action_failure = true;
    assert_eq!(
        code(state.action(
            &snapshot.snapshot_id,
            &snapshot.nodes[2].id,
            Action::SetValue("updated".to_owned()),
            now
        )),
        "UIA_OPERATION_FAILED"
    );
    assert_eq!(
        code(state.action(
            &snapshot.snapshot_id,
            &snapshot.nodes[2].id,
            Action::SetValue("updated".to_owned()),
            now
        )),
        "UIA_STALE_SNAPSHOT"
    );
    assert_eq!(environment.borrow().values, [(2, "updated".to_owned())]);
}

#[test]
fn wrong_owner_and_invalid_input_do_not_consume_valid_snapshot() {
    let (mut state, environment) = two_controls();
    let now = Instant::now();
    let snapshot = state
        .snapshot(
            SnapshotOptions {
                max_text_chars: 3,
                ..options()
            },
            now,
        )
        .unwrap();
    let element = &snapshot.nodes[2].id;
    assert_eq!(
        code(state.action("other-session.1", element, Action::SetValue("ok".to_owned()), now)),
        "UIA_STALE_SNAPSHOT"
    );
    assert_eq!(
        code(state.action(&snapshot.snapshot_id, "other-session.1.3", Action::SetValue("ok".to_owned()), now)),
        "UIA_STALE_SNAPSHOT"
    );
    assert_eq!(
        code(state.action(&snapshot.snapshot_id, element, Action::SetValue("a\0".to_owned()), now)),
        "UIA_INVALID_ARGUMENT"
    );
    assert_eq!(
        code(state.action(&snapshot.snapshot_id, element, Action::SetValue("😀😀".to_owned()), now)),
        "UIA_INVALID_ARGUMENT"
    );
    state
        .action(&snapshot.snapshot_id, element, Action::SetValue("a😀".to_owned()), now)
        .unwrap();
    assert_eq!(environment.borrow().values, [(2, "a😀".to_owned())]);
}

#[test]
fn expiration_uses_monotonic_time_without_waiting() {
    let (mut state, environment) = two_controls();
    let now = Instant::now();
    let snapshot = state.snapshot(options(), now).unwrap();
    assert_eq!(
        code(state.action(
            &snapshot.snapshot_id,
            &snapshot.nodes[1].id,
            Action::Invoke,
            now + Duration::from_millis(1000)
        )),
        "UIA_STALE_SNAPSHOT"
    );
    assert!(environment.borrow().validations.is_empty());
}

#[test]
fn a_failed_new_capture_invalidates_the_old_snapshot() {
    let (mut state, environment) = two_controls();
    let now = Instant::now();
    let snapshot = state.snapshot(options(), now).unwrap();
    environment.borrow_mut().root_failure = true;
    assert_eq!(
        code(state.snapshot(options(), now)),
        "UIA_ELEMENT_UNAVAILABLE"
    );
    assert_eq!(
        code(state.action(&snapshot.snapshot_id, &snapshot.nodes[1].id, Action::Invoke, now)),
        "UIA_STALE_SNAPSHOT"
    );
    assert!(environment.borrow().invokes.is_empty());
}

#[test]
fn replies_expose_machine_codes_in_exclusive_fields() {
    let failed: SnapshotReply = Err(failure("UIA_TIMEOUT", "Provider timeout.")).into();
    let value = serde_json::to_value(failed).unwrap();
    assert_eq!(value["error"]["code"], "UIA_TIMEOUT");
    assert!(value.get("value").is_none());
    let action: ActionReply = Ok(()).into();
    assert_eq!(
        serde_json::to_value(action).unwrap(),
        serde_json::json!({ "completed": true })
    );
    let action: ActionReply = Err(failure("UIA_OPERATION_FAILED", "Outcome unknown.")).into();
    let value = serde_json::to_value(action).unwrap();
    assert_eq!(value["completed"], false);
    assert_eq!(value["error"]["code"], "UIA_OPERATION_FAILED");
}

fn window_record(left: i32, top: i32, width: u32, height: u32) -> Record {
    let mut window = record("Window", None, &["window"]);
    window.node.bounds = UiaBounds {
        left,
        top,
        width,
        height,
    };
    window.node.state = "normal".to_owned();
    window
}

fn bounded(name: &str, parent: usize, bounds: UiaBounds, password: bool) -> Record {
    let mut node = record(name, Some(parent), &["toggle"]);
    node.node.bounds = bounds;
    node.node.password = password;
    node.node.state = "toggle=on".to_owned();
    node
}

#[test]
fn extended_pattern_actions_dispatch_once_and_consume_the_snapshot() {
    let (mut state, environment) = fixture(vec![
        record("Window", None, &["window"]),
        record("Check", Some(0), &["toggle"]),
        record("Item", Some(0), &["selection"]),
        record("Combo", Some(0), &["expand_collapse"]),
        record("List", Some(0), &["scroll"]),
    ]);
    let now = Instant::now();
    let id = |snapshot: &UiaSnapshot, index: usize| {
        (snapshot.snapshot_id.clone(), snapshot.nodes[index].id.clone())
    };
    let snapshot = state.snapshot(options(), now).unwrap();
    let (snapshot_id, element) = id(&snapshot, 1);
    state
        .action(&snapshot_id, &element, Action::Toggle, now)
        .unwrap();
    assert_eq!(environment.borrow().toggles, [1]);
    assert_eq!(environment.borrow().validations, [1]);
    assert_eq!(
        code(state.action(&snapshot_id, &element, Action::Toggle, now)),
        "UIA_STALE_SNAPSHOT"
    );

    let snapshot = state.snapshot(options(), now).unwrap();
    let (snapshot_id, element) = id(&snapshot, 2);
    state
        .action(&snapshot_id, &element, Action::Select, now)
        .unwrap();
    assert_eq!(environment.borrow().selects, [2]);

    for expand in [true, false] {
        let snapshot = state.snapshot(options(), now).unwrap();
        let (snapshot_id, element) = id(&snapshot, 3);
        state
            .action(
                &snapshot_id,
                &element,
                Action::ExpandCollapse(expand),
                now,
            )
            .unwrap();
    }
    assert_eq!(environment.borrow().expands, [(3, true), (3, false)]);

    for (direction, amount) in [
        (ScrollDirection::Up, ScrollStep::Small),
        (ScrollDirection::Down, ScrollStep::Large),
        (ScrollDirection::Left, ScrollStep::Small),
        (ScrollDirection::Right, ScrollStep::Large),
    ] {
        let snapshot = state.snapshot(options(), now).unwrap();
        let (snapshot_id, element) = id(&snapshot, 4);
        state
            .action(&snapshot_id, &element, Action::Scroll(direction, amount), now)
            .unwrap();
        assert_eq!(
            environment.borrow().scrolls.last(),
            Some(&(4, direction, amount))
        );
    }
    assert_eq!(environment.borrow().scrolls.len(), 4);
    assert_eq!(environment.borrow().validations, [1, 2, 3, 3, 4, 4, 4, 4]);
}

#[test]
fn extended_actions_fail_loudly_without_retry_and_still_consume() {
    let (mut state, environment) = fixture(vec![
        record("Window", None, &["window"]),
        record("Check", Some(0), &["toggle"]),
    ]);
    let now = Instant::now();
    let snapshot = state.snapshot(options(), now).unwrap();
    environment.borrow_mut().action_failure = true;
    assert_eq!(
        code(state.action(
            &snapshot.snapshot_id,
            &snapshot.nodes[1].id,
            Action::Toggle,
            now
        )),
        "UIA_OPERATION_FAILED"
    );
    assert_eq!(environment.borrow().toggles, [1]);
    assert_eq!(
        code(state.action(
            &snapshot.snapshot_id,
            &snapshot.nodes[1].id,
            Action::Toggle,
            now
        )),
        "UIA_STALE_SNAPSHOT"
    );
    assert_eq!(environment.borrow().toggles.len(), 1);
}

#[test]
fn window_actions_consume_the_snapshot_and_target_the_root() {
    for op in [
        WindowOp::Focus,
        WindowOp::Minimize,
        WindowOp::Maximize,
        WindowOp::Restore,
        WindowOp::Close,
    ] {
        let (mut state, environment) = two_controls();
        let now = Instant::now();
        let snapshot = state.snapshot(options(), now).unwrap();
        state
            .window_action(&snapshot.snapshot_id, op, now)
            .unwrap();
        assert_eq!(environment.borrow().window_ops, [op]);
        assert!(environment.borrow().validations.is_empty());
        assert_eq!(
            code(state.window_action(&snapshot.snapshot_id, op, now)),
            "UIA_STALE_SNAPSHOT"
        );
        // An unknown snapshot identity never reaches the desktop and never keeps a retained snapshot.
        let snapshot = state.snapshot(options(), now).unwrap();
        assert_eq!(
            code(state.window_action("other.1", op, now)),
            "UIA_STALE_SNAPSHOT"
        );
        state.window_action(&snapshot.snapshot_id, op, now).unwrap();
    }
    let (mut state, environment) = two_controls();
    let now = Instant::now();
    let snapshot = state.snapshot(options(), now).unwrap();
    environment.borrow_mut().window_failure = true;
    assert_eq!(
        code(state.window_action(&snapshot.snapshot_id, WindowOp::Minimize, now)),
        "UIA_OPERATION_FAILED"
    );
    assert_eq!(
        code(state.window_action(&snapshot.snapshot_id, WindowOp::Minimize, now)),
        "UIA_STALE_SNAPSHOT"
    );
    assert_eq!(environment.borrow().window_ops.len(), 1);
}

#[test]
fn action_argument_vocabulary_is_closed() {
    for (text, direction) in [
        ("up", ScrollDirection::Up),
        ("down", ScrollDirection::Down),
        ("left", ScrollDirection::Left),
        ("right", ScrollDirection::Right),
    ] {
        assert_eq!(parse_scroll_direction(text).unwrap(), direction);
    }
    for invalid in ["", "UP", "up ", "toward", "down\n"] {
        assert_eq!(
            parse_scroll_direction(invalid).unwrap_err().code,
            "UIA_INVALID_ARGUMENT"
        );
    }
    assert_eq!(parse_scroll_step("small").unwrap(), ScrollStep::Small);
    assert_eq!(parse_scroll_step("large").unwrap(), ScrollStep::Large);
    for invalid in ["", "Medium", "small,large", "tiny"] {
        assert_eq!(
            parse_scroll_step(invalid).unwrap_err().code,
            "UIA_INVALID_ARGUMENT"
        );
    }
    for (text, op) in [
        ("focus", WindowOp::Focus),
        ("minimize", WindowOp::Minimize),
        ("maximize", WindowOp::Maximize),
        ("restore", WindowOp::Restore),
        ("close", WindowOp::Close),
    ] {
        assert_eq!(parse_window_op(text).unwrap(), op);
    }
    for invalid in ["", "Focus", "hide", "activate", "close "] {
        assert_eq!(
            parse_window_op(invalid).unwrap_err().code,
            "UIA_INVALID_ARGUMENT"
        );
    }
}

#[test]
fn sensitive_rects_are_window_relative_clamped_and_password_state_is_blank() {
    let inside = bounded(
        "Inside",
        0,
        UiaBounds {
            left: 120,
            top: 140,
            width: 80,
            height: 20,
        },
        true,
    );
    let mut straddling = bounded(
        "Straddling",
        0,
        UiaBounds {
            left: 50,
            top: 50,
            width: 200,
            height: 100,
        },
        true,
    );
    straddling.parent = Some(1);
    let mut outside = bounded(
        "Outside",
        0,
        UiaBounds {
            left: 0,
            top: 0,
            width: 40,
            height: 40,
        },
        true,
    );
    outside.parent = Some(1);
    let mut public = bounded(
        "Public",
        0,
        UiaBounds {
            left: 100,
            top: 100,
            width: 10,
            height: 10,
        },
        false,
    );
    public.parent = Some(1);
    let (mut state, _environment) = fixture(vec![
        window_record(100, 100, 800, 600),
        inside,
        straddling,
        outside,
        public,
    ]);
    let snapshot = state.snapshot(options(), Instant::now()).unwrap();
    assert_eq!(
        snapshot.window_bounds,
        UiaBounds {
            left: 100,
            top: 100,
            width: 800,
            height: 600
        }
    );
    assert_eq!(snapshot.nodes[0].state, "normal");
    assert_eq!(snapshot.nodes[1].state, "", "password state is blank");
    assert_eq!(snapshot.nodes[2].state, "");
    assert_eq!(snapshot.nodes[4].state, "toggle=on");
    assert_eq!(
        snapshot.sensitive_rects,
        vec![
            UiaBounds {
                left: 20,
                top: 40,
                width: 80,
                height: 20
            },
            UiaBounds {
                left: 0,
                top: 0,
                width: 150,
                height: 50
            },
        ],
        "fully covered password rectangles are clamped; fully hidden ones are dropped"
    );
    let json = serde_json::to_value(&snapshot).unwrap();
    assert_eq!(json["windowBounds"]["width"], 800);
    assert_eq!(json["sensitiveRects"].as_array().unwrap().len(), 2);
    assert!(json["nodes"][1].get("state").is_some());
    assert_eq!(json["nodes"][1]["state"], "");
}

#[test]
fn sensitive_rect_edges_follow_the_window_bounds() {
    let window = UiaBounds {
        left: -8,
        top: -8,
        width: 16,
        height: 16,
    };
    assert_eq!(
        sensitive_rect(&UiaBounds { left: 100, top: 100, width: 5, height: 5 }, &window),
        None
    );
    assert_eq!(
        sensitive_rect(&UiaBounds { left: -100, top: -100, width: 5, height: 5 }, &window),
        None
    );
    // A rectangle that only touches the window edge has no covered pixel.
    assert_eq!(
        sensitive_rect(&UiaBounds { left: 8, top: 8, width: 10, height: 10 }, &window),
        None
    );
    assert_eq!(
        sensitive_rect(&UiaBounds { left: -4, top: -4, width: 4, height: 4 }, &window),
        Some(UiaBounds { left: 4, top: 4, width: 4, height: 4 })
    );
    assert_eq!(
        sensitive_rect(&UiaBounds { left: -4, top: -4, width: 8, height: 8 }, &window),
        Some(UiaBounds { left: 4, top: 4, width: 8, height: 8 })
    );
    assert_eq!(
        sensitive_rect(&UiaBounds { left: i32::MIN, top: i32::MIN, width: u32::MAX, height: u32::MAX }, &window),
        Some(UiaBounds { left: 0, top: 0, width: 16, height: 16 })
    );
}