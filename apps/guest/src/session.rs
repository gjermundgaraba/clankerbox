use bytes::Bytes;
use h2::{
    Ping, PingPong, Reason, RecvStream, SendStream,
    server::{Builder, Connection, SendResponse},
};
use http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode};
use std::error::Error;
use std::future::poll_fn;
use std::io;
use std::pin::pin;
use std::time::Duration;
use tokio::{
    fs::File,
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt, Join, join},
    process::ChildStdin,
    task::{JoinSet, spawn_blocking},
    time::{sleep, timeout},
};

pub enum Cleanup {
    Confirmed,
    Unconfirmed,
}

pub const CHUNK: usize = 16 * 1024;
const STREAMS: u32 = 16;
const HEARTBEAT: Duration = Duration::from_secs(30);

pub fn refuse(mut reply: SendResponse<Bytes>, status: StatusCode) -> Result<(), h2::Error> {
    let mut response = Response::new(());
    *response.status_mut() = status;
    reply.send_response(response, true)?;
    Ok(())
}

pub fn accept(mut reply: SendResponse<Bytes>) -> Result<SendStream<Bytes>, h2::Error> {
    reply.send_response(Response::new(()), false)
}

pub fn outcome(success: bool) -> HeaderMap {
    let mut trailers = HeaderMap::new();
    let outcome = if success { "ok" } else { "failed" };
    trailers.insert("x-outcome", HeaderValue::from_static(outcome));
    trailers
}

pub fn finish(mut output: SendStream<Bytes>, success: bool) -> Result<(), h2::Error> {
    output.send_trailers(outcome(success))
}

pub async fn feed(
    mut stream: RecvStream,
    mut pipe: ChildStdin,
    mut chunk: Bytes,
) -> Result<(), h2::Error> {
    loop {
        match pipe.write_all(&chunk).await {
            Err(e) if e.kind() == io::ErrorKind::BrokenPipe => return Ok(()),
            Err(_) => return Err(Reason::INTERNAL_ERROR.into()),
            Ok(()) => stream.flow_control().release_capacity(chunk.len())?,
        }
        let Some(next) = stream.data().await else {
            return Ok(());
        };
        chunk = next?;
    }
}

pub async fn drain(
    mut pipe: impl AsyncRead + Unpin,
    output: &mut SendStream<Bytes>,
) -> Result<(), h2::Error> {
    let mut buffer = [0; CHUNK];
    loop {
        let n = tokio::select! {
            reset = poll_fn(|cx| output.poll_reset(cx)) => return Err(reset?.into()),
            n = pipe.read(&mut buffer) => n.map_err(|_| Reason::INTERNAL_ERROR)?,
        };
        if n == 0 {
            return Ok(());
        }
        write(output, Bytes::copy_from_slice(&buffer[..n])).await?;
    }
}

pub async fn write(out: &mut SendStream<Bytes>, mut bytes: Bytes) -> Result<(), h2::Error> {
    while !bytes.is_empty() {
        out.reserve_capacity(bytes.len().min(CHUNK));
        let Some(capacity) = poll_fn(|cx| out.poll_capacity(cx)).await else {
            return Err(poll_fn(|cx| out.poll_reset(cx)).await?.into());
        };
        out.send_data(bytes.split_to(capacity?.min(bytes.len())), false)?;
        tokio::task::yield_now().await;
    }
    Ok(())
}

async fn open() -> Result<Connection<Join<File, File>, Bytes>, Box<dyn Error>> {
    let (input, output) = spawn_blocking(super::authorize).await??;
    let pipe = join(File::from_std(input), File::from_std(output));
    Ok(Builder::new()
        .max_concurrent_streams(STREAMS)
        .initial_window_size(32 * 1024)
        .initial_connection_window_size(STREAMS * 65_535)
        .max_send_buffer_size(CHUNK)
        .max_header_list_size(4096)
        .handshake(pipe)
        .await?)
}

async fn heartbeat(mut peer: PingPong) -> Result<(), Box<dyn Error>> {
    loop {
        sleep(HEARTBEAT).await;
        timeout(HEARTBEAT, peer.ping(Ping::opaque())).await??;
    }
}

pub(super) async fn serve<F>(
    handle: impl Fn(Request<RecvStream>, SendResponse<Bytes>) -> F,
) -> Result<(), Box<dyn Error>>
where
    F: Future<Output = Cleanup> + Send + 'static,
{
    let mut connection = timeout(Duration::from_secs(60), open()).await??;
    let mut heartbeat = pin!(heartbeat(connection.ping_pong().unwrap()));
    let mut operations = JoinSet::new();
    let mut clean = true;
    let result = loop {
        let next = tokio::select! {
            biased;
            result = &mut heartbeat => break result,
            Some(done) = operations.join_next() => {
                clean &= matches!(done, Ok(Cleanup::Confirmed));
                continue;
            },
            next = connection.accept() => next,
        };
        let (request, mut reply) = match next {
            Some(Ok(pair)) => pair,
            Some(Err(error)) => break Err(error.into()),
            None => break Ok(()),
        };
        if operations.len() >= STREAMS as usize {
            reply.send_reset(Reason::REFUSED_STREAM);
        } else if request.method() == Method::CONNECT
            || (request.method() == Method::POST && request.uri().query().is_none())
        {
            operations.spawn(handle(request, reply));
        } else {
            let _ = refuse(reply, StatusCode::NOT_FOUND);
        }
    };
    drop(connection);
    timeout(Duration::from_secs(15), async {
        while let Some(done) = operations.join_next().await {
            clean &= matches!(done, Ok(Cleanup::Confirmed));
        }
    })
    .await?;
    if !clean {
        return Err("unconfirmed operation".into());
    }
    result
}
