//! The connection to one physical device: usbmuxd → CoreDeviceProxy →
//! userspace tunnel → RemoteServiceDiscovery. Every service client is opened
//! through a [`Link`], which is cheap to clone into each task.

use idevice::{
    IdeviceService, RsdService,
    core_device_proxy::CoreDeviceProxy,
    rsd::RsdHandshake,
    tcp::handle::{AdapterHandle, StreamHandle},
    usbmuxd::{Connection, UsbmuxdAddr, UsbmuxdConnection, UsbmuxdDevice},
};

#[derive(Clone)]
pub struct Link {
    pub adapter: AdapterHandle,
    rsd: RsdHandshake,
    pub wired: bool,
}

impl Link {
    pub async fn connect(udid: &str) -> Result<Self, String> {
        let mut mux = UsbmuxdConnection::default()
            .await
            .map_err(|e| format!("usbmuxd is not reachable: {e:?}"))?;
        let devices = mux
            .get_devices()
            .await
            .map_err(|e| format!("usbmuxd device list failed: {e:?}"))?;
        // Prefer the cable when the device is reachable both ways.
        let pick = |want_usb: bool| -> Option<&UsbmuxdDevice> {
            devices
                .iter()
                .find(|d| d.udid == udid && (d.connection_type == Connection::Usb) == want_usb)
        };
        let dev = pick(true)
            .or_else(|| pick(false))
            .ok_or_else(|| format!("device {udid} is not connected"))?;
        let wired = dev.connection_type == Connection::Usb;
        let provider = dev.to_provider(
            UsbmuxdAddr::from_env_var().map_err(|e| format!("{e:?}"))?,
            "headless-serve-sim",
        );
        let proxy = CoreDeviceProxy::connect(&provider)
            .await
            .map_err(|e| format!("CoreDevice tunnel failed: {e:?}"))?;
        let rsd_port = proxy.tunnel_info().server_rsd_port;
        let mut adapter = proxy
            .create_software_tunnel()
            .map_err(|e| format!("tunnel setup failed: {e:?}"))?
            .to_async_handle();
        let stream = adapter
            .connect(rsd_port)
            .await
            .map_err(|e| format!("RSD connect failed: {e:?}"))?;
        let rsd = RsdHandshake::new(stream)
            .await
            .map_err(|e| format!("RSD handshake failed: {e:?}"))?;
        Ok(Link { adapter, rsd, wired })
    }

    /// Open a fresh connection to an RSD service.
    pub async fn open<T: RsdService + Send + 'static>(&self) -> Result<T, String> {
        let mut adapter = self.adapter.clone();
        let mut rsd = self.rsd.clone();
        T::connect_rsd(&mut adapter, &mut rsd)
            .await
            .map_err(|e| format!("{}: {e:?}", T::rsd_service_name()))
    }

    /// Open a raw stream to an RSD service that speaks its own protocol.
    pub async fn connect_service(&self, name: &str) -> Result<StreamHandle, String> {
        let port = self
            .rsd
            .services
            .get(name)
            .ok_or_else(|| format!("{name} is not offered by this device"))?
            .port;
        self.adapter
            .clone()
            .connect(port)
            .await
            .map_err(|e| format!("{name}: {e}"))
    }
}
