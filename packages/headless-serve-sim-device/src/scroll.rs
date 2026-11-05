//! Wheel/trackpad scrolling as one continuous touch drag (the device has no
//! pointer scroll input for apps). Same geometry as the simulator helper's
//! ScrollDrag: the finger moves opposite the content, stays clear of the
//! edges where iOS would read a system gesture, and re-anchors when it runs
//! out of track. All coordinates are normalized raw-buffer space.

use crate::protocol::Phase;

/// Fraction of the display kept clear at each edge: a touch on the bezel is
/// read as an edge gesture (home, notification center), not a scroll.
pub const EDGE_MARGIN: f64 = 0.08;

pub type Step = (Phase, f64, f64);

#[derive(Default)]
pub struct ScrollDrag {
    active: Option<Active>,
}

struct Active {
    anchor: (f64, f64),
    finger: (f64, f64),
}

fn clamp(v: f64) -> f64 {
    if v.is_nan() {
        0.5
    } else {
        v.clamp(EDGE_MARGIN, 1.0 - EDGE_MARGIN)
    }
}

fn inside(v: f64) -> bool {
    v.is_finite() && v > EDGE_MARGIN && v < 1.0 - EDGE_MARGIN
}

impl ScrollDrag {
    /// One wheel event: deltas in buffer pixels (positive = content moves
    /// right/down), the pointer as a normalized anchor, and the buffer size.
    pub fn step(&mut self, dx: f64, dy: f64, anchor: Option<(f64, f64)>, size: (u32, u32)) -> Vec<Step> {
        let mut out = Vec::new();
        if size.0 == 0 || size.1 == 0 {
            return out;
        }
        let (sx, sy) = (-dx / size.0 as f64, -dy / size.1 as f64);
        let a = self.active.get_or_insert_with(|| {
            let (ax, ay) = anchor.unwrap_or((0.5, 0.5));
            let anchor = (clamp(ax), clamp(ay));
            out.push((Phase::Begin, anchor.0, anchor.1));
            Active { anchor, finger: anchor }
        });
        let mut next = (a.finger.0 + sx, a.finger.1 + sy);
        if !inside(next.0) || !inside(next.1) {
            out.push((Phase::End, a.finger.0, a.finger.1));
            a.finger = a.anchor;
            out.push((Phase::Begin, a.finger.0, a.finger.1));
            next = (a.finger.0 + sx, a.finger.1 + sy);
        }
        a.finger = (clamp(next.0), clamp(next.1));
        out.push((Phase::Move, a.finger.0, a.finger.1));
        out
    }

    /// End the drag after the wheel goes quiet.
    pub fn lift(&mut self) -> Option<Step> {
        self.active.take().map(|a| (Phase::End, a.finger.0, a.finger.1))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn same(actual: Vec<Step>, expected: Vec<Step>) {
        assert_eq!(actual.len(), expected.len(), "{actual:?} vs {expected:?}");
        for (a, e) in actual.iter().zip(&expected) {
            assert!(
                a.0 == e.0 && (a.1 - e.1).abs() < 1e-9 && (a.2 - e.2).abs() < 1e-9,
                "{actual:?} vs {expected:?}"
            );
        }
    }

    #[test]
    fn first_step_begins_at_the_anchor_then_moves_against_the_content() {
        let mut s = ScrollDrag::default();
        let steps = s.step(0.0, 100.0, Some((0.5, 0.5)), (1000, 1000));
        same(steps, vec![(Phase::Begin, 0.5, 0.5), (Phase::Move, 0.5, 0.4)]);
    }

    #[test]
    fn later_steps_continue_the_same_drag() {
        let mut s = ScrollDrag::default();
        s.step(0.0, 100.0, Some((0.5, 0.5)), (1000, 1000));
        same(
            s.step(0.0, 100.0, Some((0.9, 0.9)), (1000, 1000)),
            vec![(Phase::Move, 0.5, 0.3)],
        );
    }

    #[test]
    fn running_out_of_track_lifts_and_restarts_at_the_anchor() {
        let mut s = ScrollDrag::default();
        s.step(0.0, 300.0, Some((0.5, 0.5)), (1000, 1000)); // finger at 0.2
        let steps = s.step(0.0, 300.0, None, (1000, 1000)); // 0.2 - 0.3 leaves the track
        same(
            steps,
            vec![
                (Phase::End, 0.5, 0.2),
                (Phase::Begin, 0.5, 0.5),
                (Phase::Move, 0.5, 0.2),
            ],
        );
    }

    #[test]
    fn anchor_is_kept_clear_of_the_edges() {
        let mut s = ScrollDrag::default();
        let steps = s.step(0.0, 0.0, Some((0.0, 1.0)), (1000, 1000));
        assert_eq!(steps[0], (Phase::Begin, EDGE_MARGIN, 1.0 - EDGE_MARGIN));
    }

    #[test]
    fn lift_ends_an_active_drag_once() {
        let mut s = ScrollDrag::default();
        s.step(0.0, 100.0, Some((0.5, 0.5)), (1000, 1000));
        same(s.lift().into_iter().collect(), vec![(Phase::End, 0.5, 0.4)]);
        assert_eq!(s.lift(), None);
    }
}
