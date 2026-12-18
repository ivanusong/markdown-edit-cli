use super::{Frame, Kind};
use bytes::Bytes;
use std::sync::Arc;
use tokio::sync::{mpsc, Semaphore};

const WINDOW: usize = 8;
const BATCH: usize = WINDOW / 2;

/// The tunnel reader owns Route. Only the stream's producer waits for credit.
pub struct Route {
    queue: mpsc::Sender<Frame>,
    credit: Arc<Semaphore>,
}
pub struct Outbox {
    stream: u32,
    tx: mpsc::Sender<Frame>,
    credit: Arc<Semaphore>,
}
pub struct Inbox {
    stream: u32,
    tx: mpsc::Sender<Frame>,
    rx: mpsc::Receiver<Frame>,
    consumed: usize,
}

pub fn flow(stream: u32, tx: &mpsc::Sender<Frame>) -> (Route, Outbox, Inbox) {
    // Response and End can arrive together with a full data window.
    let (queue, rx) = mpsc::channel(WINDOW + 2);
    let credit = Arc::new(Semaphore::new(WINDOW));
    (
        Route {
            queue,
            credit: credit.clone(),
        },
        Outbox {
            stream,
            tx: tx.clone(),
            credit,
        },
        Inbox {
            stream,
            tx: tx.clone(),
            rx,
            consumed: 0,
        },
    )
}

impl Route {
    pub fn dispatch(&self, frame: Frame) -> bool {
        if matches!(frame, Frame::WindowUpdate { .. }) {
            if self.credit.available_permits() > WINDOW - BATCH {
                return false;
            }
            self.credit.add_permits(BATCH);
            return true;
        }
        // An early HTTP response can close the request inbox while the reply is still in flight.
        !matches!(
            self.queue.try_send(frame),
            Err(mpsc::error::TrySendError::Full(_))
        )
    }
}
impl Drop for Route {
    fn drop(&mut self) {
        self.credit.close();
    }
}

impl Outbox {
    pub async fn data(&self, kind: Kind, bytes: Bytes) -> Result<(), &'static str> {
        for frame in Frame::data(self.stream, kind, bytes) {
            self.credit
                .acquire()
                .await
                .map_err(|_| "stream closed")?
                .forget();
            self.tx.send(frame).await.map_err(|_| "tunnel closed")?;
        }
        Ok(())
    }
}
impl Inbox {
    pub async fn recv(&mut self) -> Option<Frame> {
        // Acknowledge before the next read, so cancellation in select! cannot lose data.
        if self.consumed == BATCH {
            self.tx
                .send(Frame::WindowUpdate {
                    stream: self.stream,
                })
                .await
                .ok()?;
            self.consumed = 0;
        }
        let frame = self.rx.recv().await?;
        if matches!(frame, Frame::Data(..)) {
            self.consumed += 1;
        }
        Some(frame)
    }
}
