use crate::{accept, refuse, session};
use bytes::Bytes;
use h2::{Reason, RecvStream, SendStream, server::SendResponse};
use http::{Request, StatusCode, Uri};
use std::{
    future::poll_fn,
    net::{Ipv4Addr, SocketAddrV4},
    pin::pin,
};
use tokio::{io::AsyncWriteExt, net::TcpStream};

fn target(uri: &Uri) -> Option<SocketAddrV4> {
    let address = SocketAddrV4::new(Ipv4Addr::LOCALHOST, uri.port_u16()?);
    (address.port() != 0 && uri.to_string() == address.to_string()).then_some(address)
}

pub async fn connect(
    request: Request<RecvStream>,
    mut reply: SendResponse<Bytes>,
) -> Result<(), h2::Error> {
    let Some(address) = target(request.uri()) else {
        return refuse(reply, StatusCode::BAD_REQUEST);
    };
    let mut socket = tokio::select! {
        _ = poll_fn(|cx| reply.poll_reset(cx)) => return Ok(()),
        result = TcpStream::connect(address) => match result {
            Ok(socket) => socket,
            Err(_) => return refuse(reply, StatusCode::BAD_GATEWAY),
        }
    };
    let mut output = accept(reply).inspect_err(|_| {
        let _ = socket.set_zero_linger();
    })?;
    if relay(request.into_body(), &mut output, &mut socket)
        .await
        .is_err()
    {
        let _ = socket.set_zero_linger();
        output.send_reset(Reason::CONNECT_ERROR);
    }
    Ok(())
}

async fn relay(
    mut input: RecvStream,
    output: &mut SendStream<Bytes>,
    socket: &mut TcpStream,
) -> Result<(), h2::Error> {
    let (reader, mut writer) = socket.split();
    let mut feed = pin!(async {
        while let Some(chunk) = input.data().await {
            let chunk = chunk?;
            writer
                .write_all(&chunk)
                .await
                .map_err(|_| Reason::CONNECT_ERROR)?;
            input.flow_control().release_capacity(chunk.len())?;
        }
        writer
            .shutdown()
            .await
            .map_err(|_| h2::Error::from(Reason::CONNECT_ERROR))
    });
    {
        let mut drain = pin!(async {
            session::drain(reader, output).await?;
            output.send_data(Bytes::new(), true)
        });
        tokio::select! {
            done = &mut feed => {
                done?;
                return drain.await;
            },
            done = &mut drain => done?,
        }
    }
    tokio::select! {
        done = feed => done,
        reset = poll_fn(|cx| output.poll_reset(cx)) => Err(reset?.into()),
    }
}

#[test]
fn only_canonical_ipv4_loopback_authorities() {
    assert_eq!(
        target(&Uri::from_static("127.0.0.1:65535")).unwrap().port(),
        65535
    );
    for uri in [
        "localhost:80",
        "127.0.0.2:80",
        "[::1]:80",
        "user@127.0.0.1:80",
        "http://127.0.0.1:80/",
        "127.0.0.1:0",
        "127.0.0.1:080",
        "127.0.0.1:65536",
    ] {
        assert_eq!(target(&Uri::from_static(uri)), None, "{uri}");
    }
}
