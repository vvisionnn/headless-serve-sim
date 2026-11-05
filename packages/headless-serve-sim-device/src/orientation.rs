//! Which way the device's interface is turned, read from its device-control
//! service, and the turn that shows the encoded picture upright.

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use idevice::RemoteXpcClient;
use tokio::sync::{mpsc, watch};

use crate::{ax::InputClock, geometry::Rotation, hub::Hub, link::Link, protocol::Orientation, video::StreamInfo};

const SERVICE: &str = "com.apple.coredevice.devicecontrol";
const FEATURE: &str = "com.apple.coredevice.feature.remote.devicecontrol.orientation";
/// How often the orientation is read while the device is in use (a read is
/// a few milliseconds on the device).
const POLL: Duration = Duration::from_secs(1);
/// An agent that acted this recently is still using the device.
const IN_USE: Duration = Duration::from_secs(30);

/// Whether to keep reading: someone is watching, or acted within [`IN_USE`].
fn in_use(watched: bool, last_use: Option<Instant>, now: Instant) -> bool {
    watched || last_use.is_some_and(|t| now.duration_since(t) < IN_USE)
}

/// The clockwise turn that shows a buffer upright for a device orientation.
/// `buffer_landscape`: the device encodes a landscape buffer in portrait
/// (an iPad) — its picture is already turned a quarter.
pub fn content_rotation(buffer_landscape: bool, device_orientation: &str) -> Rotation {
    let base = if buffer_landscape { 90 } else { 0 };
    let turn = match device_orientation {
        "landscapeLeft" => 270,
        "landscapeRight" => 90,
        "portraitUpsideDown" => 180,
        _ => 0,
    };
    match (base + turn) % 360 {
        90 => Rotation::R90,
        180 => Rotation::R180,
        270 => Rotation::R270,
        _ => Rotation::R0,
    }
}

/// The interface orientation, in the stream config's names, for a device orientation.
pub fn interface_orientation(device_orientation: &str) -> Option<&'static str> {
    match device_orientation {
        "portrait" => Some("portrait"),
        "portraitUpsideDown" => Some("portrait_upside_down"),
        "landscapeLeft" => Some("landscape_right"),
        "landscapeRight" => Some("landscape_left"),
        _ => None,
    }
}

type Xpc = RemoteXpcClient<Box<dyn idevice::ReadWrite>>;

async fn connect(link: &Link) -> Result<Xpc, String> {
    let stream = link.connect_service(SERVICE).await?;
    let mut xpc = RemoteXpcClient::new(Box::new(stream) as Box<dyn idevice::ReadWrite>)
        .await
        .map_err(|e| format!("device control: {e:?}"))?;
    xpc.do_handshake().await.map_err(|e| format!("device control: {e:?}"))?;
    Ok(xpc)
}

/// The device orientation that turns the interface to `o` (UIKit mirrors
/// the landscape names between the two).
pub fn device_orientation(o: Orientation) -> &'static str {
    match o {
        Orientation::Portrait => "portrait",
        Orientation::PortraitUpsideDown => "portraitUpsideDown",
        Orientation::LandscapeLeft => "landscapeRight",
        Orientation::LandscapeRight => "landscapeLeft",
    }
}

/// Send an orientation request; the reply carries the device's non-flat
/// orientation (what the interface follows).
async fn request(xpc: &mut Xpc, name: &str, argument: plist::Value) -> Result<String, String> {
    let mut payload = plist::Dictionary::new();
    payload.insert(name.into(), argument);
    let mut request = plist::Dictionary::new();
    request.insert("featureIdentifier".into(), FEATURE.into());
    request.insert("messageType".into(), "OrientationRequest".into());
    request.insert("payload".into(), plist::Value::Dictionary(payload));
    xpc.send_object(plist::Value::Dictionary(request), true)
        .await
        .map_err(|e| format!("{e:?}"))?;
    let reply = xpc.recv().await.map_err(|e| format!("{e:?}"))?;
    reply
        .as_dictionary()
        .and_then(|d| d.get("currentDeviceNonFlatOrientation"))
        .and_then(|v| v.as_string())
        .map(str::to_string)
        .ok_or_else(|| "no orientation in the reply".into())
}

