//! `headless-serve-sim-device list`: the physical devices usbmuxd can reach,
//! as JSON, so the CLI can discover phones without Xcode.

use std::time::Duration;

use idevice::{
    IdeviceService,
    lockdown::LockdownClient,
    provider::IdeviceProvider,
    usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection},
};
use serde_json::{Value, json};

/// A device unreachable this long (asleep on Wi-Fi, mid-pairing) is listed
/// without details rather than holding up the list.
const DETAILS_TIMEOUT: Duration = Duration::from_secs(3);

/// One sighting of a device over one transport.
pub struct Seen {
    pub udid: String,
    pub wired: bool,
    pub name: Option<String>,
    pub model: Option<String>,
    pub os_version: Option<String>,
}

/// One entry per device, connection "usb" when any sighting was wired.
pub fn listing(seen: Vec<Seen>) -> Value {
    let mut merged: Vec<Seen> = Vec::new();
    for s in seen {
        match merged.iter_mut().find(|m| m.udid == s.udid) {
            Some(m) => {
                m.wired |= s.wired;
                m.name = m.name.take().or(s.name);
                m.model = m.model.take().or(s.model);
                m.os_version = m.os_version.take().or(s.os_version);
            }
            None => merged.push(s),
        }
    }
    Value::Array(
        merged
            .into_iter()
            .map(|m| {
                json!({
                    "udid": m.udid,
                    "name": m.name,
                    "model": m.model,
                    "osVersion": m.os_version,
                    "connection": if m.wired { "usb" } else { "network" },
                })
            })
            .collect(),
    )
}

async fn details(provider: &dyn IdeviceProvider) -> Option<(Option<String>, Option<String>, Option<String>)> {
    let mut lockdown = LockdownClient::connect(provider).await.ok()?;
    let pairing = provider.get_pairing_file().await.ok()?;
    lockdown.start_session(&pairing).await.ok()?;
    let mut get = async |key: &str| {
        lockdown
            .get_value(Some(key), None)
            .await
            .ok()
            .and_then(|v| v.as_string().map(str::to_string))
    };
    let name = get("DeviceName").await;
    let model = get("ProductType").await;
    let os = get("ProductVersion").await;
    Some((name, model, os))
}

pub async fn run() -> Result<(), String> {
    let mut mux = UsbmuxdConnection::default()
        .await
        .map_err(|e| format!("usbmuxd is not reachable: {e:?}"))?;
    let devices = mux
        .get_devices()
        .await
        .map_err(|e| format!("usbmuxd device list failed: {e:?}"))?;
    let addr = UsbmuxdAddr::from_env_var().map_err(|e| format!("{e:?}"))?;
    let seen = futures_util::future::join_all(devices.iter().map(async |d| {
        let provider = d.to_provider(addr.clone(), "headless-serve-sim");
        let (name, model, os_version) = tokio::time::timeout(DETAILS_TIMEOUT, details(&provider))
            .await
            .ok()
            .flatten()
            .unwrap_or_default();
        Seen {
            udid: d.udid.clone(),
            wired: d.connection_type == Connection::Usb,
            name,
            model,
            os_version,
        }
    }))
    .await;
    println!("{}", listing(seen));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn seen(udid: &str, wired: bool, name: &str) -> Seen {
        Seen {
            udid: udid.into(),
            wired,
            name: Some(name.into()),
            model: Some("iPad16,3".into()),
            os_version: Some("27.2".into()),
        }
    }

    #[test]
    fn a_device_reachable_both_ways_is_listed_once_as_usb() {
        let out = listing(vec![
            seen("A", false, "iPad"),
            seen("A", true, "iPad"),
            seen("B", false, "iPhone"),
        ]);
        assert_eq!(
            out,
            json!([
                {"udid": "A", "name": "iPad", "model": "iPad16,3", "osVersion": "27.2", "connection": "usb"},
                {"udid": "B", "name": "iPhone", "model": "iPad16,3", "osVersion": "27.2", "connection": "network"},
            ])
        );
    }

    #[test]
    fn details_from_either_path_fill_gaps() {
        let wired_unpaired = Seen {
            udid: "A".into(),
            wired: true,
            name: None,
            model: None,
            os_version: None,
        };
        let out = listing(vec![wired_unpaired, seen("A", false, "iPad")]);
        assert_eq!(out[0]["name"], "iPad");
        assert_eq!(out[0]["connection"], "usb");
    }
}
