use crate::{
    CHUNK, Cleanup, accept,
    command::{MAX_OPTIONS, Options},
    finish, refuse, supervisor, write,
};
use bytes::{BufMut, Bytes, BytesMut};
use h2::{Reason, RecvStream, SendStream, server::SendResponse};
use http::Request;
use serde_json::json;
use std::{future::poll_fn, io, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
    process::{Child, ChildStderr, ChildStdin, ChildStdout},
    time::timeout,
};

struct Input {
    stream: RecvStream,
    chunk: Bytes,
}

impl Input {
    async fn take(&mut self, count: usize, buf: &mut Vec<u8>) -> Result<bool, h2::Error> {
        while buf.len() < count {
            if self.chunk.is_empty() {
                let Some(part) = self.stream.data().await else {
                    return Ok(false);
                };
                self.chunk = part?;
            }
            let n = self.chunk.len().min(count - buf.len());
            buf.extend_from_slice(&self.chunk.split_to(n));
            self.stream.flow_control().release_capacity(n)?;
        }
        Ok(true)
    }

    async fn metadata(&mut self, buf: &mut Vec<u8>) -> Result<Option<Options>, h2::Error> {
        if !self.take(4, buf).await? {
            return Ok(None);
        }
        let length = u32::from_be_bytes(buf[..].try_into().unwrap()) as usize;
        if !(1..=MAX_OPTIONS).contains(&length) || !self.take(4 + length, buf).await? {
            return Ok(None);
        }
        Ok(Options::decode(&buf[4..]))
    }

    async fn feed(mut self, mut pipe: ChildStdin, metadata: &[u8]) -> Result<(), h2::Error> {
        pipe.write_all(metadata)
            .await
            .map_err(|_| Reason::INTERNAL_ERROR)?;
        loop {
            match pipe.write_all(&self.chunk).await {
                Err(e) if e.kind() == io::ErrorKind::BrokenPipe => return Ok(()),
                Err(_) => return Err(Reason::INTERNAL_ERROR.into()),
                Ok(()) => self
                    .stream
                    .flow_control()
                    .release_capacity(self.chunk.len())?,
            }
            let Some(next) = self.stream.data().await else {
                return Ok(());
            };
            self.chunk = next?;
        }
    }
}

fn record(tag: u8, data: &[u8]) -> Bytes {
    let mut frame = BytesMut::with_capacity(5 + data.len());
    frame.put_u8(tag);
    frame.put_u32(data.len() as u32);
    frame.put_slice(data);
    frame.freeze()
}

async fn drain(
    mut stdout: ChildStdout,
    mut stderr: ChildStderr,
    control: &mut UnixStream,
    output: &mut SendStream<Bytes>,
) -> Result<Vec<u8>, h2::Error> {
    let mut out = [0; CHUNK];
    let mut err = [0; CHUNK];
    let mut status = Vec::new();
    let mut exited = false;
    let mut open = [true, true];
    while !exited || open[0] || open[1] {
        let (tag, n, buffer) = tokio::select! {
            reset = poll_fn(|cx| output.poll_reset(cx)) => return Err(reset?.into()),
            result = control.read_to_end(&mut status), if !exited => {
                if result.is_err() || status.is_empty() {
                    return Err(Reason::INTERNAL_ERROR.into());
                }
                exited = true;
                continue;
            }
            n = stdout.read(&mut out), if open[0] => (1, n, &out),
            n = stderr.read(&mut err), if open[1] => (2, n, &err),
        };
        let n = n.map_err(|_| Reason::INTERNAL_ERROR)?;
        if n == 0 {
            open[tag - 1] = false;
            continue;
        }
        output.reserve_capacity(n + 5);
        let Some(room) = poll_fn(|cx| output.poll_capacity(cx)).await else {
            return Err(Reason::CANCEL.into());
        };
        room?;
        output.send_data(record(tag as u8, &buffer[..n]), false)?;
    }
    control
        .write_u8(b'+')
        .await
        .map_err(|_| Reason::INTERNAL_ERROR)?;
    Ok(status)
}

async fn exchange(
    input: Input,
    metadata: &[u8],
    worker: &mut Child,
    mut control: UnixStream,
    output: &mut SendStream<Bytes>,
) -> Result<Vec<u8>, h2::Error> {
    let feed = input.feed(worker.stdin.take().unwrap(), metadata);
    let drain = drain(
        worker.stdout.take().unwrap(),
        worker.stderr.take().unwrap(),
        &mut control,
        output,
    );
    tokio::select! {
        status = drain => status,
        Err(error) = feed => Err(error),
    }
}

async fn respond(mut output: SendStream<Bytes>, status: &[u8]) -> Result<(), h2::Error> {
    write(&mut output, record(3, status)).await?;
    finish(output, true)
}

pub async fn handle(request: Request<RecvStream>, reply: SendResponse<Bytes>) -> Cleanup {
    if request.uri().path() != "/exec" {
        let _ = refuse(request, reply).await;
        return Cleanup::Confirmed;
    }
    let Ok(mut output) = accept(reply) else {
        return Cleanup::Confirmed;
    };
    let mut input = Input {
        stream: request.into_body(),
        chunk: Bytes::new(),
    };
    let mut metadata = Vec::new();
    let options = match input.metadata(&mut metadata).await {
        Err(_) => return Cleanup::Confirmed,
        Ok(None) => {
            let _ = respond(output, br#"{"_tag":"NotStarted","reason":"invalid"}"#).await;
            return Cleanup::Confirmed;
        }
        Ok(Some(options)) => options,
    };
    let limit = options
        .timeout_seconds
        .map(Duration::from_secs)
        .unwrap_or(Duration::MAX);
    drop(options);
    let Ok((mut worker, control)) = supervisor::start() else {
        let _ = respond(output, br#"{"_tag":"NotStarted","reason":"spawn"}"#).await;
        return Cleanup::Confirmed;
    };
    let result = timeout(
        limit,
        exchange(input, &metadata, &mut worker, control, &mut output),
    )
    .await;
    let confirmed = worker.wait().await.is_ok_and(|s| s.success());
    match result {
        Err(_) => {
            let status = json!({"_tag":"TimedOut","confirmed":confirmed});
            let _ = respond(output, status.to_string().as_bytes()).await;
        }
        Ok(Ok(status)) if confirmed => {
            let _ = respond(output, &status).await;
        }
        _ => {}
    }
    if confirmed {
        Cleanup::Confirmed
    } else {
        Cleanup::Unconfirmed
    }
}