/// Keep `rotation` and `interface` current: read once, then every second
/// while the device is in use, and at once when use resumes. Turn the
/// device when asked to.
pub async fn run(
    link: Link,
    hub: Hub,
    activity: Arc<InputClock>,
    mut turns: mpsc::UnboundedReceiver<Orientation>,
    mut info: watch::Receiver<StreamInfo>,
    rotation: watch::Sender<Rotation>,
    interface: watch::Sender<&'static str>,
) {
    let mut xpc: Option<Xpc> = None;
    let mut device = String::from("portrait");
    let mut wanted: Option<Orientation> = None;
    loop {
        if xpc.is_none() {
            match connect(&link).await {
                Ok(c) => xpc = Some(c),
                Err(e) => eprintln!("[orientation] {e}"),
            }
        }
        if let Some(c) = xpc.as_mut() {
            let reply = match wanted.take() {
                Some(o) => {
                    let mut to = plist::Dictionary::new();
                    to.insert("_0".into(), device_orientation(o).into());
                    request(c, "changeOrientation", plist::Value::Dictionary(to)).await
                }
                None => request(c, "currentOrientation", plist::Value::Dictionary(Default::default())).await,
            };
            match reply {
                Ok(o) => device = o,
                Err(e) => {
                    eprintln!("[orientation] request failed: {e}");
                    xpc = None;
                }
            }
        }
        // The turn depends on the buffer's shape; until a picture has come
        // in, publishing one would only be a guess.
        let shape = {
            let i = info.borrow_and_update();
            (i.width > 0).then_some(i.width > i.height)
        };
        if let Some(landscape_buffer) = shape {
            rotation.send_if_modified(|r| {
                let next = content_rotation(landscape_buffer, &device);
                std::mem::replace(r, next) != next
            });
        }
        if let Some(name) = interface_orientation(&device) {
            interface.send_if_modified(|n| std::mem::replace(n, name) != name);
        }
        let busy = in_use(hub.has_viewers(), activity.last(), Instant::now());
        tokio::select! {
            o = turns.recv() => match o {
                Some(o) => wanted = Some(o),
                None => return,
            },
            _ = tokio::time::sleep(POLL), if busy => {}
            _ = hub.viewer_joined(), if !busy => {}
            _ = activity.touched(), if !busy => {}
            _ = info.changed() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ipad_buffer_is_turned_by_its_interface_orientation() {
        // Measured on an iPad Pro 11": its display stream is a landscape buffer.
        assert_eq!(content_rotation(true, "portrait"), Rotation::R90);
        assert_eq!(content_rotation(true, "landscapeLeft"), Rotation::R0);
        assert_eq!(content_rotation(true, "landscapeRight"), Rotation::R180);
        assert_eq!(content_rotation(true, "portraitUpsideDown"), Rotation::R270);
    }

    #[test]
    fn a_portrait_buffer_needs_no_turn_in_portrait() {
        assert_eq!(content_rotation(false, "portrait"), Rotation::R0);
        assert_eq!(content_rotation(false, "landscapeRight"), Rotation::R90);
    }

    #[test]
    fn it_keeps_reading_while_anyone_uses_the_device() {
        let t = Instant::now();
        assert!(in_use(true, None, t), "someone is watching");
        assert!(
            in_use(false, Some(t), t + Duration::from_secs(29)),
            "an agent acted recently"
        );
        assert!(!in_use(false, Some(t), t + Duration::from_secs(31)));
        assert!(!in_use(false, None, t));
    }

    #[test]
    fn interface_orientations_set_the_mirrored_device_orientation() {
        use crate::protocol::Orientation::*;
        assert_eq!(device_orientation(LandscapeLeft), "landscapeRight");
        assert_eq!(device_orientation(LandscapeRight), "landscapeLeft");
        assert_eq!(device_orientation(Portrait), "portrait");
        assert_eq!(device_orientation(PortraitUpsideDown), "portraitUpsideDown");
    }

    #[test]
    fn device_orientation_names_map_to_interface_orientations() {
        // UIKit mirrors the landscape names between device and interface.
        assert_eq!(interface_orientation("landscapeLeft"), Some("landscape_right"));
        assert_eq!(interface_orientation("landscapeRight"), Some("landscape_left"));
        assert_eq!(interface_orientation("portrait"), Some("portrait"));
        assert_eq!(interface_orientation("faceUp"), None);
    }
}
