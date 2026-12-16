//! Configure macOS text input defaults so holding keys repeats cleanly in
//! Vim / terminal sessions and code editors instead of opening the press-and-hold
//! accent popover.

use objc2_foundation::{NSBundle, NSUserDefaults, ns_string};

/// Disable macOS press-and-hold accent picker for this app unless the user has
/// explicitly set `ApplePressAndHoldEnabled` in this app's persistent defaults.
///
/// Must be called early during startup before `AppKit` / `WKWebView` initializes
/// its `NSTextInputContext`.
pub(crate) fn configure_key_repeat() {
    let key = ns_string!("ApplePressAndHoldEnabled");
    let defaults = NSUserDefaults::standardUserDefaults();
    let has_explicit_app_preference = NSBundle::mainBundle()
        .bundleIdentifier()
        .and_then(|bundle_id| defaults.persistentDomainForName(&bundle_id))
        .is_some_and(|domain| domain.objectForKey(key).is_some());

    if !has_explicit_app_preference {
        defaults.setBool_forKey(false, key);
    }
}

#[cfg(test)]
mod tests {
    use objc2_foundation::{NSUserDefaults, ns_string};

    #[test]
    fn apple_press_and_hold_key_can_be_read_safely() {
        let defaults = NSUserDefaults::standardUserDefaults();
        let _ = defaults.objectForKey(ns_string!("ApplePressAndHoldEnabled"));
    }
}
