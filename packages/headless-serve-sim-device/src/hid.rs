//! Input to the device. One touchscreen connection and one buttons/keyboard
//! connection stay open for the helper's lifetime, so an action costs one
//! message, not a connection setup — and no screen stream is needed: the
//! device accepts touches as soon as backboardd has matched the touchscreen.

use std::time::Duration;

use idevice::core_device::hid::{
    ButtonState, IndigoHidClient, TOUCHSCREEN_STATE_CONTACT, TOUCHSCREEN_STATE_RELEASE, TouchscreenContact,
    UniversalHidServiceClient,
};
use tokio::sync::{mpsc, watch};

use crate::{
    buttons,
    coalesce::coalesce,
    geometry::{Rotation, to_digitizer, to_hid},
    link::Link,
    protocol::{Button, ButtonPhase, Input, Phase},
    scroll::{ScrollDrag, Step},
    video::StreamInfo,
};

type Rw = Box<dyn idevice::ReadWrite + 'static>;

/// backboardd matches a new touchscreen service within ~50 ms; touches sent
/// before that are dropped as coming from an unsupported service.
const TOUCH_SETTLE: Duration = Duration::from_millis(120);
/// The wheel counts as idle, and the scroll finger lifts, after this long.
const SCROLL_IDLE: Duration = Duration::from_millis(100);

struct Conn {
    touch: UniversalHidServiceClient<Rw>,
    indigo: IndigoHidClient<Rw>,
}

async fn connect(link: &Link) -> Result<Conn, String> {
    let touch = link.open::<UniversalHidServiceClient<Rw>>().await?;
    let indigo = link.open::<IndigoHidClient<Rw>>().await?;
    tokio::time::sleep(TOUCH_SETTLE).await;
    Ok(Conn { touch, indigo })
}

