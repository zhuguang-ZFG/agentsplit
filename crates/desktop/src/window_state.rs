//! Keep Electron's unversioned window-state.json format. The renderer uses
//! physical pixels, but the saved normal bounds are device-independent.
use agentsplit_persistence::{JsonStore, StoreSpec};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{PhysicalPosition, PhysicalSize};

pub(crate) type Bounds = tauri::PhysicalRect<i32, u32>;

pub(crate) fn clamp_zoom(value: f64) -> f64 {
    (value.clamp(0.5, 2.0) * 100.0).round() / 100.0
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct NormalBounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

fn number(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.trim().parse().ok())
        .filter(|x| x.is_finite())
}

impl NormalBounds {
    fn parse(b: &Value) -> Option<Self> {
        Some(Self {
            x: number(&b["x"])?.round() as i32,
            y: number(&b["y"])?.round() as i32,
            width: number(&b["width"])?.round().clamp(400.0, 10000.0) as u32,
            height: number(&b["height"])?.round().clamp(300.0, 10000.0) as u32,
        })
    }
    pub(crate) fn capture(bounds: Bounds, scale: f64) -> Self {
        let pos = bounds.position.to_logical::<i32>(scale);
        let size = bounds.size.to_logical::<u32>(scale);
        Self {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
        }
    }
    // Reject stale monitors and slivers. Clamp cascaded windows to the work
    // area, not to the whole display (which can include an OS taskbar).
    pub(crate) fn placement(self, area: Bounds, scale: f64, offset: u32) -> Option<(i64, Bounds)> {
        let work = Self::capture(area, scale);
        let overlap = |x: i32, w: u32, ax: i32, aw: u32| {
            let (x, ax) = (i64::from(x), i64::from(ax));
            ((x + i64::from(w)).min(ax + i64::from(aw)) - x.max(ax)).max(0)
        };
        let score = overlap(self.x, self.width, work.x, work.width)
            * overlap(self.y, self.height, work.y, work.height);
        if score < 160 * 80 {
            return None;
        }
        let size = tauri::LogicalSize::new(self.width, self.height).to_physical::<u32>(scale);
        let width = size.width.min(area.size.width);
        let height = size.height.min(area.size.height);
        let coord = |logical: i32, origin: i32, room: u32| {
            let pos = ((f64::from(logical) + f64::from(offset)) * scale).round() as i32;
            pos.clamp(origin, origin.saturating_add(room as i32))
        };
        Some((
            score,
            Bounds {
                position: PhysicalPosition::new(
                    coord(self.x, area.position.x, area.size.width - width),
                    coord(self.y, area.position.y, area.size.height - height),
                ),
                size: PhysicalSize::new(width, height),
            },
        ))
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Preferences {
    pub bounds: Option<NormalBounds>,
    pub zoom: f64,
    pub fullscreen: bool,
    pub always_on_top: bool,
}
impl Preferences {
    fn parse(value: &Value) -> Self {
        Self {
            bounds: NormalBounds::parse(&value["bounds"]),
            zoom: clamp_zoom(number(&value["zoomFactor"]).unwrap_or(1.0)),
            fullscreen: value["fullscreen"] == true,
            always_on_top: value["alwaysOnTop"] == true,
        }
    }
    fn merge(self, mut value: Value) -> Value {
        value["zoomFactor"] = json!(self.zoom);
        value["fullscreen"] = json!(self.fullscreen);
        value["alwaysOnTop"] = json!(self.always_on_top);
        if let Some(b) = self.bounds {
            value["bounds"] = json!({"x":b.x,"y":b.y,"width":b.width,"height":b.height});
        }
        value
    }
}

#[derive(Default)]
struct Pending {
    main: Option<Preferences>,
    deadline: Option<Instant>,
}

pub(crate) struct WindowState {
    pub store: JsonStore,
    pending: Mutex<Pending>,
    writer: Mutex<()>,
}
impl WindowState {
    pub fn new(home: &Path) -> agentsplit_persistence::Result<Self> {
        let mut spec = StoreSpec::new(home.join("window-state.json"), json!({}));
        spec.quarantine = false;
        Ok(Self {
            store: JsonStore::new(spec)?,
            pending: Mutex::default(),
            writer: Mutex::default(),
        })
    }
    pub fn load(&self) -> (Preferences, bool) {
        let value = self.store.read().unwrap_or_else(|err| {
            eprintln!("Cannot read window state: {err}");
            Value::Null
        });
        (Preferences::parse(&value), value["globalShortcuts"] == true)
    }
    pub fn main(&self) -> Option<Preferences> {
        self.pending.lock().unwrap().main
    }
    // Events during window construction must not overwrite the loaded state.
    pub fn start(&self, initial: Preferences) {
        self.pending.lock().unwrap().main = Some(initial);
    }
    pub fn change(self: &Arc<Self>, label: &str, edit: impl FnOnce(&mut Preferences)) {
        if label != "main" {
            return;
        }
        let mut pending = self.pending.lock().unwrap();
        let Some(mut next) = pending.main else {
            return;
        };
        edit(&mut next);
        if pending.main == Some(next) {
            return;
        }
        pending.main = Some(next);
        if pending
            .deadline
            .replace(Instant::now() + Duration::from_millis(250))
            .is_some()
        {
            return;
        }
        let state = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            loop {
                let Some(deadline) = state.pending.lock().unwrap().deadline else {
                    return;
                };
                tokio::time::sleep_until(deadline.into()).await;
                let writer = Arc::clone(&state);
                if !matches!(
                    tokio::task::spawn_blocking(move || writer.save_if_ready(false)).await,
                    Ok(false)
                ) {
                    break;
                }
            }
        });
    }
    pub fn flush(&self) {
        self.save_if_ready(true);
    }
    fn save_if_ready(&self, force: bool) -> bool {
        // Serialize exit and timer writes without holding the UI state across disk I/O.
        let _writer = self.writer.lock().unwrap();
        let mut pending = self.pending.lock().unwrap();
        if !force && pending.deadline.is_some_and(|d| d > Instant::now()) {
            return false;
        }
        if pending.deadline.take().is_none() {
            return true;
        }
        let main = pending.main;
        drop(pending);
        if let Some(main) = main
            && let Err(err) = self.store.update(|latest| Ok(main.merge(latest)))
        {
            eprintln!("Cannot save window state: {err}");
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restored_bounds_respect_dpi_negative_origins_and_disconnected_displays() {
        let area = Bounds {
            position: PhysicalPosition::new(-1920, 0),
            size: PhysicalSize::new(1920, 1140),
        };
        let normal =
            NormalBounds::parse(&json!({"x":-1200,"y":80,"width":1000,"height":700})).unwrap();
        let (_, actual) = normal.placement(area, 1.25, 0).unwrap();
        assert_eq!(actual.position, PhysicalPosition::new(-1500, 100));
        assert_eq!(actual.size, PhysicalSize::new(1250, 875));
        assert_eq!(NormalBounds::capture(actual, 1.25), normal);
        let (_, extra) = normal.placement(area, 1.25, 144).unwrap();
        assert_eq!(extra.position, PhysicalPosition::new(-1320, 265));
        assert!(
            normal
                .placement(
                    Bounds {
                        position: PhysicalPosition::new(0, 0),
                        ..area
                    },
                    1.25,
                    0
                )
                .is_none()
        );
        assert!(
            NormalBounds {
                x: i32::MAX,
                ..normal
            }
            .placement(area, 1.25, 0)
            .is_none()
        );
    }
    #[test]
    fn preferences_merge_preserves_shortcut_updates_and_unrelated_settings() {
        let mut old = json!({"zoomFactor":"1.234","alwaysOnTop":true,"fullscreen":true,"bounds":{"x":"bad","y":0,"width":1200,"height":600},"globalShortcuts":true,"other":{"keep":1}});
        let prefs = Preferences::parse(&old);
        assert_eq!(prefs.zoom, 1.23);
        assert!(prefs.bounds.is_none());
        assert!(prefs.always_on_top && prefs.fullscreen);
        old["globalShortcuts"] = json!(false);
        let result = prefs.merge(old);
        assert_eq!(result["globalShortcuts"], false);
        assert_eq!(result["other"]["keep"], 1);
        assert_eq!(Preferences::parse(&json!({"zoomFactor":99})).zoom, 2.0);
    }
}
