use bytes::Bytes;
use clankerbox_guest::{CHUNK, refuse, run, write};
use h2::{Reason, RecvStream, SendStream, server::SendResponse};
use http::{HeaderMap, HeaderValue, Request, Response};
use std::{future::poll_fn, process::ExitCode};
use tokio::sync::Notify;

static RELEASED: Notify = Notify::const_new();

fn accept(mut reply: SendResponse<Bytes>) -> Result<SendStream<Bytes>, h2::Error> {
    reply.send_response(Response::new(()), false)
}

async fn fixture(
    request: Request<RecvStream>,
    reply: SendResponse<Bytes>,
) -> Result<(), h2::Error> {
    let (mut output, outcome) = match request.uri().path() {
        "/disconnect" => std::process::exit(1),
        "/stall" => {
            let mut output = accept(reply)?;
            loop {
                if let Err(error) = write(&mut output, Bytes::from_static(&[0; CHUNK])).await {
                    drop((request, output));
                    if error.reason() == Some(Reason::CANCEL) {
                        RELEASED.notify_one();
                    }
                    return Err(error);
                }
            }
        }
        "/released" => {
            let mut output = accept(reply)?;
            tokio::select! {
                _ = RELEASED.notified() => (output, "ok"),
                _ = poll_fn(|cx| output.poll_reset(cx)) => return Ok(()),
            }
        }
        path @ ("/echo" | "/fail") => {
            let fail = path == "/fail";
            let mut output = accept(reply)?;
            let mut input = request.into_body();
            while let Some(part) = input.data().await {
                let bytes = part?;
                let n = bytes.len();
                write(&mut output, bytes).await?;
                input.flow_control().release_capacity(n)?;
                if fail && n > 0 {
                    break;
                }
            }
            (output, if fail { "failed" } else { "ok" })
        }
        _ => return refuse(request, reply).await,
    };
    let mut trailers = HeaderMap::new();
    trailers.insert("x-outcome", HeaderValue::from_static(outcome));
    output.send_trailers(trailers)
}

fn main() -> ExitCode {
    run(fixture)
}