pub async fn run(
    link: Link,
    mut inputs: mpsc::UnboundedReceiver<Input>,
    rotation: watch::Receiver<Rotation>,
    info: watch::Receiver<StreamInfo>,
    keyframe: impl Fn() + 'static,
    ready: watch::Sender<bool>,
) {
    let mut conn: Option<Conn> = None;
    let mut scroll = ScrollDrag::default();
    let mut lift_at: Option<tokio::time::Instant> = None;
    loop {
        let Some(c) = conn.as_mut() else {
            match connect(&link).await {
                Ok(c) => {
                    conn = Some(c);
                    ready.send_replace(true);
                    eprintln!("[hid] ready");
                }
                Err(e) => {
                    ready.send_replace(false);
                    eprintln!("[hid] connect failed: {e}");
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            }
            continue;
        };
        let first = tokio::select! {
            input = inputs.recv() => match input {
                Some(i) => i,
                None => return,
            },
            _ = sleep_until(lift_at), if lift_at.is_some() => {
                lift_at = None;
                let rot = turn(&info, &rotation);
                if let Some(step) = scroll.lift()
                    && let Err(e) = send_steps(c, vec![step], rot).await {
                        fail(&ready, &mut conn, e);
                    }
                continue;
            }
        };
        let mut batch = vec![first];
        while let Ok(more) = inputs.try_recv() {
            batch.push(more);
        }
        // Read now, not before waiting: the device may have turned meanwhile.
        let rot = turn(&info, &rotation);

        for input in coalesce(batch) {
            let result = match input {
                Input::RequestKeyframe => {
                    keyframe();
                    Ok(())
                }
                Input::Scroll { dx, dy, anchor } => {
                    let size = {
                        let i = info.borrow();
                        (i.width, i.height)
                    };
                    lift_at = Some(tokio::time::Instant::now() + SCROLL_IDLE);
                    send_steps(c, scroll.step(dx, dy, anchor, size), rot).await
                }
                other => {
                    // Any other input ends a scroll first, so a tap during the
                    // wheel's momentum never overlaps the scroll finger.
                    lift_at = None;
                    match send_steps(c, scroll.lift().into_iter().collect(), rot).await {
                        Ok(()) => apply(c, other, rot).await,
                        Err(e) => Err(e),
                    }
                }
            };
            if let Err(e) = result {
                fail(&ready, &mut conn, e);
                break;
            }
        }
    }
}

async fn sleep_until(at: Option<tokio::time::Instant>) {
    if let Some(at) = at {
        tokio::time::sleep_until(at).await;
    }
}

fn fail(ready: &watch::Sender<bool>, conn: &mut Option<Conn>, e: String) {
    eprintln!("[hid] send failed, reconnecting: {e}");
    ready.send_replace(false);
    *conn = None;
}

/// The turns from the buffer to the digitizer (`base`) and to the interface (`content`).
#[derive(Clone, Copy)]
struct Turn {
    base: Rotation,
    content: Rotation,
}

fn turn(info: &watch::Receiver<StreamInfo>, rotation: &watch::Receiver<Rotation>) -> Turn {
    Turn {
        base: info.borrow().base(),
        content: *rotation.borrow(),
    }
}

fn point(x: f64, y: f64, interface_space: bool, rot: Turn) -> (u16, u16) {
    let (x, y) = to_digitizer(x, y, interface_space, rot.base, rot.content);
    (to_hid(x), to_hid(y))
}

async fn send_steps(c: &mut Conn, steps: Vec<Step>, rot: Turn) -> Result<(), String> {
    for (phase, x, y) in steps {
        let (x, y) = point(x, y, false, rot);
        let state = if phase == Phase::End {
            TOUCHSCREEN_STATE_RELEASE
        } else {
            TOUCHSCREEN_STATE_CONTACT
        };
        c.touch
            .send_touchscreen(state, x, y, None)
            .await
            .map_err(|e| format!("{e:?}"))?;
    }
    Ok(())
}

async fn press(c: &mut Conn, page: u64, usage: u64, hold_ms: u64) -> Result<(), idevice::IdeviceError> {
    c.indigo.send_button(page, usage, ButtonState::Down).await?;
    tokio::time::sleep(Duration::from_millis(hold_ms)).await;
    c.indigo.send_button(page, usage, ButtonState::Up).await
}

async fn apply(c: &mut Conn, input: Input, rot: Turn) -> Result<(), String> {
    let e = |e: idevice::IdeviceError| format!("{e:?}");
    match input {
        Input::Touch(t) => {
            let (x, y) = point(t.x, t.y, t.interface_space, rot);
            let state = if t.phase == Phase::End {
                TOUCHSCREEN_STATE_RELEASE
            } else {
                TOUCHSCREEN_STATE_CONTACT
            };
            c.touch.send_touchscreen(state, x, y, None).await.map_err(e)?;
        }
        Input::MultiTouch(t) => {
            let touching = t.phase != Phase::End;
            let contacts: Vec<TouchscreenContact> = t
                .points
                .iter()
                .enumerate()
                .map(|(i, &(px, py))| {
                    let (x, y) = point(px, py, t.interface_space, rot);
                    TouchscreenContact {
                        identity: i as u8,
                        touching,
                        x,
                        y,
                    }
                })
                .collect();
            c.touch.send_multitouch(&contacts, None).await.map_err(e)?;
        }
        Input::Button(Button::Named(name)) => {
            let Some(seq) = buttons::press_sequence(&name) else {
                return Ok(());
            };
            for (i, p) in seq.iter().enumerate() {
                if i > 0 {
                    tokio::time::sleep(Duration::from_millis(buttons::DOUBLE_PRESS_GAP_MS)).await;
                }
                press(c, p.page, p.usage, p.hold_ms).await.map_err(e)?;
            }
        }
        Input::Button(Button::Usage { page, usage, phase }) => {
            let (page, usage) = (page as u64, usage as u64);
            match phase {
                ButtonPhase::Down => c.indigo.send_button(page, usage, ButtonState::Down).await.map_err(e)?,
                ButtonPhase::Up => c.indigo.send_button(page, usage, ButtonState::Up).await.map_err(e)?,
                ButtonPhase::Press => press(c, page, usage, 80).await.map_err(e)?,
            }
        }
        Input::Key { down, usage } => {
            let state = if down { ButtonState::Down } else { ButtonState::Up };
            c.indigo.send_keyboard(usage as u64, state).await.map_err(e)?;
        }
        Input::Scroll { .. } | Input::Orientation(_) | Input::SoftwareKeyboard | Input::RequestKeyframe => {}
    }
    Ok(())
}
