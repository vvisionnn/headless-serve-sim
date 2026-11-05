//! Viewer → helper input over `/ws`: `[tag:u8][JSON]`, the same messages the
//! simulator helper accepts (see SimStreamHelper/Protocol.swift).

use serde::Deserialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Begin,
    Move,
    End,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Touch {
    pub phase: Phase,
    /// Normalized 0..1.
    pub x: f64,
    pub y: f64,
    /// Upright in the current interface orientation; otherwise raw panel space.
    pub interface_space: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MultiTouch {
    pub phase: Phase,
    pub points: [(f64, f64); 2],
    pub interface_space: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ButtonPhase {
    Down,
    Up,
    Press,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Button {
    Named(String),
    Usage { page: u32, usage: u32, phase: ButtonPhase },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Orientation {
    Portrait,
    PortraitUpsideDown,
    LandscapeLeft,
    LandscapeRight,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Input {
    Touch(Touch),
    MultiTouch(MultiTouch),
    Button(Button),
    Key {
        down: bool,
        usage: u32,
    },
    Orientation(Orientation),
    Scroll {
        dx: f64,
        dy: f64,
        anchor: Option<(f64, f64)>,
    },
    RequestKeyframe,
    SoftwareKeyboard,
}

#[derive(Deserialize)]
struct TouchJson {
    r#type: String,
    x: f64,
    y: f64,
    space: Option<String>,
}

#[derive(Deserialize)]
struct MultiTouchJson {
    r#type: String,
    x1: f64,
    y1: f64,
    x2: f64,
    y2: f64,
    space: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ButtonJson {
    button: Option<String>,
    usage_page: Option<u32>,
    usage: Option<u32>,
    phase: Option<String>,
}

#[derive(Deserialize)]
struct KeyJson {
    r#type: String,
    usage: u32,
}

#[derive(Deserialize)]
struct OrientationJson {
    orientation: String,
}

#[derive(Deserialize)]
struct ScrollJson {
    dx: f64,
    dy: f64,
    x: Option<f64>,
    y: Option<f64>,
}

fn phase(s: &str) -> Option<Phase> {
    match s {
        "begin" => Some(Phase::Begin),
        "move" => Some(Phase::Move),
        "end" => Some(Phase::End),
        _ => None,
    }
}

/// Decode one input message. Unknown tags and malformed bodies are ignored,
/// as the simulator helper does, so a newer viewer never breaks an older helper.
pub fn decode(msg: &[u8]) -> Option<Input> {
    let (&tag, body) = msg.split_first()?;
    Some(match tag {
        0x03 => {
            let t: TouchJson = serde_json::from_slice(body).ok()?;
            Input::Touch(Touch {
                phase: phase(&t.r#type)?,
                x: t.x,
                y: t.y,
                interface_space: t.space.as_deref() == Some("interface"),
            })
        }
        0x04 => {
            let b: ButtonJson = serde_json::from_slice(body).ok()?;
            match (b.usage_page, b.usage) {
                (Some(page), Some(usage)) => Input::Button(Button::Usage {
                    page,
                    usage,
                    phase: match b.phase.as_deref() {
                        Some("down") => ButtonPhase::Down,
                        Some("up") => ButtonPhase::Up,
                        _ => ButtonPhase::Press,
                    },
                }),
                _ => Input::Button(Button::Named(b.button?)),
            }
        }
        0x05 => {
            let t: MultiTouchJson = serde_json::from_slice(body).ok()?;
            Input::MultiTouch(MultiTouch {
                phase: phase(&t.r#type)?,
                points: [(t.x1, t.y1), (t.x2, t.y2)],
                interface_space: t.space.as_deref() == Some("interface"),
            })
        }
        0x06 => {
            let k: KeyJson = serde_json::from_slice(body).ok()?;
            Input::Key {
                down: k.r#type == "down",
                usage: k.usage,
            }
        }
        0x07 => {
            let o: OrientationJson = serde_json::from_slice(body).ok()?;
            Input::Orientation(match o.orientation.as_str() {
                "portrait" => Orientation::Portrait,
                "portrait_upside_down" => Orientation::PortraitUpsideDown,
                "landscape_left" => Orientation::LandscapeLeft,
                "landscape_right" => Orientation::LandscapeRight,
                _ => return None,
            })
        }
        0x0B => Input::RequestKeyframe,
        0x0D => {
            let s: ScrollJson = serde_json::from_slice(body).ok()?;
            Input::Scroll {
                dx: s.dx,
                dy: s.dy,
                anchor: s.x.zip(s.y),
            }
        }
        0x0E => Input::SoftwareKeyboard,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(tag: u8, json: &str) -> Vec<u8> {
        let mut v = vec![tag];
        v.extend_from_slice(json.as_bytes());
        v
    }

    #[test]
    fn decodes_interface_space_touch() {
        let input = decode(&msg(0x03, r#"{"type":"move","x":0.25,"y":0.5,"space":"interface"}"#));
        assert_eq!(
            input,
            Some(Input::Touch(Touch {
                phase: Phase::Move,
                x: 0.25,
                y: 0.5,
                interface_space: true
            }))
        );
    }

    #[test]
    fn touch_without_space_is_raw_panel() {
        let input = decode(&msg(0x03, r#"{"type":"begin","x":0.1,"y":0.9}"#));
        assert!(matches!(
            input,
            Some(Input::Touch(Touch {
                interface_space: false,
                ..
            }))
        ));
    }

    #[test]
    fn decodes_named_and_raw_buttons() {
        assert_eq!(
            decode(&msg(0x04, r#"{"button":"home"}"#)),
            Some(Input::Button(Button::Named("home".into())))
        );
        assert_eq!(
            decode(&msg(0x04, r#"{"usagePage":12,"usage":233,"phase":"down"}"#)),
            Some(Input::Button(Button::Usage {
                page: 12,
                usage: 233,
                phase: ButtonPhase::Down
            }))
        );
    }

    #[test]
    fn decodes_two_finger_touch_and_keys() {
        assert_eq!(
            decode(&msg(
                0x05,
                r#"{"type":"end","x1":0.1,"y1":0.2,"x2":0.3,"y2":0.4,"space":"interface"}"#
            )),
            Some(Input::MultiTouch(MultiTouch {
                phase: Phase::End,
                points: [(0.1, 0.2), (0.3, 0.4)],
                interface_space: true
            }))
        );
        assert_eq!(
            decode(&msg(0x06, r#"{"type":"down","usage":4}"#)),
            Some(Input::Key { down: true, usage: 4 })
        );
    }

    #[test]
    fn decodes_control_messages() {
        assert_eq!(decode(&[0x0B]), Some(Input::RequestKeyframe));
        assert_eq!(
            decode(&msg(0x07, r#"{"orientation":"landscape_left"}"#)),
            Some(Input::Orientation(Orientation::LandscapeLeft))
        );
        assert_eq!(
            decode(&msg(0x0D, r#"{"dx":0,"dy":-40,"x":0.5,"y":0.5}"#)),
            Some(Input::Scroll {
                dx: 0.0,
                dy: -40.0,
                anchor: Some((0.5, 0.5))
            })
        );
    }

    #[test]
    fn ignores_malformed_and_unknown_messages() {
        assert_eq!(decode(&[]), None);
        assert_eq!(decode(&msg(0x03, "{not json")), None);
        assert_eq!(decode(&msg(0x7f, "{}")), None);
    }
}
