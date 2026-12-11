//! AppKit full-screen notifications with a scoped observer lifetime.
#![cfg(target_os = "macos")]

use std::ptr::NonNull;
use std::sync::Arc;

use block2::RcBlock;
use objc2::{rc::Retained, runtime::ProtocolObject};
use objc2_app_kit::{
    NSWindow, NSWindowDidEnterFullScreenNotification, NSWindowDidExitFullScreenNotification,
    NSWindowWillExitFullScreenNotification,
};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSObjectProtocol};

#[derive(Clone, Copy)]
pub enum FullscreenEvent {
    Entered,
    Exiting,
    Exited,
}

#[must_use = "dropping the observer unsubscribes from AppKit"]
pub struct FullscreenObserver {
    center: Retained<NSNotificationCenter>,
    tokens: Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>,
    _window: Retained<NSWindow>,
}

impl FullscreenObserver {
    pub fn new(
        window: Retained<NSWindow>,
        handler: impl Fn(FullscreenEvent) + Send + Sync + 'static,
    ) -> Self {
        let center = NSNotificationCenter::defaultCenter();
        let handler = Arc::new(handler);
        // SAFETY: AppKit defines these notification names as process-lifetime objects.
        let notifications = unsafe {
            [
                (
                    NSWindowDidEnterFullScreenNotification,
                    FullscreenEvent::Entered,
                ),
                (
                    NSWindowWillExitFullScreenNotification,
                    FullscreenEvent::Exiting,
                ),
                (
                    NSWindowDidExitFullScreenNotification,
                    FullscreenEvent::Exited,
                ),
            ]
        };
        let tokens = notifications
            .into_iter()
            .map(|(name, event)| {
                let handler = Arc::clone(&handler);
                let block = RcBlock::new(move |_: NonNull<NSNotification>| handler(event));
                // SAFETY: The center copies this sendable block. The window stays retained
                // until after the tokens are removed, and only its notifications are observed.
                unsafe {
                    center.addObserverForName_object_queue_usingBlock(
                        Some(name),
                        Some(&window),
                        None,
                        &block,
                    )
                }
            })
            .collect();
        Self {
            center,
            tokens,
            _window: window,
        }
    }
}

impl Drop for FullscreenObserver {
    fn drop(&mut self) {
        for token in &self.tokens {
            // SAFETY: These tokens are still registered with this notification center.
            unsafe { self.center.removeObserver((**token).as_ref()) };
        }
    }
}
