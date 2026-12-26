//! Pure, deterministic physical Right Alt / Right Ctrl push-to-talk state machine and bounded event ring buffer.

/// Bounded ring-buffer capacity keeping the low-level hook thread allocation-free.
pub(crate) const PTT_QUEUE_CAPACITY: usize = 64;

/// Win32 virtual-key codes inspected by the push-to-talk state machine.
pub(crate) const VK_LCONTROL_CODE: u32 = 0xA2;
pub(crate) const VK_RCONTROL_CODE: u32 = 0xA3;
pub(crate) const VK_RMENU_CODE: u32 = 0xA5;

/// Win32 low-level keyboard hook extended-key flag (`LLKHF_EXTENDED`).
pub(crate) const LLKHF_EXTENDED_FLAG: u32 = 0x0000_0001;

use crate::input::LLKHF_INJECTED_FLAG;

/// Supported physical trigger keys for push-to-talk.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PttKey {
    RightAlt,
    RightCtrl,
}

impl PttKey {
    /// Parses a wire key name into a supported physical trigger key.
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "right_alt" => Ok(Self::RightAlt),
            "right_ctrl" => Ok(Self::RightCtrl),
            other => Err(format!(
                "Unsupported push-to-talk key '{other}'; expected 'right_alt' or 'right_ctrl'."
            )),
        }
    }

    /// Returns the wire key name returned to JavaScript callers.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::RightAlt => "right_alt",
            Self::RightCtrl => "right_ctrl",
        }
    }

    /// Returns the Win32 virtual-key code for this trigger key.
    pub fn vk_code(self) -> u32 {
        match self {
            Self::RightAlt => VK_RMENU_CODE,
            Self::RightCtrl => VK_RCONTROL_CODE,
        }
    }

    /// Both physical right-side modifiers set `LLKHF_EXTENDED` on Windows.
    pub fn requires_extended(self) -> bool {
        true
    }
}

/// Reason a held push-to-talk sequence was cancelled before release.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PttCancelReason {
    AltGr,
    Combo,
}

impl PttCancelReason {
    /// Returns the wire cancellation reason name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AltGr => "altgr",
            Self::Combo => "combo",
        }
    }
}

/// Transition emitted by [`PttState::on_key`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PttEvent {
    Down {
        key: PttKey,
        timestamp_ms: u64,
    },
    Up {
        key: PttKey,
        timestamp_ms: u64,
        duration_ms: u64,
    },
    Cancelled {
        key: PttKey,
        timestamp_ms: u64,
        reason: PttCancelReason,
    },
}

/// Outcome of inspecting one low-level keyboard hook event.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct PttDecision {
    pub event: Option<PttEvent>,
    pub suppress: bool,
}

