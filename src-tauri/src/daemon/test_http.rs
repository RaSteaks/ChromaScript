use std::{
    io::{BufRead, BufReader, ErrorKind, Write},
    net::{Ipv4Addr, TcpListener},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

/// Serve one request. With no reply, keep the accepted connection open until
/// the client returns, so an EOF cannot be mistaken for a client-side timeout.
pub(crate) fn exchange<T>(
    reply: Option<(u16, &str)>,
    call: impl FnOnce(u16) -> T,
) -> (T, Vec<String>) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let limit = Duration::from_secs(5);
    thread::scope(|scope| {
        let (finished, wait_for_client) = mpsc::channel();
        let server = scope.spawn(move || {
            // A regression that skips the HTTP call must not leave accept blocked.
            let deadline = Instant::now() + limit;
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e) if e.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(e) => panic!("expected a loopback request: {e}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(limit)).unwrap();
            let headers: Vec<_> = BufReader::new(&stream)
                .lines()
                .map(Result::unwrap)
                .take_while(|line| !line.is_empty())
                .collect();
            if let Some((status, body)) = reply {
                write!(
                    stream,
                    "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            } else {
                wait_for_client
                    .recv_timeout(limit)
                    .expect("client did not time out while the response was withheld");
            }
            headers
        });
        let result = call(port);
        let _ = finished.send(());
        (result, server.join().unwrap())
    })
}
