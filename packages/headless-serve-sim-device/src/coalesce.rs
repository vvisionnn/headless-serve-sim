//! Input backlog reduction. When the HID link is slower than the viewer's
//! pointer, sending every queued move makes the finger trail further behind.
//! Runs of moves collapse to their latest sample; every other input
//! (begin/end, buttons, keys, …) is kept in order.

use crate::protocol::{Input, Phase};

#[derive(PartialEq)]
enum MoveKind {
    Single,
    Double,
}

fn move_kind(input: &Input) -> Option<MoveKind> {
    match input {
        Input::Touch(t) if t.phase == Phase::Move => Some(MoveKind::Single),
        Input::MultiTouch(t) if t.phase == Phase::Move => Some(MoveKind::Double),
        _ => None,
    }
}

pub fn coalesce(batch: Vec<Input>) -> Vec<Input> {
    let mut out: Vec<Input> = Vec::with_capacity(batch.len());
    for input in batch {
        if let (Some(kind), Some(last)) = (move_kind(&input), out.last_mut())
            && move_kind(last) == Some(kind)
        {
            *last = input;
            continue;
        }
        out.push(input);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Button, MultiTouch, Touch};

    fn touch(phase: Phase, x: f64) -> Input {
        Input::Touch(Touch {
            phase,
            x,
            y: 0.5,
            interface_space: true,
        })
    }

    fn pinch(phase: Phase, x: f64) -> Input {
        Input::MultiTouch(MultiTouch {
            phase,
            points: [(x, 0.5), (1.0 - x, 0.5)],
            interface_space: true,
        })
    }

    #[test]
    fn collapses_a_run_of_moves_to_the_latest() {
        let out = coalesce(vec![
            touch(Phase::Begin, 0.1),
            touch(Phase::Move, 0.2),
            touch(Phase::Move, 0.3),
            touch(Phase::Move, 0.4),
            touch(Phase::End, 0.4),
        ]);
        assert_eq!(
            out,
            vec![
                touch(Phase::Begin, 0.1),
                touch(Phase::Move, 0.4),
                touch(Phase::End, 0.4)
            ]
        );
    }

    #[test]
    fn keeps_moves_separated_by_other_input() {
        let press = Input::Button(Button::Named("home".into()));
        let out = coalesce(vec![touch(Phase::Move, 0.2), press.clone(), touch(Phase::Move, 0.3)]);
        assert_eq!(out, vec![touch(Phase::Move, 0.2), press, touch(Phase::Move, 0.3)]);
    }

    #[test]
    fn does_not_merge_single_and_two_finger_moves() {
        let out = coalesce(vec![
            touch(Phase::Move, 0.2),
            pinch(Phase::Move, 0.3),
            pinch(Phase::Move, 0.35),
        ]);
        assert_eq!(out, vec![touch(Phase::Move, 0.2), pinch(Phase::Move, 0.35)]);
    }
}