impl PttDecision {
    const fn pass() -> Self {
        Self {
            event: None,
            suppress: false,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PttPhase {
    Idle,
    Held { down_ms: u64 },
    Cancelled,
}

/// Pure low-level keyboard state machine distinguishing solo physical Right Alt/Ctrl holds from combos and AltGr.
#[derive(Clone, Debug)]
pub(crate) struct PttState {
    target: PttKey,
    phase: PttPhase,
    lcontrol_down: bool,
}

impl PttState {
    /// Creates an idle state machine watching `target`.
    pub fn new(target: PttKey) -> Self {
        Self {
            target,
            phase: PttPhase::Idle,
            lcontrol_down: false,
        }
    }

    /// Returns true while no trigger hold or cancelled sequence is active.
    pub fn is_idle(&self) -> bool {
        matches!(self.phase, PttPhase::Idle)
    }

    /// Reconciles tracked Left Control state against the live OS key state to prevent sticky AltGr state
    /// after secure-desktop or lock-screen transitions that drop key-up notifications.
    pub fn set_lcontrol_down(&mut self, down: bool) {
        self.lcontrol_down = down;
    }

    /// Returns true when the given Win32 hook event identifies this state machine's trigger key.
    pub fn matches_target(&self, vk: u32, flags: u32) -> bool {
        vk == self.target.vk_code()
            && (!self.target.requires_extended() || (flags & LLKHF_EXTENDED_FLAG) != 0)
    }

    /// Processes a single keyboard transition, ignoring injected events and suppressing solo `RightAlt` presses/releases.
    pub fn on_key(
        &mut self,
        vk: u32,
        flags: u32,
        is_down: bool,
        timestamp_ms: u64,
    ) -> PttDecision {
        if (flags & LLKHF_INJECTED_FLAG) != 0 {
            return PttDecision::pass();
        }

        if vk == VK_LCONTROL_CODE {
            self.lcontrol_down = is_down;
            if is_down
                && self.target == PttKey::RightAlt
                && matches!(self.phase, PttPhase::Held { .. })
            {
                self.phase = PttPhase::Cancelled;
                return PttDecision {
                    event: Some(PttEvent::Cancelled {
                        key: self.target,
                        timestamp_ms,
                        reason: PttCancelReason::AltGr,
                    }),
                    suppress: false,
                };
            }
            if is_down && matches!(self.phase, PttPhase::Held { .. }) {
                self.phase = PttPhase::Cancelled;
                return PttDecision {
                    event: Some(PttEvent::Cancelled {
                        key: self.target,
                        timestamp_ms,
                        reason: PttCancelReason::Combo,
                    }),
                    suppress: false,
                };
            }
            return PttDecision::pass();
        }

        let suppress_target = self.target == PttKey::RightAlt;
        if self.matches_target(vk, flags) {
            if is_down {
                return match self.phase {
                    PttPhase::Idle => {
                        if self.target == PttKey::RightAlt && self.lcontrol_down {
                            return PttDecision::pass();
                        }
                        self.phase = PttPhase::Held {
                            down_ms: timestamp_ms,
                        };
                        PttDecision {
                            event: Some(PttEvent::Down {
                                key: self.target,
                                timestamp_ms,
                            }),
                            suppress: suppress_target,
                        }
                    }
                    PttPhase::Held { .. } => PttDecision {
                        event: None,
                        suppress: suppress_target,
                    },
                    PttPhase::Cancelled => PttDecision::pass(),
                };
            }
            return match self.phase {
                PttPhase::Held { down_ms } => {
                    self.phase = PttPhase::Idle;
                    PttDecision {
                        event: Some(PttEvent::Up {
                            key: self.target,
                            timestamp_ms,
                            duration_ms: timestamp_ms.saturating_sub(down_ms),
                        }),
                        suppress: suppress_target,
                    }
                }
                PttPhase::Cancelled => {
                    self.phase = PttPhase::Idle;
                    PttDecision {
                        event: None,
                        suppress: suppress_target,
                    }
                }
                PttPhase::Idle => PttDecision::pass(),
            };
        }

        if is_down && matches!(self.phase, PttPhase::Held { .. }) {
            self.phase = PttPhase::Cancelled;
            return PttDecision {
                event: Some(PttEvent::Cancelled {
                    key: self.target,
                    timestamp_ms,
                    reason: PttCancelReason::Combo,
                }),
                suppress: false,
            };
        }

        PttDecision::pass()
    }
}

/// Fixed-capacity ring queue that never allocates on push and drops oldest events on overflow.
pub(crate) struct PttEventQueue {
    slots: [Option<PttEvent>; PTT_QUEUE_CAPACITY],
    head: usize,
    len: usize,
    dropped: u64,
}

impl Default for PttEventQueue {
    fn default() -> Self {
        Self::new()
    }
}

impl PttEventQueue {
    /// Creates an empty fixed-capacity queue.
    pub const fn new() -> Self {
        Self {
            slots: [None; PTT_QUEUE_CAPACITY],
            head: 0,
            len: 0,
            dropped: 0,
        }
    }

    /// Appends `event`, evicting the oldest entry if full.
    pub fn push(&mut self, event: PttEvent) {
        if self.len == PTT_QUEUE_CAPACITY {
            self.slots[self.head] = Some(event);
            self.head = (self.head + 1) % PTT_QUEUE_CAPACITY;
            self.dropped = self.dropped.saturating_add(1);
            return;
        }
        let tail = (self.head + self.len) % PTT_QUEUE_CAPACITY;
        self.slots[tail] = Some(event);
        self.len += 1;
    }

    /// Drains all queued events in FIFO order.
    pub fn drain(&mut self, out: &mut Vec<PttEvent>) {
        out.clear();
        for offset in 0..self.len {
            let index = (self.head + offset) % PTT_QUEUE_CAPACITY;
            if let Some(event) = self.slots[index].take() {
                out.push(event);
            }
        }
        self.head = 0;
        self.len = 0;
    }

    /// Empties the queue and resets the drop counter.
    pub fn clear(&mut self) {
        for slot in &mut self.slots {
            *slot = None;
        }
        self.head = 0;
        self.len = 0;
        self.dropped = 0;
    }

    #[cfg(test)]
    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.len
    }
}
