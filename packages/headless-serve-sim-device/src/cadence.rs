//! Frame-arrival cadence over the last few seconds, as the helper sees it —
//! the device + transport half of smoothness, before any viewer is involved.

use std::{collections::VecDeque, time::Instant};

/// About ten seconds at 60 fps.
const WINDOW: usize = 600;

#[derive(Default)]
pub struct Cadence {
    last: Option<Instant>,
    intervals_ms: VecDeque<f64>,
}

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct Summary {
    pub count: usize,
    pub p50: f64,
    pub p95: f64,
    pub p99: f64,
    pub max: f64,
    pub over25: usize,
    pub over50: usize,
}

impl Cadence {
    pub fn record(&mut self, at: Instant) {
        if let Some(prev) = self.last.replace(at) {
            if self.intervals_ms.len() == WINDOW {
                self.intervals_ms.pop_front();
            }
            self.intervals_ms.push_back((at - prev).as_secs_f64() * 1000.0);
        }
    }

    /// A new session starts a new run; the gap before it is not a frame interval.
    pub fn restart(&mut self) {
        self.last = None;
    }

    pub fn summary(&self) -> Summary {
        let mut v: Vec<f64> = self.intervals_ms.iter().copied().collect();
        v.sort_by(|a, b| a.total_cmp(b));
        let pct = |p: f64| {
            if v.is_empty() {
                0.0
            } else {
                v[((v.len() - 1) as f64 * p).round() as usize]
            }
        };
        Summary {
            count: v.len(),
            p50: pct(0.5),
            p95: pct(0.95),
            p99: pct(0.99),
            max: v.last().copied().unwrap_or(0.0),
            over25: v.iter().filter(|&&x| x > 25.0).count(),
            over50: v.iter().filter(|&&x| x > 50.0).count(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn summarizes_recorded_intervals() {
        let mut c = Cadence::default();
        let t0 = Instant::now();
        let mut t = t0;
        c.record(t);
        for ms in [16, 17, 16, 30, 60] {
            t += Duration::from_millis(ms);
            c.record(t);
        }
        let s = c.summary();
        assert_eq!(s.count, 5);
        assert!((s.p50 - 17.0).abs() < 0.01);
        assert!((s.max - 60.0).abs() < 0.01);
        assert_eq!((s.over25, s.over50), (2, 1));
    }

    #[test]
    fn restart_skips_the_gap_between_sessions() {
        let mut c = Cadence::default();
        let t0 = Instant::now();
        c.record(t0);
        c.record(t0 + Duration::from_millis(16));
        c.restart();
        c.record(t0 + Duration::from_secs(5));
        assert_eq!(c.summary().count, 1);
    }

    #[test]
    fn keeps_a_bounded_window() {
        let mut c = Cadence::default();
        let mut t = Instant::now();
        for _ in 0..(WINDOW + 50) {
            t += Duration::from_millis(16);
            c.record(t);
        }
        assert_eq!(c.summary().count, WINDOW);
    }
}
