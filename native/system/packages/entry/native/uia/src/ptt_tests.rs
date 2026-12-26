use crate::input::LLKHF_INJECTED_FLAG;
use crate::ptt::{
    LLKHF_EXTENDED_FLAG, PTT_QUEUE_CAPACITY, PttCancelReason, PttEvent, PttEventQueue, PttKey,
    PttState, VK_LCONTROL_CODE, VK_RCONTROL_CODE, VK_RMENU_CODE,
};

const VK_TAB: u32 = 0x09;
const VK_A: u32 = 0x41;

#[test]
fn parses_supported_keys_and_rejects_unknown_names() {
    assert_eq!(PttKey::parse("right_alt"), Ok(PttKey::RightAlt));
    assert_eq!(PttKey::parse("right_ctrl"), Ok(PttKey::RightCtrl));
    assert_eq!(PttKey::RightAlt.as_str(), "right_alt");
    assert_eq!(PttKey::RightCtrl.as_str(), "right_ctrl");
    assert!(PttKey::parse("left_alt").is_err());
    assert!(PttKey::parse("alt").is_err());
    assert!(PttKey::parse("").is_err());
}

#[test]
fn clean_right_alt_hold_suppresses_down_repeat_and_up() {
    let mut state = PttState::new(PttKey::RightAlt);
    let down = state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, true, 100);
    assert!(down.suppress);
    assert_eq!(
        down.event,
        Some(PttEvent::Down {
            key: PttKey::RightAlt,
            timestamp_ms: 100,
        })
    );

    let repeat = state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, true, 140);
    assert!(repeat.suppress);
    assert_eq!(repeat.event, None);

    let up = state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, false, 650);
    assert!(up.suppress);
    assert_eq!(
        up.event,
        Some(PttEvent::Up {
            key: PttKey::RightAlt,
            timestamp_ms: 650,
            duration_ms: 550,
        })
    );
    assert!(state.is_idle());
}

#[test]
fn clean_right_ctrl_hold_emits_events_without_suppressing() {
    let mut state = PttState::new(PttKey::RightCtrl);
    let down = state.on_key(VK_RCONTROL_CODE, LLKHF_EXTENDED_FLAG, true, 50);
    assert!(!down.suppress);
    assert_eq!(
        down.event,
        Some(PttEvent::Down {
            key: PttKey::RightCtrl,
            timestamp_ms: 50,
        })
    );

    let repeat = state.on_key(VK_RCONTROL_CODE, LLKHF_EXTENDED_FLAG, true, 80);
    assert!(!repeat.suppress);
    assert_eq!(repeat.event, None);

    let up = state.on_key(VK_RCONTROL_CODE, LLKHF_EXTENDED_FLAG, false, 300);
    assert!(!up.suppress);
    assert_eq!(
        up.event,
        Some(PttEvent::Up {
            key: PttKey::RightCtrl,
            timestamp_ms: 300,
            duration_ms: 250,
        })
    );
}

#[test]
fn ignores_injected_and_non_extended_events() {
    let mut state = PttState::new(PttKey::RightAlt);
    let injected = state.on_key(
        VK_RMENU_CODE,
        LLKHF_EXTENDED_FLAG | LLKHF_INJECTED_FLAG,
        true,
        10,
    );
    assert!(!injected.suppress);
    assert_eq!(injected.event, None);
    assert!(state.is_idle());

    let non_extended = state.on_key(VK_RMENU_CODE, 0, true, 20);
    assert!(!non_extended.suppress);
    assert_eq!(non_extended.event, None);
    assert!(state.is_idle());
}

#[test]
fn altgr_lcontrol_before_right_alt_does_not_trigger_or_suppress() {
    let mut state = PttState::new(PttKey::RightAlt);
    let lc_down = state.on_key(VK_LCONTROL_CODE, 0, true, 10);
    assert!(!lc_down.suppress);
    assert_eq!(lc_down.event, None);

    let ra_down = state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, true, 12);
    assert!(!ra_down.suppress);
    assert_eq!(ra_down.event, None);
    assert!(state.is_idle());

    let ra_up = state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, false, 90);
    assert!(!ra_up.suppress);
    assert_eq!(ra_up.event, None);

    let lc_up = state.on_key(VK_LCONTROL_CODE, 0, false, 95);
    assert!(!lc_up.suppress);
    assert_eq!(lc_up.event, None);

    // Subsequent clean physical Right Alt press works normally.
    let clean = state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, true, 200);
    assert!(clean.suppress);
    assert_eq!(
        clean.event,
        Some(PttEvent::Down {
            key: PttKey::RightAlt,
            timestamp_ms: 200,
        })
    );
}

