//! How much memory the webview may use before it cleans up.
//!
//! WebKitGTK looks at its own size every 30 seconds and, over half of
//! min(RAM, 3 GB), frees all it can at once: every cache, and all compiled
//! JavaScript. A few songs with their stems are 2-3 GB of samples, so a playing
//! set was always over it, and the picture froze for ~100 ms twice a minute
//! (and all code ran slowly again afterwards). The limit here follows the
//! computer's memory instead.
//!
//! The limit can only be given while a web context is made, and wry makes that
//! itself, with none. GObject sets every such property as the object is
//! built, so this fills in the empty value on its way there.

use std::ffi::CStr;
use std::sync::OnceLock;

use webkit2gtk::ffi;
use webkit2gtk::glib::gobject_ffi as gobject;

type SetProperty = unsafe extern "C" fn(*mut gobject::GObject, u32, *mut gobject::GValue, *mut gobject::GParamSpec);
static ORIGINAL: OnceLock<SetProperty> = OnceLock::new();

/// Clean up a little over half of the computer's memory, and hard over 70% of it.
const SOFT: f64 = 0.5;
const HARD: f64 = 0.7;

/// The computer's memory in MB, from the text of `/proc/meminfo`.
fn total_mb(meminfo: &str) -> Option<u32> {
    let kb: u64 = meminfo.lines().find_map(|l| l.strip_prefix("MemTotal:"))?.split_whitespace().next()?.parse().ok()?;
    u32::try_from(kb / 1024).ok().filter(|mb| *mb > 0)
}

/// Call once, before any window is made.
pub fn follow_the_computers() {
    if ORIGINAL.get().is_some() {
        return;
    }
    // SAFETY: the class stays loaded (its reference is never given back), and only its
    // own `set_property` is replaced, by one that hands every call on to it.
    unsafe {
        let class = gobject::g_type_class_ref(ffi::webkit_web_context_get_type()).cast::<gobject::GObjectClass>();
        let Some(set) = class.as_mut().and_then(|c| c.set_property) else { return };
        if ORIGINAL.set(set).is_ok() {
            (*class).set_property = Some(set_property);
        }
    }
}

unsafe extern "C" fn set_property(object: *mut gobject::GObject, id: u32, value: *mut gobject::GValue, spec: *mut gobject::GParamSpec) {
    let Some(original) = ORIGINAL.get() else { return };
    // SAFETY: GObject calls this with a live object, value and spec; the value made here
    // outlives the call, and WebKit copies the settings out of it.
    unsafe {
        let ours = CStr::from_ptr((*spec).name) == c"memory-pressure-settings" && gobject::g_value_get_boxed(value).is_null();
        let total = if ours { std::fs::read_to_string("/proc/meminfo").ok().and_then(|t| total_mb(&t)) } else { None };
        let Some(mb) = total else { return original(object, id, value, spec) };
        let settings = ffi::webkit_memory_pressure_settings_new();
        ffi::webkit_memory_pressure_settings_set_memory_limit(settings, mb);
        // (The hard one first: each must stay on its side of the other.)
        ffi::webkit_memory_pressure_settings_set_strict_threshold(settings, HARD);
        ffi::webkit_memory_pressure_settings_set_conservative_threshold(settings, SOFT);
        let mut filled: gobject::GValue = std::mem::zeroed();
        gobject::g_value_init(&mut filled, ffi::webkit_memory_pressure_settings_get_type());
        gobject::g_value_take_boxed(&mut filled, settings.cast());
        original(object, id, &mut filled, spec);
        gobject::g_value_unset(&mut filled);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_computers_memory() {
        assert_eq!(total_mb("MemTotal:       16228532 kB\nMemFree:  1 kB\n"), Some(15848));
        assert_eq!(total_mb("nothing"), None);
    }
}
