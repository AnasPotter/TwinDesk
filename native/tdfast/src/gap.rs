// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// Windows: the throttled move's own timer (lane.rs, MOVE_GAP). A socket's receive timeout ends only at
// the system clock's next tick, up to 15.6 ms on, so the last move of a gesture came that late. A
// high-resolution timer (Windows 10 1803) wakes one thread on time, and only when a move waits:
// timeBeginPeriod would speed up the clock and the lane's 1 ms loop for as long as the pointer is
// away, and Windows 11 may ignore it in a process with no window to see, as the helper is. Without
// such a timer the lane thread sends the move at its next tick, as before.

use std::sync::OnceLock;
use std::time::Duration;
use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
use windows_sys::Win32::System::Threading::{
    CreateWaitableTimerExW, SetWaitableTimer, WaitForSingleObject, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, INFINITE, TIMER_ALL_ACCESS,
};

// Made at the first move that waits, kept for the process (one pointer, so one timer for every lane).
static TIMER: OnceLock<Option<usize>> = OnceLock::new();

fn set(t: usize, after: Duration) {
    let due = -((after.as_nanos() as i64 + 99) / 100).max(1); // relative, in 100 ns, never early
    unsafe { SetWaitableTimer(t as HANDLE, &due, 0, None, std::ptr::null(), 0) };
}

/// Lane::flush_due after this long. Called under the lane's lock; never waits.
pub fn arm(after: Duration) {
    let t = TIMER.get_or_init(|| {
        let t = unsafe { CreateWaitableTimerExW(std::ptr::null(), std::ptr::null(), CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS) };
        if t.is_null() {
            return None;
        }
        let t = t as usize;
        std::thread::Builder::new().name("tdfast-gap".into()).spawn(move || run(t)).ok()?;
        Some(t)
    });
    if let Some(t) = t {
        set(*t, after);
    }
}

fn run(t: usize) {
    while unsafe { WaitForSingleObject(t as HANDLE, INFINITE) } == WAIT_OBJECT_0 {
        if let Some(left) = crate::lane::flush_due() {
            set(t, left); // a newer move waits
        }
    }
}