#[test]
fn combo_key_while_held_cancels_and_stops_suppressing_release() {
    let mut state = PttState::new(PttKey::RightAlt);
    assert!(state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, true, 10).suppress);

    let combo = state.on_key(VK_TAB, 0, true, 40);
    assert!(!combo.suppress);
    assert_eq!(
        combo.event,
        Some(PttEvent::Cancelled {
            key: PttKey::RightAlt,
            timestamp_ms: 40,
            reason: PttCancelReason::Combo,
        })
    );

    let extra = state.on_key(VK_A, 0, true, 50);
    assert!(!extra.suppress);
    assert_eq!(extra.event, None);

    let repeat = state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, true, 70);
    assert!(!repeat.suppress);
    assert_eq!(repeat.event, None);

    let up = state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, false, 120);
    assert!(up.suppress);
    assert_eq!(up.event, None);
    assert!(state.is_idle());
}

#[test]
fn lcontrol_while_right_alt_held_cancels_with_altgr_reason() {
    let mut state = PttState::new(PttKey::RightAlt);
    assert!(state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, true, 10).suppress);

    let cancel = state.on_key(VK_LCONTROL_CODE, 0, true, 30);
    assert!(!cancel.suppress);
    assert_eq!(
        cancel.event,
        Some(PttEvent::Cancelled {
            key: PttKey::RightAlt,
            timestamp_ms: 30,
            reason: PttCancelReason::AltGr,
        })
    );

    let up = state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, false, 60);
    assert!(up.suppress);
    assert_eq!(up.event, None);
    assert!(state.is_idle());
}

#[test]
fn set_lcontrol_down_clears_sticky_altgr_after_missed_key_up() {
    let mut state = PttState::new(PttKey::RightAlt);
    state.on_key(VK_LCONTROL_CODE, 0, true, 10);
    // Simulate lock-screen/UAC dropping VK_LCONTROL key-up, then reconciling against live OS state.
    state.set_lcontrol_down(false);
    let clean = state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, true, 50);
    assert!(clean.suppress);
    assert_eq!(
        clean.event,
        Some(PttEvent::Down {
            key: PttKey::RightAlt,
            timestamp_ms: 50,
        })
    );
}

#[test]
fn lcontrol_while_right_ctrl_held_cancels_with_combo_reason() {
    let mut state = PttState::new(PttKey::RightCtrl);
    assert_eq!(
        state
            .on_key(VK_RCONTROL_CODE, LLKHF_EXTENDED_FLAG, true, 10)
            .event,
        Some(PttEvent::Down {
            key: PttKey::RightCtrl,
            timestamp_ms: 10,
        })
    );
    let cancel = state.on_key(VK_LCONTROL_CODE, 0, true, 25);
    assert_eq!(
        cancel.event,
        Some(PttEvent::Cancelled {
            key: PttKey::RightCtrl,
            timestamp_ms: 25,
            reason: PttCancelReason::Combo,
        })
    );
}

#[test]
fn stray_up_and_non_target_keys_while_idle_are_ignored() {
    let mut state = PttState::new(PttKey::RightAlt);
    assert!(!state.on_key(VK_RMENU_CODE, LLKHF_EXTENDED_FLAG, false, 10).suppress);
    assert_eq!(state.on_key(VK_TAB, 0, true, 20).event, None);
    assert_eq!(state.on_key(VK_TAB, 0, false, 30).event, None);
    assert!(state.is_idle());
}

#[test]
fn bounded_ring_queue_drops_oldest_events_on_overflow() {
    let mut queue = PttEventQueue::new();
    for i in 0..(PTT_QUEUE_CAPACITY + 5) {
        queue.push(PttEvent::Down {
            key: PttKey::RightAlt,
            timestamp_ms: i as u64,
        });
    }
    assert_eq!(queue.len(), PTT_QUEUE_CAPACITY);
    assert_eq!(queue.dropped(), 5);

    let mut drained = Vec::new();
    queue.drain(&mut drained);
    assert_eq!(drained.len(), PTT_QUEUE_CAPACITY);
    assert_eq!(queue.len(), 0);
    assert_eq!(
        drained.first().copied(),
        Some(PttEvent::Down {
            key: PttKey::RightAlt,
            timestamp_ms: 5,
        })
    );
    assert_eq!(
        drained.last().copied(),
        Some(PttEvent::Down {
            key: PttKey::RightAlt,
            timestamp_ms: (PTT_QUEUE_CAPACITY + 4) as u64,
        })
    );

    queue.clear();
    assert_eq!(queue.dropped(), 0);
}
