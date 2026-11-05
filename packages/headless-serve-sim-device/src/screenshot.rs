//! Screenshots from the device's screen-capture service, as PNG (the device
//! rejects other formats). The capture connection is kept between shots.

use idevice::core_device::{ImageFormat, ScreenCaptureServiceClient};
use tokio::sync::{mpsc, oneshot};

use crate::link::Link;

type Rw = Box<dyn idevice::ReadWrite + 'static>;
pub type Request = oneshot::Sender<Result<Vec<u8>, String>>;

pub async fn run(link: Link, mut requests: mpsc::UnboundedReceiver<Request>) {
    let mut client: Option<ScreenCaptureServiceClient<Rw>> = None;
    while let Some(reply) = requests.recv().await {
        let mut result = Err(String::new());
        // A kept connection may have gone stale; retry once on a fresh one.
        for _ in 0..2 {
            if client.is_none() {
                match link.open::<ScreenCaptureServiceClient<Rw>>().await {
                    Ok(c) => client = Some(c),
                    Err(e) => {
                        result = Err(e);
                        break;
                    }
                }
            }
            match client.as_mut().unwrap().take_screenshot(None, ImageFormat::Png).await {
                Ok(png) => {
                    result = Ok(png);
                    break;
                }
                Err(e) => {
                    client = None;
                    result = Err(format!("screenshot failed: {e:?}"));
                }
            }
        }
        let _ = reply.send(result);
    }
}
