//! Stream-buffer ↔ interface coordinates. The device streams its display into
//! a buffer whose content may be rotated; `rotation` is the clockwise turn, in
//! degrees, that makes the buffer upright. The touchscreen takes normalized
//! points in the upright (interface) orientation.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Rotation {
    #[default]
    R0,
    R90,
    R180,
    R270,
}

impl Rotation {
    pub fn degrees(self) -> u16 {
        match self {
            Rotation::R0 => 0,
            Rotation::R90 => 90,
            Rotation::R180 => 180,
            Rotation::R270 => 270,
        }
    }
}

/// Map a normalized buffer point to the upright interface.
pub fn buffer_to_interface(x: f64, y: f64, rotation: Rotation) -> (f64, f64) {
    match rotation {
        Rotation::R0 => (x, y),
        Rotation::R90 => (1.0 - y, x),
        Rotation::R180 => (1.0 - x, 1.0 - y),
        Rotation::R270 => (y, 1.0 - x),
    }
}

/// Map a normalized interface point back into the buffer.
fn interface_to_buffer(x: f64, y: f64, rotation: Rotation) -> (f64, f64) {
    match rotation {
        Rotation::R0 => (x, y),
        Rotation::R90 => (y, 1.0 - x),
        Rotation::R180 => (1.0 - x, 1.0 - y),
        Rotation::R270 => (1.0 - y, x),
    }
}

/// Map a touch to the digitizer. The buffer and the digitizer are both fixed
/// to the panel: `base` turns the buffer to the device's portrait (its
/// digitizer), whatever the interface does; `content` turns the buffer to
/// the interface, so interface points go through the buffer.
pub fn to_digitizer(x: f64, y: f64, interface_space: bool, base: Rotation, content: Rotation) -> (f64, f64) {
    let (x, y) = if interface_space {
        interface_to_buffer(x, y, content)
    } else {
        (x, y)
    };
    buffer_to_interface(x, y, base)
}

/// Turn a rect `[x, y, width, height]` from digitizer points into interface
/// points; `turn` is the interface's turn from the digitizer (content less base).
pub fn rect_to_interface(rect: [f64; 4], turn: Rotation, interface: (f64, f64)) -> [f64; 4] {
    if turn == Rotation::R0 {
        return rect;
    }
    let (w, h) = interface;
    let (dw, dh) = if matches!(turn, Rotation::R90 | Rotation::R270) {
        (h, w)
    } else {
        (w, h)
    };
    let [x, y, rw, rh] = rect;
    let (ax, ay) = buffer_to_interface(x / dw, y / dh, turn);
    let (bx, by) = buffer_to_interface((x + rw) / dw, (y + rh) / dh, turn);
    let (x0, x1) = (ax.min(bx) * w, ax.max(bx) * w);
    let (y0, y1) = (ay.min(by) * h, ay.max(by) * h);
    // Undo the round trip's float noise; device frames are in half points.
    let r = |v: f64| (v * 1000.0).round() / 1000.0;
    [r(x0), r(y0), r(x1 - x0), r(y1 - y0)]
}

/// The turn from `from` to `to`.
pub fn difference(to: Rotation, from: Rotation) -> Rotation {
    match (to.degrees() + 360 - from.degrees()) % 360 {
        90 => Rotation::R90,
        180 => Rotation::R180,
        270 => Rotation::R270,
        _ => Rotation::R0,
    }
}

/// Normalized 0..1 to the touchscreen report's 16-bit range.
pub fn to_hid(v: f64) -> u16 {
    (v.clamp(0.0, 1.0) * 65535.0).round() as u16
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buffer_touches_map_to_the_digitizer_whatever_the_interface() {
        // The buffer and the digitizer are both fixed to the panel.
        for content in [Rotation::R0, Rotation::R90, Rotation::R180, Rotation::R270] {
            assert_eq!(to_digitizer(0.0, 0.5, false, Rotation::R90, content), (0.5, 0.0));
        }
    }

    #[test]
    fn interface_touches_follow_the_interface_orientation() {
        // iPad (landscape panel, base R90). Portrait: the interface is the digitizer.
        assert_eq!(
            to_digitizer(0.25, 0.75, true, Rotation::R90, Rotation::R90),
            (0.25, 0.75)
        );
        // Interface top-left in landscape-left (content upright in the buffer)…
        assert_eq!(to_digitizer(0.0, 0.0, true, Rotation::R90, Rotation::R0), (1.0, 0.0));
        // …and in landscape-right (content upside down in the buffer).
        assert_eq!(to_digitizer(0.0, 0.0, true, Rotation::R90, Rotation::R180), (0.0, 1.0));
        // A portrait-panel phone turned to landscape.
        assert_eq!(to_digitizer(0.0, 0.0, true, Rotation::R0, Rotation::R90), (0.0, 1.0));
    }

    #[test]
    fn digitizer_rects_turn_into_the_interface() {
        // A 100x200-point portrait digitizer seen as a 200x100 landscape interface.
        let r = rect_to_interface([10.0, 150.0, 20.0, 30.0], Rotation::R90, (200.0, 100.0));
        let want = [20.0, 10.0, 30.0, 20.0];
        assert!(r.iter().zip(want).all(|(a, b)| (a - b).abs() < 1e-9), "{r:?}");
        assert_eq!(
            rect_to_interface([1.0, 2.0, 3.0, 4.0], Rotation::R0, (100.0, 200.0)),
            [1.0, 2.0, 3.0, 4.0]
        );
    }

    #[test]
    fn the_interface_turn_from_the_digitizer_is_content_less_base() {
        assert_eq!(difference(Rotation::R180, Rotation::R90), Rotation::R90);
        assert_eq!(difference(Rotation::R0, Rotation::R90), Rotation::R270);
        assert_eq!(difference(Rotation::R90, Rotation::R90), Rotation::R0);
    }

    #[test]
    fn upright_buffer_maps_unchanged() {
        assert_eq!(buffer_to_interface(0.2, 0.7, Rotation::R0), (0.2, 0.7));
    }

    #[test]
    fn portrait_ipad_in_landscape_buffer() {
        // Buffer left edge is the interface top; buffer bottom is interface left.
        assert_eq!(buffer_to_interface(0.0, 0.5, Rotation::R90), (0.5, 0.0));
        assert_eq!(buffer_to_interface(0.5, 1.0, Rotation::R90), (0.0, 0.5));
    }

    #[test]
    fn half_and_three_quarter_turns() {
        assert_eq!(buffer_to_interface(0.25, 0.75, Rotation::R180), (0.75, 0.25));
        assert_eq!(buffer_to_interface(0.25, 0.75, Rotation::R270), (0.75, 0.75));
    }

    #[test]
    fn quantizes_to_hid_range_and_clamps() {
        assert_eq!(to_hid(0.0), 0);
        assert_eq!(to_hid(1.0), 65535);
        assert_eq!(to_hid(-0.2), 0);
        assert_eq!(to_hid(1.7), 65535);
        assert_eq!(to_hid(0.5), 32768);
    }
}
