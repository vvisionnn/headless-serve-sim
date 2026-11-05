//! Hardware buttons as consumer-page HID usages the device accepts, with the
//! hold time a person's press takes.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Press {
    pub page: u64,
    pub usage: u64,
    pub hold_ms: u64,
}

const fn consumer(usage: u64, hold_ms: u64) -> Press {
    Press {
        page: 0x0C,
        usage,
        hold_ms,
    }
}

/// Gap between the two presses of a double press, inside iOS's window.
pub const DOUBLE_PRESS_GAP_MS: u64 = 120;

pub fn press_sequence(name: &str) -> Option<Vec<Press>> {
    let home = consumer(0x40, 80);
    Some(match name.replace('-', "_").as_str() {
        "home" => vec![home],
        "app_switcher" => vec![home, home],
        "lock" | "side_button" | "power" => vec![consumer(0x30, 200)],
        "siri" => vec![consumer(0xCF, 1200)],
        "volume_up" => vec![consumer(0xE9, 80)],
        "volume_down" => vec![consumer(0xEA, 80)],
        "mute" => vec![consumer(0xE2, 80)],
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_is_one_short_press() {
        assert_eq!(
            press_sequence("home"),
            Some(vec![Press {
                page: 0x0C,
                usage: 0x40,
                hold_ms: 80
            }])
        );
    }

    #[test]
    fn app_switcher_is_a_double_home_press() {
        let seq = press_sequence("app_switcher").unwrap();
        assert_eq!(seq.len(), 2);
        assert!(seq.iter().all(|p| p.usage == 0x40));
    }

    #[test]
    fn lock_and_side_button_share_the_power_usage() {
        assert_eq!(press_sequence("lock"), press_sequence("side_button"));
        assert_eq!(press_sequence("lock").unwrap()[0].usage, 0x30);
    }

    #[test]
    fn volume_names_accept_both_spellings() {
        assert_eq!(press_sequence("volume_up"), press_sequence("volume-up"));
        assert_eq!(press_sequence("volume_down").unwrap()[0].usage, 0xEA);
    }

    #[test]
    fn unknown_button_is_rejected() {
        assert_eq!(press_sequence("crown"), None);
    }
}
